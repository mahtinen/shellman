//! Mirroring: one conversation's files, encrypted, into this computer's subfolder of the sync
//! folder, and the state file that remembers what was mirrored.

use super::crypt;
use super::key::Key;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};

pub const STATE_FILE: &str = "claude-sync-state.json";

/// Kept in Shellman's settings folder: what was mirrored where, so unchanged conversations aren't
/// written again, and conversations that changed while Shellman wasn't running are caught up.
#[derive(Serialize, Deserialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    /// The sync folder and machine name the entries were written to. Another one starts over.
    pub target: String,
    /// The key they were encrypted with. Another one starts over.
    pub key_id: String,
    pub mirrored: BTreeMap<String, Mirrored>,
    /// Taken out of the sync folder by hand ("Remove from sync folder"): not mirrored again.
    pub removed: BTreeSet<String>,
}

#[derive(Serialize, Deserialize, Default, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Mirrored {
    pub path: String,
    pub size: u64,
    pub mtime: u64,
}

pub fn load_state(config_dir: &Path) -> State {
    crate::config::load_file(config_dir, STATE_FILE).ok().and_then(|l| l.value).and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
}

pub fn save_state(config_dir: &Path, state: &State) -> Result<(), String> {
    crate::config::save_file(config_dir, STATE_FILE, &serde_json::to_value(state).map_err(|e| e.to_string())?)
}

/// What the other computers see of a conversation before importing it. Encrypted, like the rest:
/// the title is the first prompt, and paths and remotes say what is being worked on.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Meta {
    pub version: u32,
    pub id: String,
    pub title: String,
    /// The folder it started in on that computer.
    pub cwd: String,
    pub git_remote: String,
    pub branch: String,
    pub commit: String,
    pub machine: String,
    /// When the transcript was last written there, in milliseconds since 1970.
    pub modified: u64,
    /// Length and SHA-256 of the mirrored transcript: whether this computer's copy is the same, an
    /// earlier version, or has changes of its own.
    pub bytes: u64,
    pub sha256: String,
}

/// `<claude dir>\projects\<folder>\<id>.jsonl`, wherever Claude filed it.
pub fn find_transcript(claude_dir: &Path, id: &str) -> Option<PathBuf> {
    if !crate::claude::is_uuid(id) {
        return None;
    }
    let name = format!("{id}.jsonl");
    std::fs::read_dir(claude_dir.join("projects")).ok()?.flatten().map(|d| d.path().join(&name)).find(|p| p.is_file())
}

/// Size and last-written time (milliseconds), to tell whether a file changed.
pub fn stamp(path: &Path) -> Option<(u64, u64)> {
    let m = std::fs::metadata(path).ok()?;
    Some((m.len(), m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64))
}

/// The transcript up to its last whole line: Claude may be writing one right now.
pub fn whole_lines(mut bytes: Vec<u8>) -> Vec<u8> {
    let end = bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
    bytes.truncate(end);
    bytes
}

/// The files Claude keeps next to a transcript (`<id>\`: subagents, large tool output), with `/`
/// between names.
pub fn sidecar_files(dir: &Path) -> Vec<(String, PathBuf)> {
    fn walk(dir: &Path, rel: &str, depth: u32, out: &mut Vec<(String, PathBuf)>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            let Ok(kind) = e.file_type() else { continue };
            let Some(name) = e.file_name().to_str().map(str::to_string) else { continue };
            let rel = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            if kind.is_dir() && depth < 8 {
                walk(&e.path(), &rel, depth + 1, out);
            } else if kind.is_file() {
                out.push((rel, e.path()));
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, "", 0, &mut out);
    out.sort();
    out
}

pub const TRANSCRIPT: &str = "transcript.jsonl";
pub const SIDECAR: &str = "sidecar/";

/// The repository a folder is in: remote, branch and commit ('' each when it isn't one).
#[derive(Clone, Default)]
pub struct GitInfo {
    pub remote: String,
    pub branch: String,
    pub commit: String,
}

/// Asked again at most every few minutes per folder: a conversation changes every minute or so.
pub fn git_info(folder: &str) -> GitInfo {
    static CACHE: Mutex<Option<HashMap<String, (Instant, GitInfo)>>> = Mutex::new(None);
    const FRESH: Duration = Duration::from_secs(300);
    if let Some((at, info)) = CACHE.lock().unwrap().get_or_insert_with(HashMap::new).get(folder) {
        if at.elapsed() < FRESH {
            return info.clone();
        }
    }
    let info = read_git(Path::new(folder)).unwrap_or_default();
    CACHE.lock().unwrap().get_or_insert_with(HashMap::new).insert(folder.to_string(), (Instant::now(), info.clone()));
    info
}

fn read_git(folder: &Path) -> Option<GitInfo> {
    if !folder.is_dir() {
        return None;
    }
    let git = crate::git::Git::new(folder, false).ok()?;
    let limit = Duration::from_secs(5);
    let line = |args: &[&str]| -> String {
        git.run(args, limit).ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
    };
    let commit = line(&["rev-parse", "HEAD"]);
    if commit.is_empty() {
        return None;
    }
    Some(GitInfo { remote: without_credentials(&line(&["config", "--get", "remote.origin.url"])), branch: line(&["rev-parse", "--abbrev-ref", "HEAD"]), commit })
}

/// A remote URL without a user name or token in it (`https://user:token@host/x` → `https://host/x`).
pub fn without_credentials(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else { return url.to_string() };
    let host_end = rest.find('/').unwrap_or(rest.len());
    match rest[..host_end].rfind('@') {
        Some(at) => format!("{scheme}://{}", &rest[at + 1..]),
        None => url.to_string(),
    }
}

/// Writes `bytes` as `name` in `dir` through a temporary file (`~<name>.tmp`, which sync tools
/// skip or sync harmlessly), so the folder never has half a file under the real name.
pub fn write_file(dir: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let tmp = dir.join(format!("~{name}.tmp"));
    let written = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Could not write {}: {e}", dir.join(name).display()));
    }
    std::fs::rename(&tmp, dir.join(name)).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not write {}: {e}", dir.join(name).display())
    })
}

pub fn data_name(id: &str) -> String {
    format!("{id}.shmc")
}

pub fn meta_name(id: &str) -> String {
    format!("{id}.meta.shmc")
}

/// Mirrors one conversation into `dir` (this computer's subfolder). Returns false when there is
/// nothing to mirror yet (opened and closed again: no prompt, nothing to resume).
pub fn mirror_one(dir: &Path, machine: &str, key: &Key, id: &str, transcript: &Path) -> Result<bool, String> {
    let Some((title, cwd)) = crate::claude::read_transcript(transcript) else { return Ok(false) };
    let bytes = whole_lines(std::fs::read(transcript).map_err(|e| format!("Could not read {}: {e}", transcript.display()))?);
    let modified = stamp(transcript).map_or(0, |s| s.1);
    let meta = {
        let git = git_info(&cwd);
        Meta {
            version: 1,
            id: id.to_string(),
            title,
            cwd,
            git_remote: git.remote,
            branch: git.branch,
            commit: git.commit,
            machine: machine.to_string(),
            modified,
            bytes: bytes.len() as u64,
            sha256: crypt::sha256_hex(&bytes),
        }
    };
    let mut entries = vec![(TRANSCRIPT.to_string(), bytes)];
    let sidecar = transcript.with_extension("");
    for (rel, path) in sidecar_files(&sidecar) {
        // A file Claude removes meanwhile is simply left out.
        if let Ok(b) = std::fs::read(&path) {
            entries.push((format!("{SIDECAR}{rel}"), b));
        }
    }
    let data = crypt::seal(key, &crypt::aad(machine, id, "data"), &crypt::pack(&entries)?)?;
    let meta = crypt::seal(key, &crypt::aad(machine, id, "meta"), &serde_json::to_vec(&meta).map_err(|e| e.to_string())?)?;
    // The meta file last: it never points to data that isn't there yet.
    write_file(dir, &data_name(id), &data)?;
    write_file(dir, &meta_name(id), &meta)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_last_line_is_left_out() {
        assert_eq!(whole_lines(b"{\"a\":1}\n{\"b\":".to_vec()), b"{\"a\":1}\n");
        assert_eq!(whole_lines(b"{\"a\":1}\n".to_vec()), b"{\"a\":1}\n");
        assert_eq!(whole_lines(b"half".to_vec()), b"");
    }

    #[test]
    fn credentials_are_left_out_of_remotes() {
        assert_eq!(without_credentials("https://me:ghp_secret@github.com/acme/app.git"), "https://github.com/acme/app.git");
        assert_eq!(without_credentials("https://github.com/acme/app.git"), "https://github.com/acme/app.git");
        assert_eq!(without_credentials("git@github.com:acme/app.git"), "git@github.com:acme/app.git");
        assert_eq!(without_credentials("ssh://git@example.com/acme/app@v2.git"), "ssh://example.com/acme/app@v2.git");
    }

    #[test]
    fn temporary_files_are_not_left_behind() {
        let dir = std::env::temp_dir().join(format!("shellman-syncwrite-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        write_file(&dir, "a.shmc", b"one").unwrap();
        write_file(&dir, "a.shmc", b"two").unwrap();
        let names: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["a.shmc"]);
        assert_eq!(std::fs::read(dir.join("a.shmc")).unwrap(), b"two");
        assert!(write_file(&dir.join("missing"), "a.shmc", b"x").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
