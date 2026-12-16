//! 1Password's CLI (op.exe): finding it, its accounts, and reading or saving one secret. Request
//! panes use it through `op run` (http.rs); conversation sync keeps its key in 1Password with it.

use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

/// The first op call may wait for Windows Hello or for 1Password to be unlocked.
const ASK: Duration = Duration::from_secs(120);

/// 1Password's CLI: `custom`, otherwise PATH, otherwise where WinGet links it.
pub fn op_client(custom: &str) -> Result<PathBuf, String> {
    let custom = custom.trim();
    if !custom.is_empty() {
        let p = PathBuf::from(custom);
        return if p.is_file() { Ok(p) } else { Err(format!("1Password CLI not found: {custom} (Settings → Requests)")) };
    }
    let winget = std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join(r"Microsoft\WinGet\Links\op.exe"));
    crate::shell::find_on_path("op.exe").or(winget.filter(|p| p.is_file())).ok_or_else(|| {
        "The 1Password CLI isn't installed. Install it (winget install AgileBits.1Password.CLI) and turn on \
         Settings → Developer → \"Integrate with 1Password CLI\" in the 1Password app."
            .into()
    })
}

/// A 1Password account signed in on this computer (`op account list`).
#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct OpAccount {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub account_uuid: String,
}

/// The 1Password accounts op knows (none when op is missing or fails).
pub fn op_accounts(custom: &str) -> Vec<OpAccount> {
    let Ok(op) = op_client(custom) else { return Vec::new() };
    let mut cmd = Command::new(op);
    cmd.args(["account", "list", "--format", "json"]);
    match crate::proc::output_within(cmd, Duration::from_secs(20)) {
        Ok(Some(out)) if out.status.success() => serde_json::from_slice(&out.stdout).unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// op's error made actionable: with several accounts it can't ask which one without a terminal.
pub fn explain_op_error(message: &str) -> String {
    let lower = message.to_lowercase();
    if lower.contains("account") && (lower.contains("multiple") || lower.contains("--account") || lower.contains("op_account")) {
        format!("{message}\n\nThere are several 1Password accounts on this computer: choose the one to use in Settings → Requests → 1Password account.")
    } else {
        message.to_string()
    }
}

/// `--account <account>` for op, or nothing for 1Password's default. With several accounts op would
/// ask which one, and there is no terminal to ask in.
pub fn account_args(account: &str) -> Result<Vec<String>, String> {
    let account = account.trim();
    if account.is_empty() {
        return Ok(Vec::new());
    }
    if account.starts_with('-') || account.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("Invalid 1Password account: {account}"));
    }
    Ok(vec!["--account".into(), account.into()])
}

/// An `op://vault/item/field` reference that may go to op as an argument.
pub fn check_ref(reference: &str) -> Result<(), String> {
    let ok = reference.starts_with("op://") && reference.len() > 5 && !reference.chars().any(char::is_control);
    if ok { Ok(()) } else { Err(format!("Not a 1Password reference (op://vault/item/field): {reference}")) }
}

/// op's own message from a failed run.
fn failure(out: &std::process::Output) -> String {
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    explain_op_error(if err.is_empty() { "1Password CLI failed" } else { &err })
}

/// The value `reference` points to. It comes back on stdout only, never on a command line.
pub fn read(custom: &str, account: &str, reference: &str) -> Result<zeroize::Zeroizing<String>, String> {
    check_ref(reference)?;
    let mut cmd = Command::new(op_client(custom)?);
    cmd.arg("read").args(account_args(account)?).args(["--no-newline", "--", reference]);
    let out = crate::proc::output_within(cmd, ASK)?.ok_or("1Password did not answer in time")?;
    if !out.status.success() {
        return Err(failure(&out));
    }
    let value = zeroize::Zeroizing::new(String::from_utf8_lossy(&out.stdout).trim().to_string());
    let mut stdout = out.stdout;
    zeroize::Zeroize::zeroize(&mut stdout);
    Ok(value)
}

/// Saves `secret` as a new Password item named `title` in the account's default vault and returns
/// its `op://` reference. The secret goes to op in an item template on stdin: command-line
/// arguments can be read by other programs.
pub fn create_password(custom: &str, account: &str, title: &str, secret: &str) -> Result<String, String> {
    let template = zeroize::Zeroizing::new(
        serde_json::json!({
            "title": title,
            "category": "PASSWORD",
            "fields": [{ "id": "password", "type": "CONCEALED", "purpose": "PASSWORD", "label": "password", "value": secret }],
        })
        .to_string(),
    );
    let mut cmd = Command::new(op_client(custom)?);
    cmd.args(["item", "create"]).args(account_args(account)?).args(["--format", "json"]);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::proc::no_window(&mut cmd);
    let job = crate::proc::Job::new().ok_or("Could not start the 1Password CLI")?;
    let mut child = cmd.spawn().map_err(|e| format!("Could not run the 1Password CLI: {e}"))?;
    job.assign(&child);
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(template.as_bytes());
    }
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    let out = match rx.recv_timeout(ASK) {
        Ok(r) => r.map_err(|e| e.to_string())?,
        Err(_) => {
            job.kill();
            return Err("1Password did not answer in time".into());
        }
    };
    if !out.status.success() {
        return Err(failure(&out));
    }
    item_reference(&String::from_utf8_lossy(&out.stdout)).ok_or_else(|| "1Password saved the key but did not say where".into())
}

/// `op://<vault id>/<item id>/password` from `op item create --format json` output. Ids, not
/// names: a renamed item or vault still works.
pub fn item_reference(json: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let item = v.get("id")?.as_str()?;
    let vault = v.get("vault")?.get("id")?.as_str()?;
    let ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric());
    (ok(item) && ok(vault)).then(|| format!("op://{vault}/{item}/password"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explains_op_account_errors() {
        let e = explain_op_error("[ERROR] multiple accounts found; use the --account flag or set the OP_ACCOUNT environment variable");
        assert!(e.contains("Settings → Requests → 1Password account"));
        assert_eq!(explain_op_error("[ERROR] could not find item"), "[ERROR] could not find item");
        let accounts: Vec<OpAccount> = serde_json::from_str(r#"[{"url":"example.1password.com","email":"me@example.com","user_uuid":"U1","account_uuid":"A1"}]"#).unwrap();
        assert_eq!(accounts[0], OpAccount { url: "example.1password.com".into(), email: "me@example.com".into(), account_uuid: "A1".into() });
    }

    #[test]
    fn accounts_and_references_are_checked() {
        assert_eq!(account_args("").unwrap(), Vec::<String>::new());
        assert_eq!(account_args(" example.1password.com ").unwrap(), ["--account", "example.1password.com"]);
        assert!(account_args("-x").is_err());
        assert!(account_args("a b").is_err());
        assert!(check_ref("op://Private/Sync key/password").is_ok());
        assert!(check_ref("-op://x").is_err());
        assert!(check_ref("op://").is_err());
        assert!(check_ref("op://a/b\n/c").is_err());
    }

    #[test]
    fn reference_of_a_created_item() {
        let out = r#"{"id":"abc123","title":"Shellman","vault":{"id":"v0lt","name":"Private"},"category":"PASSWORD"}"#;
        assert_eq!(item_reference(out).as_deref(), Some("op://v0lt/abc123/password"));
        assert_eq!(item_reference(r#"{"id":"a/b","vault":{"id":"v"}}"#), None);
        assert_eq!(item_reference("not json"), None);
    }
}
