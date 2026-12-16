//! The conversation sync key: 32 random bytes, written as text so it can be copied to another
//! computer, a fingerprint that can be shown in its place, and the check file that tells a sync
//! folder's key apart from another one.
//!
//! The key is kept either in 1Password (read with `op read` once per app run) or, the plain way, in
//! a file in Shellman's settings folder. It only protects the copies in the sync folder: the
//! conversations themselves are plain files in Claude's folder on this computer, so whoever can read
//! Shellman's settings can read them anyway.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

pub type Key = Zeroizing<[u8; 32]>;

const PREFIX: &str = "shellman-sync-1:";
/// In the sync folder: which key the folder's files are encrypted with.
pub const CHECK_FILE: &str = "shellman-sync.json";
const CHECK_TEXT: &[u8] = b"Shellman Claude conversation sync";
const CHECK_AAD: &str = "shellman-claude-sync/1|check";
/// In Shellman's settings folder, for a key that isn't in 1Password.
pub const LOCAL_FILE: &str = "claude-sync.key";

pub fn generate() -> Key {
    use aes_gcm::aead::rand_core::RngCore;
    let mut key = Zeroizing::new([0u8; 32]);
    aes_gcm::aead::OsRng.fill_bytes(key.as_mut());
    key
}

fn checksum(key: &[u8; 32]) -> [u8; 4] {
    Sha256::digest(key)[..4].try_into().unwrap()
}

/// `shellman-sync-1:` and the key with a short checksum, so a typo is caught when it is pasted.
pub fn to_text(key: &Key) -> Zeroizing<String> {
    let mut raw = Zeroizing::new([0u8; 36]);
    raw[..32].copy_from_slice(key.as_ref());
    raw[32..].copy_from_slice(&checksum(key));
    Zeroizing::new(format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(raw.as_ref())))
}

pub fn parse(text: &str) -> Result<Key, String> {
    // Copied from an email or a password manager: spaces and line breaks may come along.
    let text: Zeroizing<String> = Zeroizing::new(text.chars().filter(|c| !c.is_whitespace()).collect());
    let body = text.strip_prefix(PREFIX).ok_or("That isn't a Shellman sync key (it starts with shellman-sync-1:)")?;
    let raw = Zeroizing::new(URL_SAFE_NO_PAD.decode(body).map_err(|_| "The key has a typo: it has characters a key can't have")?);
    if raw.len() != 36 {
        return Err("The key has a typo: it is too short or too long".into());
    }
    let mut key = Zeroizing::new([0u8; 32]);
    key.copy_from_slice(&raw[..32]);
    if raw[32..] != checksum(&key) {
        return Err("The key has a typo: its last characters don't match the rest".into());
    }
    Ok(key)
}

/// A fingerprint to show instead of the key (`ABCD-1234-EF56-7890`). It isn't secret: it tells
/// whether two computers have the same key without showing it.
pub fn key_id(key: &Key) -> String {
    let mut h = Sha256::new();
    h.update(b"shellman-sync-key-id");
    h.update(key.as_ref());
    let hex: String = h.finalize()[..8].iter().map(|b| format!("{b:02X}")).collect();
    hex.as_bytes().chunks(4).map(|c| std::str::from_utf8(c).unwrap()).collect::<Vec<_>>().join("-")
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Check {
    version: u32,
    key_id: String,
    key_check: String,
}

/// The id of the key the folder's files are encrypted with; None when no key was set for it yet.
pub fn folder_key_id(folder: &Path) -> Result<Option<String>, String> {
    Ok(read_check(folder)?.map(|c| c.key_id))
}

fn read_check(folder: &Path) -> Result<Option<Check>, String> {
    let path = folder.join(CHECK_FILE);
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|_| format!("{} is damaged. Delete it and set the key again.", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Could not read {}: {e}", path.display())),
    }
}

/// Makes sure `key` is the folder's key: the first key set for a folder becomes its key; another
/// one is refused, with both fingerprints in the message. `replace` makes `key` the folder's key
/// even when it had another one (what was synced with that one can't be read any more).
pub fn ensure_check(folder: &Path, key: &Key, replace: bool) -> Result<(), String> {
    if !folder.is_dir() {
        return Err(format!("Sync folder not found: {}", folder.display()));
    }
    let id = key_id(key);
    if !replace {
        if let Some(check) = read_check(folder)? {
            let sealed = URL_SAFE_NO_PAD.decode(&check.key_check).unwrap_or_default();
            if check.key_id != id || super::crypt::open(key, CHECK_AAD, &sealed).ok().as_deref() != Some(CHECK_TEXT) {
                return Err(format!(
                    "This sync folder uses the key {}, and this computer has the key {id}. Enter the folder's key (copy it from the computer that set it up).",
                    check.key_id
                ));
            }
            return Ok(());
        }
    }
    let sealed = super::crypt::seal(key, CHECK_AAD, CHECK_TEXT)?;
    let check = Check { version: 1, key_id: id, key_check: URL_SAFE_NO_PAD.encode(sealed) };
    let text = serde_json::to_string_pretty(&check).map_err(|e| e.to_string())?;
    crate::config::write_atomic(&folder.join(CHECK_FILE), text.as_bytes(), false)
}

pub fn local_path(config_dir: &Path) -> PathBuf {
    config_dir.join(LOCAL_FILE)
}

pub fn save_local(config_dir: &Path, key: &Key) -> Result<(), String> {
    std::fs::create_dir_all(config_dir).map_err(|e| format!("Could not create {}: {e}", config_dir.display()))?;
    let text = to_text(key);
    crate::config::write_atomic(&local_path(config_dir), format!("{}\r\n", text.as_str()).as_bytes(), false)
}

/// The key kept in Shellman's settings folder; None when there is none.
pub fn load_local(config_dir: &Path) -> Result<Option<Key>, String> {
    let path = local_path(config_dir);
    match std::fs::read_to_string(&path) {
        Ok(text) => parse(&Zeroizing::new(text)).map(Some).map_err(|e| format!("{}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Could not read {}: {e}", path.display())),
    }
}

pub fn delete_local(config_dir: &Path) -> Result<(), String> {
    match std::fs::remove_file(local_path(config_dir)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not delete the key file: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("shellman-synckey-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn text_round_trips_and_catches_typos() {
        let key = generate();
        let text = to_text(&key);
        assert!(text.starts_with(PREFIX) && text.len() == PREFIX.len() + 48, "{}", text.as_str());
        assert_eq!(*parse(&text).unwrap(), *key);
        // Pasted with a line break in the middle and spaces around it.
        let (a, b) = text.split_at(30);
        assert_eq!(*parse(&format!("  {a}\r\n{b} ")).unwrap(), *key);
        // One character changed.
        let mut typo: Vec<char> = text.chars().collect();
        let at = PREFIX.len() + 5;
        typo[at] = if typo[at] == 'A' { 'B' } else { 'A' };
        assert!(parse(&typo.into_iter().collect::<String>()).unwrap_err().contains("typo"));
        assert!(parse(&text[..text.len() - 2]).is_err());
        assert!(parse("op://vault/item/field").unwrap_err().contains("isn't a Shellman sync key"));
        assert_ne!(*generate(), *key);
    }

    #[test]
    fn key_id_is_stable_and_short() {
        let key: Key = Zeroizing::new([1; 32]);
        let id = key_id(&key);
        assert_eq!(id, key_id(&Zeroizing::new([1; 32])));
        assert_ne!(id, key_id(&Zeroizing::new([2; 32])));
        assert_eq!(id.len(), 19);
        assert!(id.chars().all(|c| c == '-' || c.is_ascii_hexdigit() && !c.is_ascii_lowercase()));
    }

    #[test]
    fn folder_check_accepts_its_key_only() {
        let dir = temp_dir("check");
        let (first, other) = (generate(), generate());
        assert_eq!(folder_key_id(&dir).unwrap(), None);
        ensure_check(&dir, &first, false).unwrap();
        assert_eq!(folder_key_id(&dir).unwrap(), Some(key_id(&first)));
        ensure_check(&dir, &first, false).unwrap();
        let err = ensure_check(&dir, &other, false).unwrap_err();
        assert!(err.contains(&key_id(&first)) && err.contains(&key_id(&other)), "{err}");
        // Replacing makes the other key the folder's key.
        ensure_check(&dir, &other, true).unwrap();
        assert!(ensure_check(&dir, &first, false).is_err());
        // A file with the right id but a check that doesn't open is refused too.
        let text = std::fs::read_to_string(dir.join(CHECK_FILE)).unwrap();
        let forged = text.replace(&key_id(&other), &key_id(&first));
        std::fs::write(dir.join(CHECK_FILE), forged).unwrap();
        assert!(ensure_check(&dir, &first, false).is_err());
        assert!(ensure_check(&dir.join("missing"), &first, false).unwrap_err().contains("not found"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_key_file() {
        let dir = temp_dir("local");
        assert!(load_local(&dir).unwrap().is_none());
        let key = generate();
        save_local(&dir, &key).unwrap();
        assert_eq!(*load_local(&dir).unwrap().unwrap(), *key);
        std::fs::write(local_path(&dir), "shellman-sync-1:broken").unwrap();
        assert!(load_local(&dir).is_err());
        delete_local(&dir).unwrap();
        delete_local(&dir).unwrap();
        assert!(load_local(&dir).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
