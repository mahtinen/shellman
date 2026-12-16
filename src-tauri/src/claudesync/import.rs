//! What the other computers mirrored, and taking one of their conversations into this computer's
//! Claude Code data.

use super::crypt;
use super::key::Key;
use super::mirror::{self, Meta};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How this computer's copy compares with a mirrored one.
#[derive(Serialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Compare {
    /// Not on this computer.
    New,
    /// The same.
    Same,
    /// This computer has all of it and more.
    Behind,
    /// The mirrored copy is longer: an update, unless this computer's copy changed too (seen on import).
    Update,
    /// Both have changes the other lacks.
    Diverged,
}

pub fn compare(local: Option<&[u8]>, remote_bytes: u64, remote_sha: &str) -> Compare {
    let Some(local) = local else { return Compare::New };
    let Ok(n) = usize::try_from(remote_bytes) else { return Compare::Update };
    if local.len() < n {
        return Compare::Update;
    }
    match (crypt::sha256_hex(&local[..n]) == remote_sha, local.len() == n) {
        (true, true) => Compare::Same,
        (true, false) => Compare::Behind,
        (false, _) => Compare::Diverged,
    }
}

/// One conversation another computer mirrored.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    #[serde(flatten)]
    pub meta: Meta,
    /// The name of the subfolder it is in.
    pub folder: String,
    pub status: Compare,
    /// Where this computer's copy resumes, when it has one.
    pub local_cwd: Option<String>,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub items: Vec<Remote>,
    /// Files that couldn't be read: still downloading, damaged, or written with another key.
    pub unreadable: u32,
}

/// `<uuid>.meta.shmc` exactly. Sync tools' conflict copies (`… (conflicted copy) …`,
/// `.sync-conflict-…`), their temporary files and our own `~….tmp` don't match.
fn meta_id(name: &str) -> Option<&str> {
    name.strip_suffix(".meta.shmc").filter(|id| crate::claude::is_uuid(id))
}

/// Reads a file, giving up after `limit`: a file that is only a placeholder (OneDrive "files on
/// demand") is downloaded first, and one slow file must not hold up the list.
fn read_within(path: PathBuf, limit: Duration) -> Option<Vec<u8>> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(std::fs::read(path).ok());
    });
    rx.recv_timeout(limit).ok().flatten()
}

/// The newest copy of each conversation the other computers mirrored, except what this computer
/// already has, newest first.
pub fn list(folder: &Path, own_machine: &str, key: &Key, claude_dir: &Path) -> Result<Listing, String> {
    let machines = std::fs::read_dir(folder).map_err(|e| format!("Could not read {}: {e}", folder.display()))?;
    let mut out = Listing::default();
    let mut newest: HashMap<String, Remote> = HashMap::new();
    for m in machines.flatten() {
        let Some(machine) = m.file_name().to_str().map(str::to_string) else { continue };
        if !m.file_type().is_ok_and(|t| t.is_dir()) || machine.eq_ignore_ascii_case(own_machine) || machine.starts_with(['.', '~']) {
            continue;
        }
        let Ok(files) = std::fs::read_dir(m.path()) else { continue };
        for f in files.flatten() {
            let name = f.file_name();
            let Some(id) = name.to_str().and_then(meta_id) else { continue };
            if !m.path().join(mirror::data_name(id)).is_file() {
                continue;
            }
            let meta = read_within(f.path(), Duration::from_secs(20))
                .and_then(|sealed| crypt::open(key, &crypt::aad(&machine, id, "meta"), &sealed).ok())
                .and_then(|plain| serde_json::from_slice::<Meta>(&plain).ok())
                .filter(|meta| meta.id == id);
            let Some(meta) = meta else {
                out.unreadable += 1;
                continue;
            };
            if !newest.get(id).is_some_and(|r| r.meta.modified >= meta.modified) {
                newest.insert(id.to_string(), Remote { meta, folder: machine.clone(), status: Compare::New, local_cwd: None });
            }
        }
    }
    for (id, mut r) in newest {
        let local = mirror::find_transcript(claude_dir, &id);
        let bytes = local.as_deref().and_then(|p| std::fs::read(p).ok());
        r.status = compare(bytes.as_deref(), r.meta.bytes, &r.meta.sha256);
        r.local_cwd = bytes.as_deref().and_then(|b| crate::claude::first_cwd(&b[..b.len().min(64 * 1024)]));
        if !matches!(r.status, Compare::Same | Compare::Behind) {
            out.items.push(r);
        }
    }
    out.items.sort_by(|a, b| b.meta.modified.cmp(&a.meta.modified));
    Ok(out)
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImportRequest {
    pub id: String,
    /// The subfolder (computer) to import from.
    pub folder: String,
    /// The folder to resume it in, for a conversation this computer doesn't have.
    pub target_cwd: String,
    /// Import under a new id, next to this computer's copy.
    #[serde(default)]
    pub as_copy: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Imported {
    /// Ready to resume: `id` in `cwd`.
    Done { id: String, cwd: String },
    /// Both computers changed it; only a copy can be imported.
    Diverged,
    /// This computer already has all of it.
    UpToDate,
}

/// This computer's copy was written to this recently: Claude is probably running it.
const IN_USE: Duration = Duration::from_secs(10);

pub fn import(folder: &Path, key: &Key, claude_dir: &Path, req: &ImportRequest) -> Result<Imported, String> {
    let id = req.id.as_str();
    if !crate::claude::is_uuid(id) {
        return Err("Not a conversation id".into());
    }
    let machine = req.folder.as_str();
    if machine.is_empty() || machine.contains(['\\', '/', ':']) || machine.starts_with('.') {
        return Err("Not a computer's folder".into());
    }
    let sealed = std::fs::read(folder.join(machine).join(mirror::data_name(id))).map_err(|e| format!("Could not read the conversation: {e}"))?;
    let plain = crypt::open(key, &crypt::aad(machine, id, "data"), &sealed)?;
    let mut entries = crypt::unpack(&plain)?;
    let transcript = entries.iter().position(|(p, _)| p == mirror::TRANSCRIPT).ok_or("The conversation's bundle has no transcript")?;
    let remote = entries.remove(transcript).1;
    let sidecar: Vec<(String, Vec<u8>)> = entries.into_iter().filter_map(|(p, b)| Some((p.strip_prefix(mirror::SIDECAR)?.to_string(), b))).collect();

    let local = mirror::find_transcript(claude_dir, id);
    if let (Some(path), false) = (&local, req.as_copy) {
        let mine = std::fs::read(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
        if remote.starts_with(&mine) {
            if mine.len() == remote.len() {
                return Ok(Imported::UpToDate);
            }
            let recent = std::fs::metadata(path).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age < IN_USE);
            if recent {
                return Err("Claude is using this conversation on this computer. Close its terminal first, then import again.".into());
            }
            let dir = path.parent().ok_or("Claude's folder not found")?;
            write_conversation(dir, id, &remote, &sidecar)?;
            let cwd = crate::claude::first_cwd(&mine[..mine.len().min(64 * 1024)]).ok_or("Could not tell where the conversation resumes")?;
            return Ok(Imported::Done { id: id.to_string(), cwd });
        }
        return Ok(if mine.starts_with(&remote) { Imported::UpToDate } else { Imported::Diverged });
    }

    let target = req.target_cwd.trim().trim_end_matches(['\\', '/']);
    if !Path::new(target).is_absolute() || !Path::new(target).is_dir() {
        return Err(format!("Folder not found: {}", req.target_cwd));
    }
    let dir = project_dir(claude_dir, target)?;
    let new_id = if local.is_some() { new_uuid() } else { id.to_string() };
    let (remote, sidecar) = if new_id == id {
        (remote, sidecar)
    } else {
        (replace_id(&remote, id, &new_id), sidecar.into_iter().map(|(p, b)| (p, replace_id(&b, id, &new_id))).collect())
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    write_conversation(&dir, &new_id, &remote, &sidecar)?;
    Ok(Imported::Done { id: new_id, cwd: target.to_string() })
}

/// Claude's folder for conversations started in `cwd`. Claude shortens long names and adds a hash
/// Shellman doesn't know, so a long one must exist already (Claude has run there before).
fn project_dir(claude_dir: &Path, cwd: &str) -> Result<PathBuf, String> {
    let projects = claude_dir.join("projects");
    let name = crate::claude::project_dir_name(cwd);
    if name.len() <= crate::claude::MAX_DIR_NAME {
        return Ok(projects.join(name));
    }
    let prefix = format!("{}-", &name[..crate::claude::MAX_DIR_NAME]);
    let started_here = |dir: &Path| {
        std::fs::read_dir(dir).into_iter().flatten().flatten().filter(|f| f.path().extension().is_some_and(|e| e == "jsonl")).any(|f| {
            let head = std::fs::read(f.path()).map(|b| b[..b.len().min(64 * 1024)].to_vec()).unwrap_or_default();
            crate::claude::first_cwd(&head).is_some_and(|c| c.trim_end_matches(['\\', '/']).eq_ignore_ascii_case(cwd))
        })
    };
    std::fs::read_dir(&projects)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|d| d.file_name().to_str().is_some_and(|n| n.starts_with(&prefix)))
        .map(|d| d.path())
        .find(|d| started_here(d))
        .ok_or_else(|| "This folder's path is too long to import into. Start Claude there once, then import again.".into())
}

/// Writes the transcript and its files: each through a temporary file, the transcript last so a
/// half-done import never looks complete.
fn write_conversation(dir: &Path, id: &str, transcript: &[u8], sidecar: &[(String, Vec<u8>)]) -> Result<(), String> {
    let side_dir = dir.join(id);
    for (rel, bytes) in sidecar {
        let path = rel.split('/').fold(side_dir.clone(), |p, part| p.join(part));
        let parent = path.parent().ok_or("Bad file name")?;
        std::fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
        crate::config::write_atomic(&path, bytes, false)?;
    }
    crate::config::write_atomic(&dir.join(format!("{id}.jsonl")), transcript, false)
}

fn replace_id(bytes: &[u8], from: &str, to: &str) -> Vec<u8> {
    let (from, to) = (from.as_bytes(), to.as_bytes());
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(from) {
            out.extend_from_slice(to);
            i += from.len();
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    out
}

/// A random (version 4) uuid, as Claude's own conversation ids are.
fn new_uuid() -> String {
    use aes_gcm::aead::rand_core::RngCore;
    let mut b = [0u8; 16];
    aes_gcm::aead::OsRng.fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeroize::Zeroizing;

    const A: &str = "00000000-0000-4000-8000-00000000000a";

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("shellman-syncimport-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn line(cwd: &str, text: &str) -> String {
        format!("{}\n", serde_json::json!({ "type": "user", "cwd": cwd, "sessionId": A, "text": text }))
    }

    fn title() -> String {
        format!("{}\n", serde_json::json!({ "type": "ai-title", "aiTitle": "Fix the login" }))
    }

    #[test]
    fn compares_by_prefix() {
        let sha = |b: &[u8]| crypt::sha256_hex(b);
        assert_eq!(compare(None, 3, &sha(b"abc")), Compare::New);
        assert_eq!(compare(Some(b"abc"), 3, &sha(b"abc")), Compare::Same);
        assert_eq!(compare(Some(b"abcd"), 3, &sha(b"abc")), Compare::Behind);
        assert_eq!(compare(Some(b"ab"), 3, &sha(b"abc")), Compare::Update);
        assert_eq!(compare(Some(b"abX"), 3, &sha(b"abc")), Compare::Diverged);
        assert_eq!(compare(Some(b"abXd"), 3, &sha(b"abc")), Compare::Diverged);
    }

    #[test]
    fn only_exact_names_are_read() {
        assert_eq!(meta_id(&format!("{A}.meta.shmc")), Some(A));
        for name in [format!("~{A}.meta.shmc.tmp"), format!("{A} (conflicted copy).meta.shmc"), format!("{A}.sync-conflict-20260101.meta.shmc"), format!("{A}.shmc"), "x.meta.shmc".into()] {
            assert_eq!(meta_id(&name), None, "{name}");
        }
    }

    #[test]
    fn ids_are_replaced_everywhere() {
        let b = format!("{{\"sessionId\":\"{A}\",\"x\":\"{A}\"}}");
        assert_eq!(replace_id(b.as_bytes(), A, "N"), b"{\"sessionId\":\"N\",\"x\":\"N\"}");
        let u = new_uuid();
        assert!(crate::claude::is_uuid(&u) && u.as_bytes()[14] == b'4', "{u}");
    }

    /// Two computers over one sync folder: LAPTOP mirrors, DESKTOP lists and imports.
    #[test]
    fn mirror_list_and_import() {
        let root = temp_dir("flow");
        let (sync, laptop, desktop) = (root.join("sync"), root.join("laptop-claude"), root.join("desktop-claude"));
        let target = root.join("work");
        std::fs::create_dir_all(&target).unwrap();
        let key: Key = Zeroizing::new([9; 32]);
        // LAPTOP's conversation, with a subagent transcript next to it.
        let project = laptop.join("projects").join("C--Projects-app");
        std::fs::create_dir_all(project.join(A).join("subagents")).unwrap();
        let first = format!("{}{}", line(r"C:\Projects\app", "hello"), title());
        std::fs::write(project.join(format!("{A}.jsonl")), &first).unwrap();
        std::fs::write(project.join(A).join("subagents").join("agent-1.jsonl"), format!("{{\"sessionId\":\"{A}\"}}\n")).unwrap();
        let out = sync.join("LAPTOP");
        std::fs::create_dir_all(&out).unwrap();
        assert!(mirror::mirror_one(&out, "LAPTOP", &key, A, &project.join(format!("{A}.jsonl"))).unwrap());
        // Its own folder isn't listed; another key can't read it.
        assert!(list(&sync, "laptop", &key, &laptop).unwrap().items.is_empty());
        let other = list(&sync, "DESKTOP", &Zeroizing::new([1; 32]), &desktop).unwrap();
        assert_eq!((other.items.len(), other.unreadable), (0, 1));
        // A conflict copy next to it is ignored.
        std::fs::copy(out.join(mirror::meta_name(A)), out.join(format!("{A} (conflicted copy).meta.shmc"))).unwrap();

        let listing = list(&sync, "DESKTOP", &key, &desktop).unwrap();
        assert_eq!(listing.unreadable, 0);
        let r = &listing.items[0];
        assert_eq!((r.meta.title.as_str(), r.meta.cwd.as_str(), r.folder.as_str(), r.status), ("Fix the login", r"C:\Projects\app", "LAPTOP", Compare::New));

        let req = |as_copy| ImportRequest { id: A.into(), folder: "LAPTOP".into(), target_cwd: target.to_string_lossy().into_owned(), as_copy };
        let done = import(&sync, &key, &desktop, &req(false)).unwrap();
        assert_eq!(done, Imported::Done { id: A.into(), cwd: target.to_string_lossy().into_owned() });
        let landed = desktop.join("projects").join(crate::claude::project_dir_name(&target.to_string_lossy())).join(format!("{A}.jsonl"));
        assert_eq!(std::fs::read_to_string(&landed).unwrap(), first);
        assert!(landed.with_extension("").join("subagents").join("agent-1.jsonl").is_file());
        assert!(list(&sync, "DESKTOP", &key, &desktop).unwrap().items.is_empty());
        assert_eq!(import(&sync, &key, &desktop, &req(false)).unwrap(), Imported::UpToDate);

        // LAPTOP goes on: an update, which replaces DESKTOP's copy (once Claude isn't writing it).
        let second = format!("{first}{}", line(r"C:\Projects\app", "more"));
        std::fs::write(project.join(format!("{A}.jsonl")), &second).unwrap();
        mirror::mirror_one(&out, "LAPTOP", &key, A, &project.join(format!("{A}.jsonl"))).unwrap();
        assert_eq!(list(&sync, "DESKTOP", &key, &desktop).unwrap().items[0].status, Compare::Update);
        assert!(import(&sync, &key, &desktop, &req(false)).unwrap_err().contains("Close its terminal"));
        let old = std::time::SystemTime::now() - Duration::from_secs(60);
        std::fs::File::options().write(true).open(&landed).unwrap().set_modified(old).unwrap();
        assert!(matches!(import(&sync, &key, &desktop, &req(false)).unwrap(), Imported::Done { .. }));
        assert_eq!(std::fs::read_to_string(&landed).unwrap(), second);

        // Both go on: diverged, and only a copy (under a new id) can be imported.
        std::fs::write(project.join(format!("{A}.jsonl")), format!("{second}{}", line(r"C:\Projects\app", "laptop"))).unwrap();
        mirror::mirror_one(&out, "LAPTOP", &key, A, &project.join(format!("{A}.jsonl"))).unwrap();
        std::fs::write(&landed, format!("{second}{}", line(r"C:\Projects\app", "desktop"))).unwrap();
        assert_eq!(list(&sync, "DESKTOP", &key, &desktop).unwrap().items[0].status, Compare::Diverged);
        assert_eq!(import(&sync, &key, &desktop, &req(false)).unwrap(), Imported::Diverged);
        let Imported::Done { id: copy, .. } = import(&sync, &key, &desktop, &req(true)).unwrap() else { panic!() };
        assert_ne!(copy, A);
        let copied = std::fs::read_to_string(landed.with_file_name(format!("{copy}.jsonl"))).unwrap();
        assert!(copied.contains(&copy) && !copied.contains(A) && copied.contains("laptop"));
        let sub = std::fs::read_to_string(landed.with_file_name(&copy).join("subagents").join("agent-1.jsonl")).unwrap();
        assert!(sub.contains(&copy));

        // A file moved into another computer's folder doesn't open there.
        let moved = sync.join("OTHER");
        std::fs::create_dir_all(&moved).unwrap();
        for name in [mirror::data_name(A), mirror::meta_name(A)] {
            std::fs::copy(out.join(&name), moved.join(&name)).unwrap();
        }
        let mixed = list(&sync, "DESKTOP", &key, &desktop).unwrap();
        assert_eq!(mixed.unreadable, 1);
        assert!(import(&sync, &key, &desktop, &ImportRequest { folder: "OTHER".into(), ..req(true) }).is_err());
        assert!(import(&sync, &key, &desktop, &ImportRequest { folder: "..".into(), ..req(true) }).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}
