# Plan: Claude conversation sync between workstations

Status: implemented (branch `claude-conversation-sync`), not yet tried between two real computers (step 8).

## Goal

Pick up a Claude Code conversation that was started on another computer, one conversation at a time.
Nothing is synced as a whole and nothing is overwritten silently.

- Every Shellman mirrors the conversations of its own Claude terminals into a sync folder about once a
  minute. The folder is **any folder both computers can see**: OneDrive, Dropbox, Google Drive,
  Syncthing, a network share, a USB stick. Shellman only reads and writes ordinary files there and
  never talks to the sync service itself.
- Each computer writes only to its own subfolder (`<sync folder>\<machine name>\`).
- On another computer, **Import Claude conversation…** lists what the other computers have mirrored.
  Importing one copies it into this computer's Claude Code data and opens a terminal that resumes it.
  From then on this computer mirrors it too, in the same way.
- Files in the sync folder are **encrypted by Shellman** (AES-256-GCM) before they get there. The sync
  service, and anyone who can read the account it uses, only ever sees ciphertext.
- The user chooses where the key lives (see "The key" below):
  - **1Password:** Shellman generates the key, saves it in 1Password and reads it with `op read` once
    per app session. Nothing secret is stored on the computer.
  - **On this computer:** Shellman generates the key, keeps it unencrypted in its settings folder
    (`<config dir>\claude-sync.key`) and shows it right away, so it can be entered on the other computers.
    Copy key in Settings copies it again later. The dialog that makes it, and Settings, say where it is kept
    and why that is enough (see "Why a plain key file is enough").

Not in scope: syncing code (the branch still has to be pushed and pulled), syncing Claude's memory or
settings, merging two copies that both changed, automatic deletion.

## Background: how Claude Code stores a conversation

```
<claude dir>\projects\<encoded cwd>\<conversation id>.jsonl   one JSON object per line, appended to
<claude dir>\projects\<encoded cwd>\<conversation id>\        sometimes: subagent transcripts, large tool output
```

- `<claude dir>` is `%CLAUDE_CONFIG_DIR%` when set, otherwise `%USERPROFILE%\.claude`.
- `<encoded cwd>` is the working directory with every character other than `A-Z a-z 0-9` replaced by
  `-`, so `C:\Projects\app` becomes `C--Projects-app`.
- `claude --resume <id>` only looks in the folder for the directory it runs in.
- Shellman already gives every Claude terminal its own id (`src/claude.ts`, `LaunchSpec.claudeId` and
  `claudeStarted` in `src/types.ts`, persisted in `src/snapshot.ts`). So it knows exactly which files
  belong to its terminals.

## Phase 0: confirm the assumptions (by hand, before writing code)

Do these on two machines. Each answer decides a detail below.

**Answers so far** (one machine, Claude Code 2.1.349, by moving files between two project folders):

1. Resume works from another folder: the `.jsonl` moved into the folder encoded from a different path resumes
   there, keeps its memory of the conversation, and Claude reports the new folder as its working directory.
2. The `.jsonl` alone is enough. The sidecar folder (`subagents\`, large tool output) is bundled anyway.
3. Encoding: `claude.rs` already has the rule (every character but A-Z a-z 0-9 becomes `-`, counted in UTF-16;
   names over 200 characters are cut and get a hash). Import refuses a target whose name would be cut unless
   Claude's folder for it exists already, since the hash isn't known.
4. Append-only on resume: the old bytes stay as they were. So "remote is ahead" is a byte-prefix check; the
   meta file carries the mirrored length and SHA-256 so the list can tell new / newer / same / both changed
   without downloading the conversation.
5. Import as a copy: replacing every occurrence of the id with a new uuid (in the transcript and the sidecar
   files) gives a conversation that resumes under the new id. `--fork-session` also works, but needs the
   original id present locally, which is exactly what a diverged copy can't have.
6. and 7. Still to check, with a real work OneDrive and a second computer.

1. **Resume at another path.** Copy a `.jsonl` file to the other machine into the folder encoded from
   a *different* repo path, then run `claude --resume <id>` there. Does it resume, and does Claude cope
   with the old paths inside the transcript?
2. **Sidecar folder.** Does resume need the `<id>\` folder, or does it work with the `.jsonl` alone?
   (The plan bundles it anyway, but if it isn't needed, v1 can skip it.)
3. **Encoding rules.** Check long paths (over ~200 characters may be shortened or hashed), non-ASCII
   characters, and drive-letter case. Write down the exact rule for `encode_project_dir`.
4. **Append-only.** Does Claude only ever append to the `.jsonl`? Check after a `/compact`, a `/rewind`
   and a resumed session. If it always appends, the "remote is ahead" check can be a byte-prefix
   comparison; if not, it compares the set of message `uuid`s.
5. **Import as a copy.** To keep both copies when they have diverged, either rewrite every `sessionId`
   in the imported file to a new UUID, or import it under its own id in a temporary place and use
   `claude --resume <id> --fork-session`. Find out which one works.
6. **Organisation policy.** If the sync folder belongs to a work account (such as a work OneDrive),
   check whether storing encrypted work data there is allowed.
7. **Sync tools.** Watch how two or three tools treat the folder: OneDrive "files on demand"
   placeholders (does reading one download it, and how long does that take?), Syncthing's
   `.sync-conflict-…` files, Dropbox's "conflicted copy" files, and the temporary names they use while
   downloading.

## Design

### Settings (`src/config.ts`, `src/types.ts`, `src/settingsDialog.ts`)

New settings. Defaults keep the feature off, and old config files keep loading (config version stays 1):

| Setting | Default | Meaning |
|---|---|---|
| `claudeSyncFolder` | `''` | The sync folder, on any sync service. Empty means off. |
| `claudeSyncKeySource` | `'none'` | `'none'`, `'1password'` or `'local'` (a file in Shellman's settings folder). |
| `claudeSyncKeyRef` | `''` | With `'1password'`: the `op://vault/item/field` reference to the key. A reference, not a secret. |
| `claudeSyncKeyId` | `''` | Fingerprint of the key in use (see below), so Settings can show which key is set without showing it. Not secret. |
| `claudeSyncMachine` | `''` | Subfolder name. Empty means `%COMPUTERNAME%`. |

The key itself is **never** in `config.json`. With `'local'`, it is in its own file next to it,
`<config dir>\claude-sync.key` (see "The key").

- Add the settings to `normalizeConfig`, with tests in `config.test.ts` (an old file without the
  fields, and bad values).
- `op.exe` and the 1Password account come from the existing `opPath` / `opAccount` settings.
- UI: a "Claude conversation sync" group in Settings with a folder picker, the machine name, the key
  controls described under "The key", and one plain sentence explaining that transcripts contain
  command output and are stored encrypted in that folder.
- Validation: the key reference must start with `op://` and must not start with `-`. The machine name
  must be a valid single folder name.

### The key (Rust, `src-tauri/src/claudesync/key.rs`)

**The key, as text.** 32 random bytes from the OS RNG, written as
`shellman-sync-1:` + base64url, with a short checksum at the end so a typo is caught when the key is
pasted. In memory it is always held as a `Mutex<Option<Zeroizing<[u8; 32]>>>` in Tauri state. It is
never written to `config.json`, never logged, and never sent to the frontend after it has been shown
once.

**Key id (fingerprint).** The first 8 bytes of `SHA-256("shellman-sync-key-id" || key)`, shown as
`ABCD-1234-EF56-7890`. Settings shows it so the user can see that both computers use the same key
without the key being shown. It is not secret.

**Settings → key, first computer.** Two buttons:

- **Generate and store in 1Password**
  - Generate the key and save it with `op item create --category password ...`. Pass the value through
    a template on stdin, never as a command-line argument, because arguments are visible to other
    processes.
  - Store the resulting `op://` reference in `claudeSyncKeyRef`, and set `claudeSyncKeySource` to
    `'1password'`.
- **New key on this computer**
  - Generate the key, save it in `<config dir>\claude-sync.key` and set `claudeSyncKeySource` to `'local'`.
  - Show it in a dialog with a **Copy** button, to enter on the other computers. The dialog says where the
    file is, that it is unencrypted, and why that is enough. The same is said next to the button before
    the key is made.

**Settings → key, other computers.** Two ways in:

- **Use a key from 1Password**: enter or paste an `op://` reference.
- **Enter key**: paste the key text. Shellman checks its format and checksum and the sync folder's key
  check (below) before saving, so a wrong key is refused right away.

**Once a key is set**, Settings shows "Key set · ABCD-1234-EF56-7890" and where it is kept (the
`op://` reference, or the key file's path), and these buttons:

- **Copy key** (key on this computer only): copies it, to set up another computer.

- **Replace key**: asks first, because conversations already mirrored with the old key can't be read
  with the new one.
- **Remove key**: deletes the stored key and turns mirroring off.

With 1Password, the key is never shown: other computers use its reference.

**Where each source keeps the key between app starts**

- **1Password:** nowhere on the computer. `op read --account <opAccount> <ref>` runs once per app
  session, the first time sync needs it. It goes through `http::op_client`; move `op_client` and
  `explain_op_error` into a small shared `op.rs`. Validate the account as `http.rs` already does.
- **On this computer:** `<config dir>\claude-sync.key`, unencrypted, written atomically like the other
  config files. Read when sync first needs it.

**Why a plain key file is enough.** The key only protects the copies in the sync folder from the sync
service and whoever can read that account. On the computer itself, Claude keeps the same conversations as
plain files (`<claude dir>\projects`), next to `.env` files and the rest, so anyone who can read Shellman's
settings folder can read them directly; protecting the key better than the data it stands in for adds
nothing. The key is never used for anything more sensitive (SSH, request secrets). This replaces the
earlier idea of Windows Credential Manager, which needed more code for no real gain.

**Rule change.** `CLAUDE.md` says "Shellman never stores passwords or private keys". It now names this one
exception: the sync key in `<config dir>\claude-sync.key`, when the user keeps it on the computer, never used
for anything else and never in `config.json`, a log or a command line.

**Key check.** `<sync folder>\shellman-sync.json` holds
`{ "version": 1, "keyId": "ABCD-1234-EF56-7890", "keyCheck": "<base64>" }`, where `keyCheck` is a fixed
text encrypted with the key.

- A wrong key then gives a clear error ("This folder uses key ABCD-…, this computer has key 9F3C-…")
  instead of a pile of files that won't decrypt.
- The first machine creates the file. If it already exists, the key the user sets must match it.

**Unavailable key** (1Password locked, prompt cancelled, `op` missing, credential deleted):

- Mirroring pauses and the status bar shows "Conversation sync paused". Clicking it retries, or opens
  Settings when the key is gone.
- Never fall back to plain text.

### File format (`src-tauri/src/claudesync/crypt.rs`)

Each conversation is stored as two files in `<sync folder>\<machine>\`:

- `<id>.meta.shmc`: small and encrypted, holding JSON:
  `{ id, title, cwd, gitRemote, branch, commit, machine, modified, lines, bytes, claudeVersion }`.
  The title is the first user prompt, cut short, so it has to be encrypted too.
- `<id>.shmc`: an encrypted, compressed bundle of `<id>.jsonl` plus the files in `<id>\`: for each
  file its relative path and bytes, the whole deflated (`flate2`, already in the build). Compressing first
  makes transcripts several times smaller. Paths are checked on unpacking so nothing lands outside the
  conversation's folder.

Container: `magic "SHMC" | version u8 | nonce 12 bytes | ciphertext+tag`. Use AES-256-GCM (`aes-gcm`
crate) with a fresh random nonce for every write. The associated data is
`"shellman-claude-sync/1|<machine>|<id>|meta|data"`, so a file renamed or moved to another
machine's folder or id fails to decrypt instead of being imported under the wrong name.

New crates: `aes-gcm` (its `OsRng` for keys and nonces), `zeroize`, `sha2` (key id, transcript hashes),
`flate2` (was already a dependency of a dependency).

### Mirroring (`src-tauri/src/claudesync/mirror.rs`)

- The frontend tells the backend which conversations to mirror:
  `claude_sync_track([{ id, cwd }])`, sent whenever Claude terminals open, close or start. Tracked
  conversations are those with `claudeStarted` set, plus imported ones.
- A background thread runs about every 60 s, and also right away when a terminal closes and when the
  app exits. For each tracked id it finds the source file, and if size or mtime changed since the last
  mirror, it bundles, encrypts and writes it: first to `<name>.tmp` in the target folder, then renames
  it. It writes the meta file last, so the meta never points to data that isn't there yet.
- It remembers what was last mirrored (id, size, mtime) in `<config dir>\claude-sync-state.json`,
  written atomically like the other config files. Conversations whose terminal closed while Shellman
  wasn't running are then caught up on the next start.
- `gitRemote`, `branch` and `commit` come from `git.rs`, with a quick timeout. If the folder isn't a
  repo, they are left empty.
- **Works with any sync tool.** Each computer only writes to its own subfolder, so two computers never
  write the same file and the sync tool has nothing to merge.
  - A target file can be locked for a moment while the tool uploads it. Retry on the next tick without
    reporting an error.
  - Writes use temp-then-rename. The temporary name is `~<name>.tmp`, which most tools skip or sync
    harmlessly.
  - A source file that doesn't exist yet is skipped quietly.
- **No service-specific code.** There is no OneDrive, Dropbox or other API. The folder can also be a
  network share or a removable drive. If it's missing (drive not plugged in, share offline), mirroring
  waits and the status bar says so.

### Listing and import (`src-tauri/src/claudesync/import.rs`)

- `claude_sync_list()`: decrypt every `*.meta.shmc` in the other machines' folders. Group them by
  conversation id and keep the newest copy per id.
  - Read only names that match `<uuid>.meta.shmc` / `<uuid>.shmc` exactly. That ignores sync tools'
    conflict copies (`… (conflicted copy) …`, `.sync-conflict-…`), their temporary files and our own
    `~….tmp`.
  - A file that won't decrypt (still downloading, damaged, or written with another key) is left out
    of the list and counted in a quiet "n files could not be read" note.
  - Files that are only placeholders (OneDrive "files on demand" and similar) are downloaded when
    read. Read meta files with a timeout so one slow file doesn't block the list.
  - For each conversation, report how it compares with this computer:
  - `new`: not on this computer.
  - `ahead`: the local copy is an earlier version of the remote one (prefix or uuid check, see Phase 0.4).
  - `same` / `behind`: hidden, because there is nothing to import.
  - `diverged`: both have changes the other lacks. Only "import as a copy" is offered.
- `claude_sync_import({ id, machine, targetCwd, asCopy })`:
  1. Decrypt and unpack into a temporary folder.
  2. If the id exists locally: `ahead` replaces it, but only if no open terminal is using it (the
     frontend checks open panes' `claudeId`, and the backend checks again by refusing when the file
     changed in the last few seconds). `diverged` without `asCopy` is refused.
  3. With `asCopy`, give the conversation a new id (method from Phase 0.5).
  4. Move it into `<claude dir>\projects\<encode(targetCwd)>\`, writing a temporary file first and then
     renaming.
  5. Return the id that was used.
- `targetCwd`: the frontend proposes saved sessions and open terminals whose `gitRemote` matches, then
  ones whose folder name matches, and lets the user choose any folder.

### Frontend

- `src/claudeSync.ts` (pure logic, unit tested): grouping and labelling the list, matching a target
  folder by remote or name, and the list of tracked ids built from panes.
- Import dialog (command palette "Import Claude conversation…", plus a button in the status bar when
  the feature is on): a searchable list showing title, machine, when it changed, branch, and an
  "update" or "both changed" badge. Choosing one asks for the target folder (preselected) and then
  opens a new tab with `{ cwd, command: <saved session's claude command or "claude">, claudeId,
  claudeStarted: true }`. That uses the existing resume path in `claudeCommand`.
- After an import, show the conversation's branch and commit, and say so plainly if the folder is on
  another branch. Shellman doesn't switch branches itself.
- Pane context menu: "Remove from sync folder" deletes this machine's mirrored copy and stops
  mirroring that conversation.
- Status bar: a small sync indicator, but only when the feature is on and something needs attention
  (paused, key missing, folder missing).

## Tests

- Rust unit tests: `encode_project_dir` (the cases from Phase 0.3); encrypt/decrypt round trip; wrong
  key, a moved file (associated data) and a damaged file all fail; prefix/uuid comparison for
  new / ahead / same / behind / diverged; import refuses `diverged` without `asCopy`; mirroring skips
  unchanged files; temp-then-rename leaves no partial files.
- Rust unit tests for the key: text format round trip; a typo fails the checksum; the key id is
  stable; the key check accepts the right key and refuses another one with both ids in the message;
  conflict-copy and temporary file names are ignored by the listing.
- The key file: written, read back, a damaged one refused, removed.
- `config.test.ts`: new settings defaults and bad values. `claudeSync.test.ts`: grouping and matching.
- e2e (`e2e/run.mjs`): a temporary `SHELLMAN_CONFIG_DIR`, `CLAUDE_CONFIG_DIR` and a plain temporary
  folder as the sync folder. Two "machines" are simulated by two machine names over the same folder.
  - **Key on this computer:** generate it, check that the dialog shows it and says where it is kept, that
    it is in the key file and not in `config.json`, and that Settings shows only the key id. Then, as the
    second machine, paste it, and check that a typo and another key are refused.
  - **1Password key:** a fake `op` set through the `opPath` setting (a small `.cmd` that keeps what
    `item create` gets and gives it back to `read`).
  - **Both:** mirror a hand-made `.jsonl`, list it as the other machine, import it, and check that the
    file landed in the right project folder and a terminal opened with `--resume <id>`.
  - No real 1Password and no real sync service. The e2e runs as its own phase (`sync`), with a fake
    `claude.cmd` on PATH that prints how it was started.

## Docs

- `README.md`: a feature section covering what syncs, that any sync folder works, the encryption, the
  two key options (and where the key on this computer is kept, and why that is enough), and setup steps for the
  first and the second computer.
- `CLAUDE.md`: the rule change for the key file (see "The key").
- `docs/index.html`: a feature card plus a FAQ entry ("Can I continue a Claude conversation on another
  computer?") and its JSON-LD copy.
- Use only made-up names in examples and screenshots (`C:\Projects\…`, `example.com`, machine
  names like `LAPTOP` / `DESKTOP`).

## Suggested order of work

1. Phase 0 checks, and record the answers in this file.
2. `claudesync` module: encoding, crypto, bundle, compare. Pure functions with tests first.
3. Key: text format, key id, key check file, key file, and creation and reading via
   `op`.
4. Mirror thread, state file and the `claude_sync_track` command.
5. List and import commands.
6. Settings UI, import dialog, status indicator, pane menu item.
7. e2e, README and website.
8. Try it between two real machines for a while before releasing.

## Open questions

- Should mirroring also cover Claude conversations that Shellman didn't start (for example, chosen from
  a list of recent ones in this folder)? v1 says no.
- Should old mirrored copies be cleaned up automatically (for example, after 90 days)? v1 says no, only
  the manual "Remove from sync folder".
- Should a key also be accepted from a file or an environment variable (for people who keep secrets in
  another password manager's CLI)? v1 says no: 1Password or paste.
- Should Claude's per-project memory (`projects\<dir>\memory\`) be offered as a separate, explicit
  import? Not in v1.
