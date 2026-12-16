//! Claude conversation sync between computers, through any folder both can see (OneDrive,
//! Dropbox, Syncthing, a network share). Each computer mirrors the conversations of its own Claude
//! terminals into its own subfolder, encrypted; another computer lists them and imports one to
//! resume it. Shellman only reads and writes ordinary files there.

pub mod crypt;
pub mod import;
pub mod key;
pub mod mirror;

use key::Key;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// How often changed conversations are mirrored.
const EVERY: Duration = Duration::from_secs(60);
/// A conversation that fails this many times in a row is reported; fewer is usually a file the sync
/// tool has open for a moment.
const REPORT_AFTER: u32 = 3;

/// The settings, as the frontend sends them.
#[derive(Deserialize, Debug, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub folder: String,
    /// This computer's subfolder; '' = the computer's name.
    pub machine: String,
    /// `none`, `1password` or `local` (a file in Shellman's settings folder).
    pub key_source: String,
    pub key_ref: String,
    pub op_path: String,
    pub op_account: String,
}

impl Settings {
    fn on(&self) -> bool {
        !self.folder.trim().is_empty() && matches!(self.key_source.as_str(), "1password" | "local")
    }
}

/// This computer's subfolder name: the one set in Settings, otherwise the computer's name.
pub fn machine_name(set: &str) -> Result<String, String> {
    let name = match set.trim() {
        "" => std::env::var("COMPUTERNAME").unwrap_or_default(),
        s => s.to_string(),
    };
    let reserved = ["CON", "PRN", "AUX", "NUL"].iter().any(|r| name.eq_ignore_ascii_case(r));
    let ok = !name.is_empty()
        && name.len() <= 64
        && !reserved
        && !name.starts_with(['.', '~', ' '])
        && !name.ends_with(['.', ' '])
        && name.chars().all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' '));
    if ok { Ok(name) } else { Err(format!("Not a usable computer name for the sync folder: \"{name}\". Use letters, digits, - and _.")) }
}

/// What the status bar shows.
#[derive(Serialize, Debug, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// `off`, `ok` or `attention` (paused: something to fix, said in `message`).
    pub state: String,
    pub message: String,
    /// The key is missing or wrong: Settings is where to fix it.
    pub needs_key: bool,
    /// When a conversation was last mirrored, in milliseconds since 1970 (0 = not yet).
    pub last_mirror: u64,
    /// Conversations taken out of the sync folder by hand.
    pub removed: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewKey {
    /// The key as text: shown once, to copy to the other computers.
    pub text: Option<String>,
    /// A 1Password key: its reference.
    pub key_ref: Option<String>,
    pub key_id: String,
}

#[derive(Default)]
struct Shared {
    settings: Settings,
    key: Option<Key>,
    /// Why 1Password didn't give the key. Background mirroring doesn't ask again (each try may show
    /// a 1Password prompt); the user retries from the status bar.
    key_error: Option<String>,
    tracked: Vec<String>,
    /// Conversations whose terminal closed since the last pass: mirrored once more.
    closed: HashSet<String>,
    status: Status,
    failures: HashMap<String, u32>,
    wake: bool,
}

pub struct ClaudeSync {
    config_dir: PathBuf,
    /// Claude Code's folder; None = `CLAUDE_CONFIG_DIR` or `~\.claude` (tests set their own).
    claude_dir: Option<PathBuf>,
    shared: Mutex<Shared>,
    signal: Condvar,
    /// One mirroring pass, list or import at a time.
    work: Mutex<()>,
}

impl ClaudeSync {
    /// Starts the background mirroring thread.
    pub fn start(config_dir: PathBuf) -> Arc<ClaudeSync> {
        let sync = Arc::new(ClaudeSync::new(config_dir, None));
        let worker = sync.clone();
        std::thread::spawn(move || loop {
            {
                let shared = worker.shared.lock().unwrap();
                let (mut shared, _) = worker.signal.wait_timeout_while(shared, EVERY, |s| !s.wake).unwrap();
                shared.wake = false;
            }
            worker.pass(true);
        });
        sync
    }

    fn new(config_dir: PathBuf, claude_dir: Option<PathBuf>) -> ClaudeSync {
        let shared = Shared { status: Status { state: "off".into(), ..Default::default() }, ..Default::default() };
        ClaudeSync { config_dir, claude_dir, shared: Mutex::new(shared), signal: Condvar::new(), work: Mutex::new(()) }
    }

    fn wake(&self) {
        self.shared.lock().unwrap().wake = true;
        self.signal.notify_all();
    }

    pub fn configure(&self, settings: Settings) {
        let mut s = self.shared.lock().unwrap();
        if s.settings == settings {
            return;
        }
        // Another key: forget the one read before.
        if (s.settings.key_source.as_str(), s.settings.key_ref.as_str()) != (settings.key_source.as_str(), settings.key_ref.as_str()) {
            s.key = None;
            s.key_error = None;
        }
        s.settings = settings;
        s.wake = true;
        self.signal.notify_all();
    }

    /// The conversations of the open Claude terminals. One that is no longer open is mirrored right
    /// away: its terminal was closed, so it has just been written for the last time.
    pub fn track(&self, ids: Vec<String>) {
        let ids: Vec<String> = ids.into_iter().filter(|i| crate::claude::is_uuid(i)).collect();
        let mut s = self.shared.lock().unwrap();
        let closed: Vec<String> = s.tracked.iter().filter(|old| !ids.contains(old)).cloned().collect();
        s.tracked = ids;
        if !closed.is_empty() {
            s.closed.extend(closed);
            s.wake = true;
            self.signal.notify_all();
        }
    }

    pub fn status(&self) -> Status {
        let mut status = self.shared.lock().unwrap().status.clone();
        status.removed = mirror::load_state(&self.config_dir).removed.into_iter().collect();
        status
    }

    /// Tries again now, asking 1Password again if it refused before.
    pub fn retry(&self) {
        self.shared.lock().unwrap().key_error = None;
        self.wake();
    }

    fn set_status(&self, state: &str, message: impl Into<String>, needs_key: bool) {
        let mut s = self.shared.lock().unwrap();
        s.status.state = state.into();
        s.status.message = message.into();
        s.status.needs_key = needs_key;
    }

    /// The key: kept from before, or read now. `ask`: 1Password may be asked (it may show a prompt).
    fn key(&self, ask: bool) -> Result<Key, String> {
        let settings = {
            let s = self.shared.lock().unwrap();
            if let Some(k) = &s.key {
                return Ok(k.clone());
            }
            if let (Some(e), false) = (&s.key_error, ask) {
                return Err(e.clone());
            }
            s.settings.clone()
        };
        let key = match settings.key_source.as_str() {
            "local" => key::load_local(&self.config_dir)?.ok_or("The sync key isn't on this computer any more. Set it again in Settings → Claude sync.".to_string()),
            "1password" if ask => crate::op::read(&settings.op_path, &settings.op_account, &settings.key_ref)
                .and_then(|text| key::parse(&text))
                .map_err(|e| format!("1Password didn't give the sync key: {e}")),
            "1password" => Err("The sync key hasn't been read from 1Password yet.".into()),
            _ => Err("No sync key is set. Set one in Settings → Claude sync.".into()),
        };
        let mut s = self.shared.lock().unwrap();
        if s.settings.key_source != settings.key_source || s.settings.key_ref != settings.key_ref {
            return Err("The sync settings changed meanwhile".into());
        }
        match key {
            Ok(k) => {
                s.key = Some(k.clone());
                s.key_error = None;
                Ok(k)
            }
            Err(e) => {
                if settings.key_source == "1password" && ask {
                    s.key_error = Some(e.clone());
                }
                Err(e)
            }
        }
    }

    fn claude_dir(&self) -> Result<PathBuf, String> {
        self.claude_dir.clone().or_else(|| crate::pty::claude_config_dir(&HashMap::new())).ok_or_else(|| "Claude Code's folder not found".into())
    }

    /// The sync folder and this computer's name, when the feature is on.
    fn target(&self) -> Result<Option<(Settings, PathBuf, String)>, String> {
        let settings = self.shared.lock().unwrap().settings.clone();
        if !settings.on() {
            return Ok(None);
        }
        let folder = PathBuf::from(settings.folder.trim());
        if !folder.is_dir() {
            return Err(format!("Sync folder not found: {}", folder.display()));
        }
        let machine = machine_name(&settings.machine)?;
        Ok(Some((settings, folder, machine)))
    }

    /// Mirrors what changed. `ask`: the key may be asked from 1Password (not while the app exits).
    pub fn pass(&self, ask: bool) {
        let _work = self.work.lock().unwrap();
        let (folder, machine) = match self.target() {
            Ok(Some((_, folder, machine))) => (folder, machine),
            Ok(None) => return self.set_status("off", "", false),
            Err(e) => return self.set_status("attention", e, false),
        };
        let Ok(claude_dir) = self.claude_dir() else { return };
        let mut state = mirror::load_state(&self.config_dir);
        let target = format!("{}|{}", folder.to_string_lossy().to_lowercase(), machine.to_lowercase());
        if state.target != target {
            state = mirror::State { target, removed: state.removed, ..Default::default() };
        }
        // Closed ones stay queued until a pass gets to them (it may stop early: no key, no folder).
        let (tracked, closed, ask) = {
            let s = self.shared.lock().unwrap();
            (s.tracked.clone(), s.closed.clone(), ask && s.key_error.is_none())
        };
        // Open terminals' conversations, and those mirrored before (they may have been resumed since).
        let mut seen = HashSet::new();
        let candidates: Vec<(String, PathBuf, (u64, u64))> = tracked
            .iter()
            .chain(closed.iter())
            .chain(state.mirrored.keys())
            .filter(|id| seen.insert(id.to_string()) && !state.removed.contains(*id))
            .filter_map(|id| {
                let known = state.mirrored.get(id).map(|m| PathBuf::from(&m.path)).filter(|p| p.is_file());
                let path = known.or_else(|| mirror::find_transcript(&claude_dir, id))?;
                let stamp = mirror::stamp(&path)?;
                Some((id.clone(), path, stamp))
            })
            .collect();
        let unchanged = |state: &mirror::State, id: &str, (size, mtime): (u64, u64)| state.mirrored.get(id).is_some_and(|m| m.size == size && m.mtime == mtime);
        let done_closed = |this: &Self, failed: &HashSet<String>| this.shared.lock().unwrap().closed.retain(|id| !closed.contains(id) || failed.contains(id));
        if candidates.iter().all(|(id, _, st)| unchanged(&state, id, *st)) {
            done_closed(self, &HashSet::new());
            return self.set_status("ok", "", false);
        }
        let key = match self.key(ask) {
            Ok(k) => k,
            Err(e) => return self.set_status("attention", e, true),
        };
        if let Err(e) = key::ensure_check(&folder, &key, false) {
            return self.set_status("attention", e, true);
        }
        let key_id = key::key_id(&key);
        if state.key_id != key_id {
            state.mirrored.clear();
            state.key_id = key_id;
        }
        let dir = folder.join(&machine);
        if let Err(e) = std::fs::create_dir_all(&dir) {
            return self.set_status("attention", format!("Could not create {}: {e}", dir.display()), false);
        }
        let mut problem = None;
        let mut mirrored_any = false;
        let mut failed = HashSet::new();
        for (id, path, (size, mtime)) in candidates {
            if unchanged(&state, &id, (size, mtime)) {
                continue;
            }
            let result = mirror::mirror_one(&dir, &machine, &key, &id, &path);
            let mut s = self.shared.lock().unwrap();
            match result {
                Ok(written) => {
                    s.failures.remove(&id);
                    mirrored_any |= written;
                    state.mirrored.insert(id, mirror::Mirrored { path: path.to_string_lossy().into_owned(), size, mtime });
                }
                Err(e) => {
                    failed.insert(id.clone());
                    let n = s.failures.entry(id).or_default();
                    *n += 1;
                    if *n >= REPORT_AFTER {
                        problem = Some(e);
                    }
                }
            }
        }
        if let Err(e) = mirror::save_state(&self.config_dir, &state) {
            problem.get_or_insert(e);
        }
        done_closed(self, &failed);
        if mirrored_any {
            self.shared.lock().unwrap().status.last_mirror = now_ms();
        }
        match problem {
            Some(e) => self.set_status("attention", format!("Could not mirror a conversation: {e}"), false),
            None => self.set_status("ok", "", false),
        }
    }

    /// A last pass while the app exits, without asking 1Password (there is no time to answer).
    pub fn exit_pass(self: &Arc<Self>) {
        let sync = self.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            sync.pass(false);
            let _ = tx.send(());
        });
        let _ = rx.recv_timeout(Duration::from_secs(10));
    }

    pub fn list(&self) -> Result<import::Listing, String> {
        let _work = self.work.lock().unwrap();
        let (_, folder, machine) = self.target()?.ok_or("Claude conversation sync is off. Turn it on in Settings → Claude sync.")?;
        let key = self.key(true)?;
        key::ensure_check(&folder, &key, false)?;
        import::list(&folder, &machine, &key, &self.claude_dir()?)
    }

    pub fn import(&self, req: &import::ImportRequest) -> Result<import::Imported, String> {
        let _work = self.work.lock().unwrap();
        let (_, folder, _) = self.target()?.ok_or("Claude conversation sync is off.")?;
        let key = self.key(true)?;
        let out = import::import(&folder, &key, &self.claude_dir()?, req)?;
        // Its terminal mirrors it from here from now on, even if it was taken out of the sync folder here before.
        if let import::Imported::Done { id, .. } = &out {
            let mut state = mirror::load_state(&self.config_dir);
            if state.removed.remove(id) {
                let _ = mirror::save_state(&self.config_dir, &state);
            }
        }
        Ok(out)
    }

    /// "Remove from sync folder": deletes this computer's copy of a conversation and stops
    /// mirroring it. `removed` false undoes that: it is mirrored again.
    pub fn set_removed(&self, id: &str, removed: bool) -> Result<(), String> {
        if !crate::claude::is_uuid(id) {
            return Err("Not a conversation id".into());
        }
        {
            let _work = self.work.lock().unwrap();
            let mut state = mirror::load_state(&self.config_dir);
            if removed {
                state.removed.insert(id.to_string());
                state.mirrored.remove(id);
                if let Some((_, folder, machine)) = self.target().ok().flatten() {
                    let dir = folder.join(machine);
                    // The meta file first: then nothing lists the conversation while its data goes.
                    for name in [mirror::meta_name(id), mirror::data_name(id)] {
                        match std::fs::remove_file(dir.join(&name)) {
                            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("Could not delete {name}: {e}")),
                            _ => {}
                        }
                    }
                }
            } else if state.removed.remove(id) {
                // Mirrored on the next pass, also when its terminal is closed by then.
                state.mirrored.insert(id.to_string(), mirror::Mirrored::default());
            }
            mirror::save_state(&self.config_dir, &state)?;
        }
        self.wake();
        Ok(())
    }

    /// Uses `key` from now on (already checked against the sync folder).
    fn adopt(&self, key: Key, source: &str, key_ref: &str) {
        let mut s = self.shared.lock().unwrap();
        s.settings.key_source = source.into();
        s.settings.key_ref = key_ref.into();
        s.key = Some(key);
        s.key_error = None;
        s.wake = true;
        self.signal.notify_all();
    }

    /// A new key can't be set for a folder that has one, unless the user chose to replace it.
    fn check_new(folder: &Path, replace: bool) -> Result<(), String> {
        if !folder.is_dir() {
            return Err(format!("Sync folder not found: {}", folder.display()));
        }
        match key::folder_key_id(folder)? {
            Some(id) if !replace => Err(format!(
                "This sync folder already has a key ({id}). Enter that key here (copy it from the computer that set it up), or replace it."
            )),
            _ => Ok(()),
        }
    }

    /// A new key, kept in Shellman's settings folder.
    pub fn new_local_key(&self, folder: &Path, replace: bool) -> Result<NewKey, String> {
        Self::check_new(folder, replace)?;
        let key = key::generate();
        key::ensure_check(folder, &key, replace)?;
        key::save_local(&self.config_dir, &key)?;
        let out = NewKey { text: Some(key::to_text(&key).to_string()), key_ref: None, key_id: key::key_id(&key) };
        self.adopt(key, "local", "");
        Ok(out)
    }

    /// A key copied from another computer, kept in Shellman's settings folder.
    pub fn use_local_key(&self, folder: &Path, text: &str) -> Result<String, String> {
        let key = key::parse(text)?;
        key::ensure_check(folder, &key, false)?;
        key::save_local(&self.config_dir, &key)?;
        let id = key::key_id(&key);
        self.adopt(key, "local", "");
        Ok(id)
    }

    /// A new key, saved in 1Password.
    pub fn new_op_key(&self, folder: &Path, replace: bool, op_path: &str, op_account: &str) -> Result<NewKey, String> {
        Self::check_new(folder, replace)?;
        let key = key::generate();
        let title = format!("Shellman conversation sync key ({})", key::key_id(&key));
        let reference = crate::op::create_password(op_path, op_account, &title, &key::to_text(&key))?;
        key::ensure_check(folder, &key, replace)?;
        key::delete_local(&self.config_dir)?;
        let out = NewKey { text: None, key_ref: Some(reference.clone()), key_id: key::key_id(&key) };
        self.adopt(key, "1password", &reference);
        Ok(out)
    }

    /// A key that is in 1Password already (saved there by another computer).
    pub fn use_op_key(&self, folder: &Path, reference: &str, op_path: &str, op_account: &str) -> Result<String, String> {
        let key = key::parse(&crate::op::read(op_path, op_account, reference.trim())?)?;
        key::ensure_check(folder, &key, false)?;
        key::delete_local(&self.config_dir)?;
        let id = key::key_id(&key);
        self.adopt(key, "1password", reference.trim());
        Ok(id)
    }

    /// The key kept in Shellman's settings folder, to set up another computer with it.
    pub fn local_key_text(&self) -> Result<String, String> {
        let key = key::load_local(&self.config_dir)?.ok_or("There is no sync key in Shellman's settings folder.")?;
        Ok(key::to_text(&key).to_string())
    }

    /// Forgets the key: the file in Shellman's settings folder goes, and mirroring stops.
    pub fn remove_key(&self) -> Result<(), String> {
        key::delete_local(&self.config_dir)?;
        let mut s = self.shared.lock().unwrap();
        s.settings.key_source = "none".into();
        s.settings.key_ref.clear();
        s.key = None;
        s.key_error = None;
        s.status = Status { state: "off".into(), ..Default::default() };
        Ok(())
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_names() {
        assert_eq!(machine_name("LAPTOP").unwrap(), "LAPTOP");
        assert_eq!(machine_name(" work-pc_2 ").unwrap(), "work-pc_2");
        assert!(!machine_name("").unwrap().is_empty() || std::env::var("COMPUTERNAME").is_err());
        for bad in ["..", "a/b", r"a\b", "~x", "con", "a:b", "x."] {
            assert!(machine_name(bad).is_err(), "{bad}");
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("shellman-syncmgr-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn keys_are_set_checked_and_removed() {
        let root = temp_dir("keys");
        let (config, folder) = (root.join("config"), root.join("sync"));
        std::fs::create_dir_all(&folder).unwrap();
        let laptop = ClaudeSync::new(config.clone(), None);
        assert!(laptop.new_local_key(&root.join("missing"), false).is_err());
        let made = laptop.new_local_key(&folder, false).unwrap();
        let text = made.text.unwrap();
        assert_eq!(laptop.local_key_text().unwrap(), text);
        assert!(key::local_path(&config).is_file());
        // A second new key for the same folder is refused unless it replaces the first.
        assert!(laptop.new_local_key(&folder, false).err().unwrap().contains(&made.key_id));

        let desktop = ClaudeSync::new(root.join("config2"), None);
        assert!(desktop.use_local_key(&folder, &key::to_text(&key::generate())).unwrap_err().contains(&made.key_id));
        assert_eq!(desktop.use_local_key(&folder, &text).unwrap(), made.key_id);

        laptop.remove_key().unwrap();
        assert!(!key::local_path(&config).exists());
        assert!(laptop.local_key_text().is_err());
        let replaced = laptop.new_local_key(&folder, true).unwrap();
        assert_ne!(replaced.key_id, made.key_id);
        assert_eq!(key::folder_key_id(&folder).unwrap(), Some(replaced.key_id));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_terminal_closed_before_any_pass_is_mirrored() {
        let root = temp_dir("closed");
        let (config, folder, claude) = (root.join("config"), root.join("sync"), root.join("claude"));
        std::fs::create_dir_all(&folder).unwrap();
        let id = "00000000-0000-4000-8000-0000000000cd";
        let project = claude.join("projects").join("C--Projects-app");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(format!("{id}.jsonl")), "{\"type\":\"user\",\"cwd\":\"C:\\\\Projects\\\\app\"}\n{\"type\":\"ai-title\",\"aiTitle\":\"Hi\"}\n").unwrap();
        let sync = ClaudeSync::new(config, Some(claude));
        sync.track(vec![id.into()]);
        sync.track(vec![]);
        // Not set up yet: the closed conversation waits for a pass that gets to it.
        sync.pass(true);
        sync.new_local_key(&folder, false).unwrap();
        sync.configure(Settings { folder: folder.to_string_lossy().into_owned(), machine: "LAPTOP".into(), key_source: "local".into(), ..Default::default() });
        sync.pass(true);
        assert!(folder.join("LAPTOP").join(mirror::data_name(id)).exists());
        assert!(sync.shared.lock().unwrap().closed.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn mirroring_writes_changed_conversations_only() {
        let root = temp_dir("pass");
        let (config, folder, claude) = (root.join("config"), root.join("sync"), root.join("claude"));
        std::fs::create_dir_all(&folder).unwrap();
        let id = "00000000-0000-4000-8000-0000000000ab";
        let project = claude.join("projects").join("C--Projects-app");
        std::fs::create_dir_all(&project).unwrap();
        let transcript = project.join(format!("{id}.jsonl"));
        std::fs::write(&transcript, "{\"type\":\"user\",\"cwd\":\"C:\\\\Projects\\\\app\"}\n{\"type\":\"ai-title\",\"aiTitle\":\"Hello there\"}\n").unwrap();
        let sync = ClaudeSync::new(config.clone(), Some(claude.clone()));
        sync.pass(true);
        assert_eq!(sync.status().state, "off");
        sync.new_local_key(&folder, false).unwrap();
        sync.configure(Settings { folder: folder.to_string_lossy().into_owned(), machine: "LAPTOP".into(), key_source: "local".into(), ..Default::default() });
        sync.track(vec![id.into(), "not-an-id".into()]);
        sync.pass(true);
        let dir = folder.join("LAPTOP");
        let (data, meta) = (dir.join(mirror::data_name(id)), dir.join(mirror::meta_name(id)));
        assert_eq!(sync.status().state, "ok", "{:?}", sync.status());
        // Encrypted: neither the path nor the title is in the files.
        let text = |p: &Path| String::from_utf8_lossy(&std::fs::read(p).unwrap()).into_owned();
        assert!(!text(&data).contains("Projects") && !text(&meta).contains("Hello"));
        // Unchanged: not written again.
        std::fs::remove_file(&data).unwrap();
        sync.pass(true);
        assert!(!data.exists());
        // Changed, even after its terminal closed: written again.
        sync.track(vec![]);
        std::fs::write(&transcript, format!("{}{{\"type\":\"user\"}}\n", text(&transcript))).unwrap();
        sync.pass(true);
        assert!(data.exists());
        assert!(sync.status().last_mirror > 0);
        // Removed by hand: deleted, and not mirrored again until undone.
        sync.set_removed(id, true).unwrap();
        assert!(!data.exists() && !meta.exists());
        assert_eq!(sync.status().removed, [id]);
        std::fs::write(&transcript, format!("{}{{\"type\":\"user\"}}\n", text(&transcript))).unwrap();
        sync.pass(true);
        assert!(!data.exists());
        sync.set_removed(id, false).unwrap();
        sync.pass(true);
        assert!(data.exists());
        // Another computer's key in the folder: paused, with both keys named.
        key::ensure_check(&folder, &key::generate(), true).unwrap();
        std::fs::write(&transcript, format!("{}{{\"type\":\"user\"}}\n", text(&transcript))).unwrap();
        sync.pass(true);
        let status = sync.status();
        assert!(status.state == "attention" && status.needs_key, "{status:?}");
        let _ = std::fs::remove_dir_all(&root);
    }
}
