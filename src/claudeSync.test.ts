import { describe, expect, it } from 'vitest';
import { keyRefProblem, machineNameProblem, matchesQuery, suggestTargets, syncOn, syncSettings, trackedIds } from './claudeSync';
import { defaultSettings } from './config';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

describe('claude sync', () => {
  it('is on with a folder and a key', () => {
    const s = defaultSettings();
    expect(syncOn(s)).toBe(false);
    expect(syncOn({ ...s, claudeSyncFolder: 'D:\\Sync' })).toBe(false);
    expect(syncOn({ ...s, claudeSyncFolder: 'D:\\Sync', claudeSyncKeySource: 'local' })).toBe(true);
    expect(syncSettings({ ...s, claudeSyncFolder: 'D:\\Sync', opAccount: 'example.1password.com' })).toMatchObject({ folder: 'D:\\Sync', keySource: 'none', opAccount: 'example.1password.com' });
  });

  it('tracks started Claude terminals once each', () => {
    expect(trackedIds([{ claudeId: A, claudeStarted: true }, { claudeId: B, claudeStarted: false }, {}, { claudeId: A, claudeStarted: true }])).toEqual([A]);
  });

  it('checks the computer name and the 1Password reference', () => {
    expect(machineNameProblem('')).toBeNull();
    expect(machineNameProblem('LAPTOP')).toBeNull();
    expect(machineNameProblem('work pc_2')).toBeNull();
    for (const bad of ['..', 'a/b', 'a\\b', '~x', 'con', 'a:b', 'x.']) expect(machineNameProblem(bad)).not.toBeNull();
    expect(keyRefProblem('op://Private/Shellman sync key/password')).toBeNull();
    expect(keyRefProblem('op://')).not.toBeNull();
    expect(keyRefProblem('shellman-sync-1:abc')).not.toBeNull();
  });

  it('suggests where to resume a conversation from another computer', () => {
    const sessions = [
      { name: 'App', cwd: 'C:\\Projects\\app' },
      { name: 'App (old)', cwd: 'D:\\Old\\App' },
      { name: 'Other', cwd: 'C:\\Projects\\other' },
    ];
    const item = { cwd: 'C:\\Users\\me\\src\\app', localCwd: null };
    expect(suggestTargets(item, sessions, ['C:\\Users\\me\\src\\app\\', 'C:\\Projects\\app'])).toEqual([
      { cwd: 'C:\\Users\\me\\src\\app\\', label: 'Open terminal' },
      { cwd: 'C:\\Projects\\app', label: 'App' },
      { cwd: 'D:\\Old\\App', label: 'App (old)' },
    ]);
    // A copy this computer has resumes where it is.
    expect(suggestTargets({ ...item, localCwd: 'E:\\app' }, sessions, [])[0]).toEqual({ cwd: 'E:\\app', label: 'Where it is on this computer' });
    expect(suggestTargets({ cwd: '/home/me/tool', localCwd: null }, sessions, [])).toEqual([]);
  });

  it('searches titles, folders, branches and computers', () => {
    const item = { title: 'Fix the login', cwd: 'C:\\Projects\\app', branch: 'claude/login', machine: 'LAPTOP' };
    expect(matchesQuery(item, '')).toBe(true);
    expect(matchesQuery(item, 'login laptop')).toBe(true);
    expect(matchesQuery(item, 'login desktop')).toBe(false);
  });
});
