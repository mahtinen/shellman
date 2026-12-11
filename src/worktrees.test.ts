import { describe, expect, it } from 'vitest';
import type { Worktree } from './api';
import { branchProblem, defaultWorktreeName, folderInWorktree, folderRepo, isInside, worktreeBase, worktreeFolder, worktreeOf } from './worktrees';

describe('worktreeFolder', () => {
  it('goes next to the repository, or in the folder chosen', () => {
    expect(worktreeFolder('C:\\Projects\\shop', '', 'fix-login')).toBe('C:\\Projects\\shop.worktrees\\fix-login');
    expect(worktreeFolder('C:/Projects/shop/', '', 'a b:c')).toBe('C:/Projects\\shop.worktrees\\a-b-c');
    expect(worktreeFolder('C:\\Projects\\shop', 'D:\\trees\\', 'claude/fix')).toBe('D:\\trees\\claude-fix');
    expect(worktreeFolder('C:\\Projects\\shop', '', '...')).toBe('C:\\Projects\\shop.worktrees\\worktree');
  });
});

describe('branchProblem', () => {
  it('accepts ordinary names and explains the others', () => {
    expect(branchProblem('claude/fix-login')).toBeNull();
    expect(branchProblem('fix login')).toMatch(/spaces/);
    expect(branchProblem('-x')).not.toBeNull();
    expect(branchProblem('a..b')).not.toBeNull();
    expect(branchProblem('a:b')).not.toBeNull();
    expect(branchProblem('x.lock')).not.toBeNull();
    expect(branchProblem('')).not.toBeNull();
  });
});

describe('defaultWorktreeName', () => {
  it('numbers the next free name after the session', () => {
    expect(defaultWorktreeName('Shop API', 'claude/', [])).toBe('shop-api-1');
    expect(defaultWorktreeName('Shop API', 'claude/', ['main', 'claude/shop-api-1', 'claude/Shop-API-2'])).toBe('shop-api-3');
    expect(defaultWorktreeName('ääkköset', '', [])).toBe('aakkoset-1');
    expect(defaultWorktreeName('***', '', [])).toBe('work-1');
  });
});

describe('folderInWorktree and isInside', () => {
  it('opens in the same folder of the repository', () => {
    expect(folderInWorktree('C:\\t\\fix', 'api/web/')).toBe('C:\\t\\fix\\api\\web');
    expect(folderInWorktree('C:\\t\\fix\\', '')).toBe('C:\\t\\fix');
    expect(isInside('C:\\T\\Fix\\api', 'c:/t/fix')).toBe(true);
    expect(isInside('C:\\t\\fix2', 'C:\\t\\fix')).toBe(false);
  });
});

describe('worktreeOf and worktreeBase', () => {
  const wt = (path: string, branch: string | null, extra: Partial<Worktree> = {}): Worktree => ({ path, branch, head: 'abc', main: false, locked: false, prunable: false, ...extra });
  const main = wt('C:\\Projects\\app', 'main', { main: true });
  const claudes = wt('C:\\Projects\\app\\.claude\\worktrees\\fix', 'worktree-fix');
  const beside = wt('C:\\Projects\\app.worktrees\\shop-1', 'claude/shop-1');
  const gone = wt('C:\\Projects\\app.worktrees\\old', 'claude/old', { prunable: true });
  const all = [main, claudes, beside, gone];

  it('finds the innermost worktree a folder is in', () => {
    expect(worktreeOf('C:\\Projects\\app\\src', all)).toBe(main);
    expect(worktreeOf('c:\\projects\\app\\.claude\\worktrees\\fix\\src', all)).toBe(claudes);
    expect(worktreeOf('C:\\Projects\\app.worktrees\\shop-1', all)).toBe(beside);
    expect(worktreeOf('C:\\Projects\\app.worktrees\\old', all)).toBeNull();
    expect(worktreeOf('C:\\Projects\\other', all)).toBeNull();
  });

  it('compares a linked worktree with the main branch, the main one with its last commit', () => {
    expect(worktreeBase(claudes, { mainBranch: 'main', worktrees: all })).toEqual({ base: 'merge-base:main', baseLabel: 'main' });
    expect(worktreeBase(main, { mainBranch: 'main', worktrees: all })).toEqual({ base: 'HEAD', baseLabel: '' });
    // The repository's main branch, not whatever the main worktree has checked out.
    expect(worktreeBase(beside, { mainBranch: 'origin/main', worktrees: [{ ...main, branch: 'feature' }, beside] })).toEqual({ base: 'merge-base:origin/main', baseLabel: 'origin/main' });
    expect(worktreeBase(beside, { mainBranch: null, worktrees: all })).toEqual({ base: 'merge-base:main', baseLabel: 'main' });
    expect(worktreeBase(beside, { mainBranch: null, worktrees: [{ ...main, branch: null }, beside] })).toEqual({ base: 'HEAD', baseLabel: '' });
    expect(worktreeBase(wt('C:\\x', 'main'), { mainBranch: 'main', worktrees: all })).toEqual({ base: 'HEAD', baseLabel: '' });
  });

  it('places a folder in its repository: the main worktree\'s same folder and its own branch', () => {
    const info = { top: 'C:\\Projects\\app.worktrees\\shop-1', prefix: 'api/', branch: 'claude/shop-1', mainBranch: 'main', worktrees: all };
    expect(folderRepo(info)).toEqual({ main: 'C:\\Projects\\app\\api', branch: 'claude/shop-1', linked: true });
    expect(folderRepo({ ...info, top: 'C:\\Projects\\app', prefix: '', branch: 'main' })).toEqual({ main: 'C:\\Projects\\app', branch: 'main', linked: false });
    expect(folderRepo({ ...info, worktrees: [] })).toBeNull();
  });
});
