# Plan: Claude conversation sync between workstations

Status: plan only, nothing implemented yet.

## Goal

Pick up a Claude Code conversation that was started on another computer, one conversation at a time.
Nothing is synced as a whole and nothing is overwritten silently.

- Every Shellman mirrors the conversations of its own Claude terminals into a sync folder about once a
  minute. The folder is any folder both computers can see; OneDrive is the expected one.
- Each computer writes only to its own subfolder (`<sync folder>\<machine name>\`).
- On another computer, **Import Claude conversation…** lists what the other computers have mirrored.
  Importing one copies it into this computer's Claude Code data and opens a terminal that resumes it.
  From then on this computer mirrors it too, in the same way.
- Files in the sync folder are **encrypted by Shellman** (AES-256-GCM) before they get there. The key
  lives in 1Password and is read with `op read` once per app session, and it is only kept in memory.
  OneDrive (and anyone who can read the tenant) only ever sees ciphertext.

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
6. **Organisation policy.** Check whether storing encrypted work data in the work OneDrive is allowed.

## Design

### Settings (`src/config.ts`, `src/types.ts`, `src/settingsDialog.ts`)

New settings. Defaults keep the feature off, and old config files keep loading (config version stays 1):

| Setting | Default | Meaning |
|---|---|---|
| `claudeSyncFolder` | `''` | The sync folder. Empty means off. |
| `claudeSyncKeyRef` | `''` | `op://vault/item/field` reference to the key. This is a reference, not a secret. |
| `claudeSyncMachine` | `''` | Subfolder name. Empty means `%COMPUTERNAME%`. |

- Add the settings to `normalizeConfig`, with tests in `config.test.ts` (an old file without the
  fields, and bad values).
- `op.exe` and the 1Password account come from the existing `opPath` / `opAccount` settings.
- UI: a "Claude conversation sync" group in Settings with a folder picker, the key reference, a
  **Create key in 1Password** button, the machine name, and one plain sentence explaining that
  transcripts contain command output and are stored encrypted in that folder.
- Validation: the key reference must start with `op://` and must not start with `-`. The machine name
  must be a valid single folder name.

### The key (Rust, `src-tauri/src/claudesync/key.rs`)

- **Create:** 32 random bytes from the OS RNG, base64-encoded, saved with
  `op item create --category password ...`. Pass the value through a template on stdin, never as a
  command-line argument, because arguments are visible to other processes. Then store the resulting
  `op://` reference in the setting.
- **Read:** `op read --account <opAccount> <ref>` through `http::op_client` (move `op_client` and
  `explain_op_error` into a small shared `op.rs`). Validate the account as `http.rs` already does.
  Hold the key in a `Mutex<Option<Zeroizing<[u8; 32]>>>` in Tauri state, and never write it to disk
  or to logs.
- **Key check:** `<sync folder>\shellman-sync.json` holds `{ "version": 1, "keyCheck": "<base64>" }`,
  where `keyCheck` is a fixed text encrypted with the key. A wrong key then gives a clear error instead
  of a pile of files that won't decrypt. The first machine creates this file.
- **Unavailable key** (1Password locked, prompt cancelled, `op` missing): mirroring pauses, the status
  bar shows "Conversation sync paused", and clicking it retries. Never fall back to plain text.

### File format (`src-tauri/src/claudesync/crypt.rs`)

Each conversation is stored as two files in `<sync folder>\<machine>\`:

- `<id>.meta.shmc`: small and encrypted, holding JSON:
  `{ id, title, cwd, gitRemote, branch, commit, machine, modified, lines, bytes, claudeVersion }`.
  The title is the first user prompt, cut short, so it has to be encrypted too.
- `<id>.shmc`: an encrypted, compressed bundle of `<id>.jsonl` plus the files in `<id>\`, stored as a
  zip with deflate (the `zip` crate). Compressing first makes transcripts several times smaller.

Container: `magic "SHMC" | version u8 | nonce 12 bytes | ciphertext+tag`. Use AES-256-GCM (`aes-gcm`
crate) with a fresh random nonce for every write. The associated data is
`"shellman-claude-sync/1|<machine>|<id>|meta|data"`, so a file renamed or moved to another
machine's folder or id fails to decrypt instead of being imported under the wrong name.

New crates: `aes-gcm`, `zeroize`, `zip` (deflate only), `getrandom` (if `aes-gcm`'s `OsRng` is not
enough). Keep the default features off where possible.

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
- Handle OneDrive: a target file can be locked briefly while it syncs, so retry on the next tick and
  don't report an error. A source file that doesn't exist yet is skipped quietly.

### Listing and import (`src-tauri/src/claudesync/import.rs`)

- `claude_sync_list()`: decrypt every `*.meta.shmc` in the other machines' folders. Group them by
  conversation id and keep the newest copy per id. For each, report how it compares with this computer:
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
- `config.test.ts`: new settings defaults and bad values. `claudeSync.test.ts`: grouping and matching.
- e2e (`e2e/run.mjs`): a temporary `SHELLMAN_CONFIG_DIR`, `CLAUDE_CONFIG_DIR` and sync folder, and a
  fake `op` set through the `opPath` setting (a small `.cmd` that prints a fixed test key). Two
  "machines" are simulated by two machine names over the same sync folder. Steps: mirror a hand-made
  `.jsonl`, list it as the other machine, import it, and check that the file landed in the right
  project folder and a terminal opened with `--resume <id>`. No real 1Password and no real OneDrive.

## Docs

- `README.md`: a feature section (what syncs, where, the encryption, the 1Password key) and setup
  steps.
- `docs/index.html`: a feature card plus a FAQ entry ("Can I continue a Claude conversation on another
  computer?") and its JSON-LD copy.
- Use only made-up names in examples and screenshots (`C:\Projects\…`, `example.com`, machine
  names like `LAPTOP` / `DESKTOP`).

## Suggested order of work

1. Phase 0 checks, and record the answers in this file.
2. `claudesync` module: encoding, crypto, bundle, compare. Pure functions with tests first.
3. Key creation and reading via `op`, plus the key check file.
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
- Should Claude's per-project memory (`projects\<dir>\memory\`) be offered as a separate, explicit
  import? Not in v1.
