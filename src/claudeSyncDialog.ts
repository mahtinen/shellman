/**
 * Claude conversation sync: its part of Settings (folder, computer name, key), and the dialog that
 * imports a conversation another computer mirrored.
 */
import { api } from './api';
import { timeAgo } from './claude';
import { keyRefProblem, machineNameProblem, matchesQuery, statusBadge, suggestTargets, syncOn, type SyncedConversation } from './claudeSync';
import { choiceDialog, confirmDialog, dialog, toast } from './dialogs';
import { h } from './dom';
import { pickDirectory } from './sessionEditor';
import { store } from './store';
import type { ClaudeSyncKeySource } from './types';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Where a key that isn't in 1Password is kept. */
function keyFilePath(): string {
  return `${store.sys.configDir.replace(/[\\/]+$/, '')}\\claude-sync.key`;
}

/** Why the plain key file is fine: said where it is chosen and again once it is made. */
const PLAIN_KEY_NOTE =
  "It is saved unencrypted in Shellman's settings folder, like the rest of your Shellman settings. That is enough for what it protects: " +
  'the copies in the sync folder. On this computer your Claude conversations are plain files anyway, so whoever can read your Shellman ' +
  "settings can read them too. Don't use this key for anything else.";

function saveKey(source: ClaudeSyncKeySource, keyRef: string, keyId: string, folder: string): void {
  store.update((c) => {
    c.settings.claudeSyncFolder = folder;
    c.settings.claudeSyncKeySource = source;
    c.settings.claudeSyncKeyRef = keyRef;
    c.settings.claudeSyncKeyId = keyId;
  });
}

/** Shows a new key kept on this computer, once it is made, so it can be copied to the others. */
function showNewKey(text: string, keyId: string): void {
  const copy = h('button', { class: 'btn', type: 'button' }, 'Copy key');
  copy.addEventListener('click', () => void api.clipboardWrite(text).then(() => toast('Key copied'), (e) => toast(String(e), 'error')));
  dialog({
    title: 'Your sync key',
    width: 560,
    className: 'sync-key-dialog',
    body: [
      h('p', { class: 'dialog-text' }, 'Use this key on your other computers: Settings → Claude sync → Enter key.'),
      h('div', { class: 'row sync-key-row' }, h('code', { class: 'mono sync-key-text' }, text), copy),
      h('p', { class: 'hint' }, `Fingerprint ${keyId}. You can copy the key again from Settings later.`),
      h('p', { class: 'hint' }, `${PLAIN_KEY_NOTE} File: ${keyFilePath()}`),
    ],
    buttons: [{ label: 'Done', kind: 'primary' }],
    focus: copy,
  });
}

/** Asks for one line of text; `check` returns an error to show, or null to close with the value. */
function askText(title: string, label: string, hint: string, placeholder: string, check: (value: string) => Promise<string | null>): void {
  const input = h('input', { class: 'input mono', placeholder, spellcheck: false, autocomplete: 'off' });
  const error = h('div', { class: 'field-error' });
  dialog({
    title,
    width: 520,
    body: [h('label', { class: 'field' }, h('span', null, label), input, h('small', { class: 'hint' }, hint)), error],
    buttons: [
      { label: 'Cancel' },
      {
        label: 'Use key',
        kind: 'primary',
        onClick: async () => {
          error.textContent = '';
          const problem = await check(input.value.trim());
          if (problem) error.textContent = problem;
          return !problem;
        },
      },
    ],
    focus: input,
  });
}

/**
 * The Claude sync part of Settings. The key buttons act right away (a key is made, checked against
 * the sync folder and kept), and also keep the folder they were used with; folder and name are
 * otherwise saved with Settings.
 */
export function claudeSyncSettings(): { el: HTMLElement[]; values: () => { claudeSyncFolder: string; claudeSyncMachine: string } } {
  const s = store.settings;
  const folder = h('input', { class: 'input mono', value: s.claudeSyncFolder, placeholder: 'A folder your computers share, e.g. in OneDrive', spellcheck: false });
  const browse = h('button', { class: 'btn', type: 'button' }, 'Browse…');
  browse.addEventListener('click', async () => {
    const d = await pickDirectory(folder.value);
    if (d) folder.value = d;
  });
  const machine = h('input', { class: 'input', value: s.claudeSyncMachine, spellcheck: false });
  void api.computerName().then((n) => (machine.placeholder = n || 'This computer'));
  const machineError = h('div', { class: 'field-error' });
  machine.addEventListener('input', () => (machineError.textContent = machineNameProblem(machine.value) ?? ''));
  const keyBox = h('div', { class: 'sync-key' });

  const opPath = () => store.settings.opPath;
  const opAccount = () => store.settings.opAccount;
  /** The folder typed in, which a key is set for. */
  const chosenFolder = (): string | null => {
    const f = folder.value.trim().replace(/^"(.*)"$/, '$1');
    if (!f) toast('Choose the sync folder first.', 'error');
    return f || null;
  };

  const newKey = async (source: 'local' | '1password', replace: boolean) => {
    const f = chosenFolder();
    if (!f) return;
    const busy = source === '1password' ? setTimeout(() => toast('Saving the key in 1Password…'), 600) : undefined;
    try {
      const made = await api.claudeSyncNewKey(f, source, replace, opPath(), opAccount());
      saveKey(source, made.keyRef ?? '', made.keyId, f);
      render();
      if (made.text) showNewKey(made.text, made.keyId);
      else
        dialog({
          title: 'Sync key saved in 1Password',
          width: 520,
          body: [
            h('p', { class: 'dialog-text' }, `The key is in 1Password as "Shellman conversation sync key (${made.keyId})".`),
            h('p', { class: 'dialog-text' }, 'On your other computers, choose Use key from 1Password and enter this reference:'),
            h('code', { class: 'mono sync-key-text' }, made.keyRef ?? ''),
          ],
          buttons: [
            { label: 'Copy reference', onClick: () => void api.clipboardWrite(made.keyRef ?? '').then(() => toast('Reference copied')) },
            { label: 'Done', kind: 'primary' },
          ],
        });
    } catch (e) {
      toast(errorText(e), 'error', 12000);
    } finally {
      clearTimeout(busy);
    }
  };

  const enterKey = () => {
    const f = chosenFolder();
    if (!f) return;
    askText('Enter sync key', 'Key from your other computer', PLAIN_KEY_NOTE, 'shellman-sync-1:…', async (text) => {
      if (!text) return 'Paste the key.';
      try {
        saveKey('local', '', await api.claudeSyncUseKey(f, { text }, opPath(), opAccount()), f);
        render();
        return null;
      } catch (e) {
        return errorText(e);
      }
    });
  };

  const opKey = () => {
    const f = chosenFolder();
    if (!f) return;
    askText('Use key from 1Password', '1Password reference', 'The reference the first computer showed. Shellman reads the key from 1Password once each time it starts.', 'op://vault/item/password', async (ref) => {
      const problem = keyRefProblem(ref);
      if (problem) return problem;
      try {
        saveKey('1password', ref, await api.claudeSyncUseKey(f, { keyRef: ref }, opPath(), opAccount()), f);
        render();
        return null;
      } catch (e) {
        return errorText(e);
      }
    });
  };

  const replaceKey = async () => {
    const how = await choiceDialog(
      'Replace the sync key?',
      'Conversations already in the sync folder were encrypted with the current key and can\'t be read with a new one. Every computer needs the new key.',
      [
        { label: 'Cancel', value: null },
        { label: 'New key on this computer', value: 'local' as const },
        { label: 'New key in 1Password', value: '1password' as const, kind: 'primary' },
      ],
    );
    if (how) await newKey(how, true);
  };

  const removeKey = async () => {
    if (!(await confirmDialog('Remove the sync key?', 'This computer stops mirroring its Claude conversations. What is in the sync folder stays there.', 'Remove', true))) return;
    try {
      await api.claudeSyncRemoveKey();
      saveKey('none', '', '', folder.value.trim());
      render();
    } catch (e) {
      toast(errorText(e), 'error');
    }
  };

  const button = (label: string, onClick: () => void, primary = false) => h('button', { class: `btn${primary ? ' primary' : ''}`, type: 'button', onclick: onClick }, label);

  function render(): void {
    const st = store.settings;
    if (st.claudeSyncKeySource === 'none') {
      keyBox.replaceChildren(
        h('span', { class: 'field-label' }, 'Key'),
        h('p', { class: 'hint' }, 'Files in the sync folder are encrypted. Make a key on your first computer, then use the same key on the others.'),
        h('div', { class: 'row sync-key-buttons' }, button('New key in 1Password', () => void newKey('1password', false), true), button('New key on this computer', () => void newKey('local', false))),
        h('small', { class: 'hint' }, "On this computer: kept in Shellman's settings folder, unencrypted (see below)."),
        h('div', { class: 'row sync-key-buttons' }, button('Use key from 1Password…', opKey), button('Enter key…', enterKey)),
      );
      return;
    }
    const where = st.claudeSyncKeySource === '1password' ? `in 1Password (${st.claudeSyncKeyRef})` : `in Shellman's settings folder (${keyFilePath()})`;
    keyBox.replaceChildren(
      h('span', { class: 'field-label' }, 'Key'),
      h('p', null, h('b', null, 'Key set'), ` · ${st.claudeSyncKeyId || 'fingerprint unknown'}`, h('small', { class: 'hint' }, `Kept ${where}.`)),
      h(
        'div',
        { class: 'row sync-key-buttons' },
        st.claudeSyncKeySource === 'local'
          ? button('Copy key', () => void api.claudeSyncKeyText().then((t) => api.clipboardWrite(t)).then(() => toast('Key copied'), (e) => toast(errorText(e), 'error')))
          : null,
        button('Replace key…', () => void replaceKey()),
        button('Remove key', () => void removeKey()),
      ),
    );
  }
  render();

  return {
    el: [
      h(
        'p',
        { class: 'hint' },
        'Continue a Claude conversation on another computer. Each computer copies the conversations of its Claude terminals, encrypted, into a folder ' +
          'that all of them can see (OneDrive, Dropbox, Syncthing, a network share). Another computer imports one with Import Claude conversation… ' +
          'Transcripts include command output and file contents.',
      ),
      h('label', { class: 'field' }, h('span', null, 'Sync folder'), h('div', { class: 'row' }, folder, browse), h('small', { class: 'hint' }, 'Empty: no sync.')),
      h('label', { class: 'field' }, h('span', null, "This computer's name"), machine, h('small', { class: 'hint' }, 'Its subfolder in the sync folder. Empty: the computer\'s name.'), machineError),
      keyBox,
      h('p', { class: 'hint' }, PLAIN_KEY_NOTE.replace('It is saved', 'A key made on this computer is saved')),
    ],
    values: () => ({
      claudeSyncFolder: folder.value.trim().replace(/^"(.*)"$/, '$1'),
      claudeSyncMachine: machineNameProblem(machine.value) ? store.settings.claudeSyncMachine : machine.value.trim(),
    }),
  };
}

/** What a chosen conversation should be resumed with: a folder, and whether it is a copy. */
async function chooseTarget(item: SyncedConversation, openCwds: string[], asCopy: boolean): Promise<string | null> {
  const targets = suggestTargets(item, store.config.sessions.filter((s) => !s.connection), openCwds);
  return new Promise((resolve) => {
    let result: string | null = null;
    const select = h('select', { class: 'input' }, ...targets.map((t) => h('option', { value: t.cwd }, `${t.label} · ${t.cwd}`)), h('option', { value: '' }, 'Another folder…'));
    const other = h('input', { class: 'input mono', placeholder: 'C:\\Projects\\…', spellcheck: false, hidden: targets.length > 0 });
    const browse = h('button', { class: 'btn', type: 'button', hidden: targets.length > 0 }, 'Browse…');
    select.addEventListener('change', () => {
      other.hidden = browse.hidden = select.value !== '';
    });
    browse.addEventListener('click', async () => {
      const d = await pickDirectory(other.value);
      if (d) other.value = d;
    });
    const error = h('div', { class: 'field-error' });
    dialog({
      title: asCopy ? 'Import as a copy' : 'Import Claude conversation',
      width: 560,
      body: [
        h('p', { class: 'dialog-text' }, `"${item.title}" ran in ${item.cwd} on ${item.machine}${item.branch ? `, on branch ${item.branch}` : ''}.`),
        h('label', { class: 'field' }, h('span', null, 'Resume it in'), select, h('div', { class: 'row' }, other, browse)),
        h('small', { class: 'hint' }, 'The code isn\'t synced: pull the branch there first if it isn\'t there yet.'),
        error,
      ],
      buttons: [
        { label: 'Cancel' },
        {
          label: 'Import',
          kind: 'primary',
          onClick: () => {
            const cwd = (select.value || other.value).trim().replace(/^"(.*)"$/, '$1');
            if (!cwd) {
              error.textContent = 'Choose a folder.';
              return false;
            }
            result = cwd;
          },
        },
      ],
      onClose: () => resolve(result),
    });
  });
}

export interface ImportHost {
  /** Folders of open terminals, to offer as targets. */
  openCwds(): string[];
  /** True when a terminal has this conversation open. */
  isOpen(id: string): boolean;
  /** Opens a terminal that resumes conversation `id` in `cwd`. */
  resume(id: string, cwd: string): void;
  openSettings(): void;
}

/** Lists what the other computers mirrored; choosing one imports it and resumes it in a new tab. */
export async function importClaudeConversation(host: ImportHost): Promise<void> {
  if (!syncOn(store.settings)) {
    const go = await confirmDialog('Claude conversation sync is off', 'Choose a sync folder and a key in Settings → Claude sync first, on this computer and the one the conversation is on.', 'Open Settings');
    if (go) host.openSettings();
    return;
  }
  const slow = setTimeout(() => toast('Reading the sync folder…'), 700);
  let listing;
  try {
    listing = await api.claudeSyncList();
  } catch (e) {
    toast(errorText(e), 'error', 12000);
    return;
  } finally {
    clearTimeout(slow);
  }
  const search = h('input', { class: 'input', placeholder: 'Search titles, folders, branches, computers', spellcheck: false });
  const list = h('div', { class: 'import-list sync-list' });
  let close = () => {};
  const pick = (item: SyncedConversation) => {
    close();
    void importOne(host, item);
  };
  const render = () => {
    const shown = listing.items.filter((i) => matchesQuery(i, search.value));
    list.replaceChildren(
      ...shown.map((i) => {
        const badge = statusBadge(i.status);
        return h(
          'button',
          { class: 'import-row sync-row', type: 'button', onclick: () => pick(i) },
          h('span', { class: 'import-name' }, i.title, h('small', { class: 'hint' }, [i.machine, timeAgo(i.modified), i.branch, i.cwd].filter(Boolean).join(' · '))),
          badge ? h('span', { class: `chip ${i.status === 'diverged' ? 'err' : 'ok'}` }, badge) : null,
        );
      }),
    );
    if (!shown.length) list.append(h('div', { class: 'import-row skipped' }, listing.items.length ? 'Nothing matches.' : 'Nothing to import: your other computers have no conversations this one doesn\'t have.'));
  };
  search.addEventListener('input', render);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = listing.items.find((i) => matchesQuery(i, search.value));
      if (first) {
        e.preventDefault();
        e.stopPropagation();
        pick(first);
      }
    }
  });
  render();
  ({ close } = dialog({
    title: 'Import Claude conversation',
    width: 640,
    body: [
      search,
      list,
      listing.unreadable
        ? h('small', { class: 'hint' }, `${listing.unreadable} ${listing.unreadable === 1 ? 'file' : 'files'} in the sync folder could not be read: still downloading, or encrypted with another key.`)
        : null,
    ],
    buttons: [{ label: 'Close' }],
    focus: search,
  }));
}

async function importOne(host: ImportHost, item: SyncedConversation): Promise<void> {
  let asCopy = item.status === 'diverged';
  if (asCopy) {
    const ok = await confirmDialog('Both computers changed this conversation', `"${item.title}" changed here and on ${item.machine} since it was last synced. Import ${item.machine}'s version as a copy, next to the one here?`, 'Import as a copy');
    if (!ok) return;
  }
  if (item.status === 'update' && host.isOpen(item.id)) {
    return toast('This conversation is open in a terminal. Close it first, then import the newer version.', 'error', 8000);
  }
  // An update replaces this computer's copy where it is; a new one (or a copy) goes where the user says.
  const target = item.status === 'update' && item.localCwd ? item.localCwd : await chooseTarget(item, host.openCwds(), asCopy);
  if (!target) return;
  for (;;) {
    let result;
    try {
      result = await api.claudeSyncImport({ id: item.id, folder: item.folder, targetCwd: target, asCopy });
    } catch (e) {
      return toast(errorText(e), 'error', 10000);
    }
    if (result.state === 'upToDate') return toast('This computer already has all of this conversation.');
    if (result.state === 'diverged') {
      const ok = await confirmDialog('Both computers changed this conversation', `It changed here too since it was last synced. Import ${item.machine}'s version as a copy, next to the one here?`, 'Import as a copy');
      if (!ok) return;
      asCopy = true;
      continue;
    }
    host.resume(result.id, result.cwd);
    void branchNote(item, result.cwd);
    return;
  }
}

/** Says which branch the conversation was on, and plainly when the folder is on another one. */
async function branchNote(item: SyncedConversation, cwd: string): Promise<void> {
  if (!item.branch) return;
  const here = await api.gitStatus(cwd).catch(() => null);
  const there = `${item.branch}${item.commit ? ` (${item.commit.slice(0, 7)})` : ''}`;
  if (here?.branch && here.branch !== item.branch) toast(`On ${item.machine} this conversation was on branch ${there}; this folder is on ${here.branch}.`, 'info', 12000);
  else toast(`Imported from ${item.machine}, where it was on branch ${there}.`);
}
