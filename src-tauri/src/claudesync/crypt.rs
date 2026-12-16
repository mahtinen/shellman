//! What goes into the sync folder: AES-256-GCM sealed files, and the compressed bundle of one
//! conversation's files inside them.
//!
//! A sealed file is `"SHMC" | version u8 | nonce (12 bytes) | ciphertext and tag`. The associated
//! data names the machine, the conversation and the part (`meta` or `data`), so a file that was
//! renamed or moved to another machine's folder fails to open instead of being read as something
//! else.

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use std::io::{Read, Write};

const MAGIC: &[u8; 4] = b"SHMC";
const VERSION: u8 = 1;
const NONCE: usize = 12;

/// The largest conversation unpacked (all its files together). Far above any real transcript;
/// it stops a damaged or hostile bundle from filling the disk or memory.
const MAX_UNPACKED: u64 = 2 << 30;

/// What a sealed file is bound to. The machine is compared without case, as Windows folder names are.
pub fn aad(machine: &str, id: &str, part: &str) -> String {
    format!("shellman-claude-sync/1|{}|{id}|{part}", machine.to_lowercase())
}

pub fn seal(key: &[u8; 32], aad: &str, plain: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new(key.into());
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let sealed = cipher.encrypt(&nonce, Payload { msg: plain, aad: aad.as_bytes() }).map_err(|_| "Could not encrypt".to_string())?;
    let mut out = Vec::with_capacity(5 + NONCE + sealed.len());
    out.extend_from_slice(MAGIC);
    out.push(VERSION);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// Fails the same way for a wrong key, a damaged file and a moved one: they can't be told apart.
pub fn open(key: &[u8; 32], aad: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() < 5 + NONCE + 16 || &data[..4] != MAGIC {
        return Err("Not a Shellman sync file".into());
    }
    if data[4] != VERSION {
        return Err("Written by a newer Shellman".into());
    }
    let nonce = Nonce::from_slice(&data[5..5 + NONCE]);
    Aes256Gcm::new(key.into())
        .decrypt(nonce, Payload { msg: &data[5 + NONCE..], aad: aad.as_bytes() })
        .map_err(|_| "Could not be decrypted (another key, or a damaged file)".into())
}

/// One file of a bundle: a relative path with `/` between names, and its bytes.
pub type Entry = (String, Vec<u8>);

/// Packs files into one compressed blob: for each, `path length u32 | path | size u64 | bytes`.
pub fn pack(entries: &[Entry]) -> Result<Vec<u8>, String> {
    let mut z = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
    for (path, bytes) in entries {
        check_path(path)?;
        let write = |z: &mut flate2::write::DeflateEncoder<Vec<u8>>| -> std::io::Result<()> {
            z.write_all(&(path.len() as u32).to_le_bytes())?;
            z.write_all(path.as_bytes())?;
            z.write_all(&(bytes.len() as u64).to_le_bytes())?;
            z.write_all(bytes)
        };
        write(&mut z).map_err(|e| e.to_string())?;
    }
    z.finish().map_err(|e| e.to_string())
}

pub fn unpack(blob: &[u8]) -> Result<Vec<Entry>, String> {
    let damaged = || "The conversation's bundle is damaged".to_string();
    let mut plain = Vec::new();
    flate2::read::DeflateDecoder::new(blob).take(MAX_UNPACKED + 1).read_to_end(&mut plain).map_err(|_| damaged())?;
    if plain.len() as u64 > MAX_UNPACKED {
        return Err("The conversation is too large to import".into());
    }
    let mut entries = Vec::new();
    let mut rest = &plain[..];
    while !rest.is_empty() {
        let len = u32::from_le_bytes(take(&mut rest, 4)?.try_into().unwrap()) as usize;
        let path = String::from_utf8(take(&mut rest, len)?.to_vec()).map_err(|_| damaged())?;
        check_path(&path)?;
        let size = u64::from_le_bytes(take(&mut rest, 8)?.try_into().unwrap());
        let bytes = take(&mut rest, usize::try_from(size).map_err(|_| damaged())?)?.to_vec();
        entries.push((path, bytes));
    }
    Ok(entries)
}

/// The next `n` bytes of `rest`.
fn take<'a>(rest: &mut &'a [u8], n: usize) -> Result<&'a [u8], String> {
    if rest.len() < n {
        return Err("The conversation's bundle is damaged".into());
    }
    let (part, after) = rest.split_at(n);
    *rest = after;
    Ok(part)
}

/// A path inside the bundle stays inside the folder it is unpacked into.
fn check_path(path: &str) -> Result<(), String> {
    let ok = !path.is_empty()
        && path.split('/').all(|p| !p.is_empty() && p != "." && p != ".." && !p.ends_with('.') && !p.ends_with(' '))
        && !path.chars().any(|c| c.is_control() || matches!(c, '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'));
    if ok { Ok(()) } else { Err(format!("Unexpected file name in the bundle: {path}")) }
}

/// SHA-256 as lowercase hex.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [7; 32];

    fn deflate(bytes: &[u8]) -> Vec<u8> {
        let mut z = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        z.write_all(bytes).unwrap();
        z.finish().unwrap()
    }

    #[test]
    fn sealed_files_open_only_with_the_same_key_and_name() {
        let aad1 = aad("LAPTOP", "id-1", "meta");
        let sealed = seal(&KEY, &aad1, b"hello").unwrap();
        assert_eq!(open(&KEY, &aad1, &sealed).unwrap(), b"hello");
        // Folder names are the same in any case on Windows.
        assert_eq!(open(&KEY, &aad("laptop", "id-1", "meta"), &sealed).unwrap(), b"hello");
        assert!(open(&[8; 32], &aad1, &sealed).is_err());
        assert!(open(&KEY, &aad("DESKTOP", "id-1", "meta"), &sealed).is_err());
        assert!(open(&KEY, &aad("LAPTOP", "id-2", "meta"), &sealed).is_err());
        assert!(open(&KEY, &aad("LAPTOP", "id-1", "data"), &sealed).is_err());
        let mut damaged = sealed.clone();
        *damaged.last_mut().unwrap() ^= 1;
        assert!(open(&KEY, &aad1, &damaged).is_err());
        assert!(open(&KEY, &aad1, b"SHMC").is_err());
        // A fresh nonce every time: the same text never seals the same way twice.
        assert_ne!(seal(&KEY, &aad1, b"hello").unwrap(), sealed);
    }

    #[test]
    fn bundles_round_trip() {
        let entries = vec![("transcript.jsonl".to_string(), b"{\"a\":1}\n".repeat(1000)), ("sidecar/subagents/x.jsonl".to_string(), Vec::new())];
        let blob = pack(&entries).unwrap();
        assert!(blob.len() < 200, "compressed: {}", blob.len());
        assert_eq!(unpack(&blob).unwrap(), entries);
        assert_eq!(unpack(&pack(&[]).unwrap()).unwrap(), vec![]);
    }

    #[test]
    fn bundle_paths_stay_inside() {
        for bad in ["", "../x", "a/../b", "/x", "a//b", "C:/x", "a\\b", "con.", "x/./y"] {
            assert!(pack(&[(bad.to_string(), vec![])]).is_err(), "{bad}");
        }
        // Bytes that don't make up a whole entry.
        assert!(unpack(&deflate(b"ab")).is_err());
        // A size that runs past the end.
        let entry = [&1u32.to_le_bytes()[..], b"x", &100u64.to_le_bytes()].concat();
        assert!(unpack(&deflate(&entry)).is_err());
    }
}
