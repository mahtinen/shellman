/**
 * Which repository a terminal's folder is in, asked from git once a minute at most per folder. A
 * worktree next to the repository (`C:\Projects\app-fix` of `C:\Projects\app`) is outside the session's
 * folder, but the sidebar still lists a terminal there under that session.
 */
import { api } from './api';
import { pathKey } from './config';
import { folderRepo, type FolderRepo } from './worktrees';

/** Long enough that redrawing the sidebar doesn't start git; short enough to see a new checkout. */
const FRESH_MS = 60_000;

const known = new Map<string, { repo: FolderRepo | null; at: number }>();
const asking = new Set<string>();

/**
 * What is known about `folder` now: undefined until git has answered, null outside a repository.
 * Asks git when it doesn't know yet (or knew a while ago) and calls `changed` with a new answer.
 */
export function repoOfFolder(folder: string, changed: () => void): FolderRepo | null | undefined {
  const key = pathKey(folder);
  const entry = known.get(key);
  if ((!entry || Date.now() - entry.at > FRESH_MS) && !asking.has(key)) {
    asking.add(key);
    void api
      .worktreeInfo(folder)
      .then((info) => (info ? folderRepo(info) : null))
      .catch(() => null)
      .then((repo) => {
        asking.delete(key);
        const before = known.get(key)?.repo;
        known.set(key, { repo, at: Date.now() });
        if (JSON.stringify(before) !== JSON.stringify(repo)) changed();
      });
  }
  return entry?.repo;
}
