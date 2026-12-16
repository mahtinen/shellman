/**
 * Claude conversation sync between computers (see src-tauri/src/claudesync): what the frontend
 * tells the backend, and how the list of other computers' conversations is shown.
 */
import type { LaunchSpec, Settings } from './types';

/** The settings the backend uses, sent whenever they change. */
export interface SyncSettings {
  folder: string;
  machine: string;
  keySource: Settings['claudeSyncKeySource'];
  keyRef: string;
  opPath: string;
  opAccount: string;
}

export function syncSettings(s: Settings): SyncSettings {
  return {
    folder: s.claudeSyncFolder,
    machine: s.claudeSyncMachine,
    keySource: s.claudeSyncKeySource,
    keyRef: s.claudeSyncKeyRef,
    opPath: s.opPath,
    opAccount: s.opAccount,
  };
}

/** A folder and a key: conversations are mirrored. */
export function syncOn(s: Settings): boolean {
  return !!s.claudeSyncFolder && s.claudeSyncKeySource !== 'none';
}

export interface SyncStatus {
  /** 'attention': paused, `message` says why. */
  state: 'off' | 'ok' | 'attention';
  message: string;
  /** The key is missing or isn't the sync folder's: fixed in Settings. */
  needsKey: boolean;
  lastMirror: number;
  /** Conversations taken out of the sync folder by hand. */
  removed: string[];
}

/** A conversation another computer mirrored. */
export interface SyncedConversation {
  id: string;
  title: string;
  /** The folder it started in on that computer. */
  cwd: string;
  gitRemote: string;
  branch: string;
  commit: string;
  machine: string;
  modified: number;
  bytes: number;
  /** The subfolder it is in (the computer's). */
  folder: string;
  /** new: not here; update: newer there; diverged: both changed. */
  status: 'new' | 'update' | 'diverged';
  /** Where this computer's copy resumes, when it has one. */
  localCwd: string | null;
}

export interface SyncListing {
  items: SyncedConversation[];
  /** Files that couldn't be read (still downloading, damaged, or another key). */
  unreadable: number;
}

export type ImportResult = { state: 'done'; id: string; cwd: string } | { state: 'diverged' } | { state: 'upToDate' };

export interface NewSyncKey {
  /** A key kept on this computer, as text: shown once it is made, to copy to the other computers. */
  text: string | null;
  /** A key saved in 1Password: its reference. */
  keyRef: string | null;
  keyId: string;
}

/** The conversations of open Claude terminals that have started, each once. */
export function trackedIds(specs: Pick<LaunchSpec, 'claudeId' | 'claudeStarted'>[]): string[] {
  const ids = specs.filter((s) => s.claudeId && s.claudeStarted).map((s) => s.claudeId as string);
  return [...new Set(ids)];
}

/** Why `name` can't be this computer's subfolder name, or null when it can ('' = the computer's name). */
export function machineNameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return null;
  if (n.length > 64) return 'Use at most 64 characters.';
  if (/^(con|prn|aux|nul)$/i.test(n) || /^[.~ ]/.test(n) || /[. ]$/.test(n) || !/^[\p{L}\p{N}\-_. ]+$/u.test(n)) {
    return 'Use letters, digits, - and _.';
  }
  return null;
}

/** Why `ref` isn't a 1Password reference, or null. */
export function keyRefProblem(ref: string): string | null {
  const r = ref.trim();
  return /^op:\/\/[^/\s][^\n]*\/[^\n]+$/.test(r) ? null : 'A 1Password reference looks like op://vault/item/field.';
}

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
const pathKey = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

/** A folder to resume a conversation in, and why it is offered. */
export interface Target {
  cwd: string;
  label: string;
}

/**
 * Folders on this computer for a conversation from another one, best first: where this computer's
 * own copy resumes, the same path, then saved sessions and open terminals in a folder of the same name.
 */
export function suggestTargets(item: Pick<SyncedConversation, 'cwd' | 'localCwd'>, sessions: { name: string; cwd: string }[], open: string[]): Target[] {
  const out: Target[] = [];
  const add = (cwd: string, label: string) => {
    if (cwd && !out.some((t) => pathKey(t.cwd) === pathKey(cwd))) out.push({ cwd, label });
  };
  if (item.localCwd) add(item.localCwd, 'Where it is on this computer');
  const name = baseName(item.cwd).toLowerCase();
  for (const s of sessions) if (pathKey(s.cwd) === pathKey(item.cwd)) add(s.cwd, s.name);
  for (const cwd of open) if (pathKey(cwd) === pathKey(item.cwd)) add(cwd, 'Open terminal');
  if (name) {
    for (const s of sessions) if (baseName(s.cwd).toLowerCase() === name) add(s.cwd, s.name);
    for (const cwd of open) if (baseName(cwd).toLowerCase() === name) add(cwd, 'Open terminal');
  }
  return out;
}

/** The badge next to a conversation in the import list. */
export function statusBadge(status: SyncedConversation['status']): string {
  return status === 'update' ? 'newer there' : status === 'diverged' ? 'both changed' : '';
}

/** Matches the search box: every word somewhere in the title, folder, branch or computer. */
export function matchesQuery(item: Pick<SyncedConversation, 'title' | 'cwd' | 'branch' | 'machine'>, query: string): boolean {
  const text = `${item.title} ${item.cwd} ${item.branch} ${item.machine}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => text.includes(w));
}
