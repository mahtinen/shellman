import '@xterm/xterm/css/xterm.css';
import './styles.css';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { api } from './api';
import { bundledChangelog, releasesSince, type Release } from './changelog';
import { compareVersions, isTrackableClaude, timeAgo, type RecentConversation } from './claude';
import { syncOn, syncSettings, trackedIds, type SyncStatus } from './claudeSync';
import { importClaudeConversation } from './claudeSyncDialog';
import { collections } from './collections';
import { baseName, deleteGroup, groupColor, groupPath, newGroup, ownerSession, pathKey, sessionColor, uid } from './config';
import { connectionCommand, connectionKindName, connectionLabel, connectionTarget, newSshConnection, parseQuickConnect } from './connection';
import { choiceDialog, confirmDialog, isDialogOpen, promptDialog, toast } from './dialogs';
import { FilesPane } from './filesPane';
import { appendText } from './note';
import { latestNote, NotePane } from './notePane';
import { askNewWorktree, askRemoveWorktree } from './worktreeDialog';
import { folderInWorktree, isInside, worktreeBase, worktreeOf } from './worktrees';
import { clamp, h, isEditableTarget, setChildren } from './dom';
import { icons, type IconName } from './icons';
import { importSessions } from './importDialog';
import { matchKey, matchRequestKey, shortcutFor, type Match } from './keys';
import { showMenu, showMenuBelow, type MenuEntry } from './menu';
import type { Pane } from './pane';
import { isTerminal, type WorkspacePane } from './panes';
import {
  createFolder,
  createRequest,
  deleteFolder,
  deleteRequest,
  duplicateRequest,
  environmentEntries,
  importPostman,
  linkFolder,
  moveFolder,
  moveRequest,
  openRequest,
  pasteCurl,
  renameFolder,
  renameRequest,
} from './requestActions';
import { requestFolder } from './requestFile';
import { copyRequestAsCurl, RequestPane } from './requestPane';
import { editVariables } from './variablesDialog';
import { showPalette, type PaletteItem } from './palette';
import { normalizeSnapshot, notesOnly, snapshotNotes, snapshotPanes } from './snapshot';
import { gitSync } from './gitSync';
import { editGroup, editSession, pickDirectory, shellEntries } from './sessionEditor';
import { openSettings, openShortcuts, whatsNewDialog } from './settingsDialog';
import { Sidebar, type OpenTerminal } from './sidebar';
import { store } from './store';
import { applyUiTheme, getTheme } from './themes';
import type { Connection, Group, LaunchSpec, SavedSession, SplitPlacement } from './types';
import { updater } from './updater';
import { Workspace, type DropSide, type Tab } from './workspace';

/** Browser shortcuts that must never reach WebView2 (reload, print, ...). */
const BLOCKED_KEYS = new Set(['F3', 'F5', 'F7', 'F12', 'BrowserBack', 'BrowserForward', 'BrowserRefresh']);
const BLOCKED_CTRL = new Set(['KeyR', 'KeyP', 'KeyU', 'KeyJ', 'KeyH', 'KeyG', 'KeyS', 'KeyO', 'KeyN', 'KeyF', 'KeyL', 'KeyD']);

class App {
  private readonly workspace: Workspace;
  private readonly sidebar: Sidebar;
  private readonly appEl = document.getElementById('app')!;
  private readonly tabsEl = h('div', { class: 'tabs', role: 'tablist' });
  private readonly areaEl = h('div', { class: 'area' });
  private readonly welcomeEl = h('div', { class: 'welcome' });
  private readonly statusLeft = h('div', { class: 'status-left' });
  private readonly statusRight = h('div', { class: 'status-right' });
  private readonly updateBtn = h('button', { class: 'update-btn', hidden: true });
  private readonly claudeBtn = h('button', { class: 'update-btn ready', hidden: true });
  /** Shown while Claude conversation sync is paused (a key or the folder needs attention). */
  private readonly syncBtn = h('button', { class: 'status-shell status-sync', hidden: true });
  private syncStatus: SyncStatus | null = null;
  /** What the backend was last told, so it is told only about changes. */
  private syncSent = '';
  private syncTracked = '';
  /** A newer Claude Code than some Claude terminals run (checked now and then). */
  private claudeUpdate: { version: string; behind: number } | null = null;
  private claudeCheckedAt = 0;
  private claudeChecking = false;
  private appliedSettings = '';
  /** Last workspace.json written; nothing is saved until the previous one has been reopened. */
  private savedWorkspace = '';
  private workspaceTimer: number | undefined;
  private workspaceSaving: Promise<void> = Promise.resolve();
  private canSaveWorkspace = false;

  constructor() {
    this.workspace = new Workspace(this.tabsEl, this.areaEl, {
      onChange: () => this.onWorkspaceChange(),
      onActiveInfo: (p) => this.updateStatus(p),
      onShortcut: (m) => this.runAction(m),
      onPaneContextMenu: (p, e) => this.paneMenu(p, e),
      onTabContextMenu: (t, e) => this.tabMenu(t, e),
      onNewInStack: (p) => {
        this.workspace.setActivePane(p.id, false);
        this.newTerminal('stack');
      },
      onTerminalsInfo: () => {
        this.sidebar?.refreshTerminals();
        this.scheduleWorkspaceSave();
        this.trackSync();
      },
    });

    this.sidebar = new Sidebar({
      open: (s, placement, shellId, plain) => this.openSession(s, placement, shellId, plain),
      openGroup: (g) => this.openGroup(g),
      edit: (s) => void this.editExisting(s),
      // "New session in group" is meant to be kept, so Remember starts ticked there.
      create: (groupId, remember) => void this.createSession({ groupId }, { remember: remember ?? !!groupId }),
      duplicate: (s) =>
        store.update((c) => {
          const i = c.sessions.findIndex((x) => x.id === s.id);
          c.sessions.splice(i + 1, 0, { ...s, id: uid('s-'), name: `${s.name} (copy)`, env: { ...s.env } });
        }),
      remove: (s) => void this.removeSession(s),
      createGroup: (parentId) => void this.createGroup(parentId),
      importSessions: (groupId) => importSessions(groupId),
      newNote: () => this.workspace.openNote(),
      editGroup: (g) => void this.editGroup(g),
      removeGroup: (g) => void this.removeGroup(g),
      openFolder: (s) => void api.openDir(s.cwd).catch((e) => toast(String(e), 'error')),
      showFiles: (s) => void this.workspace.openFiles(s.cwd),
      newWorktree: (s) => void this.openInNewWorktree(s, 'tab'),
      worktreesMenu: (s, x, y) => void this.worktreesMenu(s, x, y),
      claudeMenu: (s, x, y) => void this.claudeMenu(s, x, y),
      copyCommand: (s) => s.connection && void this.copyConnectionCommand(s.connection),
      terminals: () => this.openTerminals(),
      focusTerminal: (id) => this.workspace.setActivePane(id, true),
      closeTerminal: (id) => void this.workspace.requestClosePane(id),
      terminalMenu: (id, e) => {
        const pane = this.workspace.panes.get(id);
        if (isTerminal(pane)) this.terminalMenu(pane, e);
      },
      settings: () => openSettings(),
      shortcuts: () => openShortcuts(),
      openRequest: (g, path, how) => openRequest(this.workspace, g, path, how),
      requestMenu: (g, path, e) => this.requestMenu(g, path, e),
      folderMenu: (g, folder, e) => this.folderMenu(g, folder, e),
      groupRequestEntries: (g) => this.groupRequestEntries(g),
      envMenu: (g, anchor) => showMenuBelow(anchor, environmentEntries(g)),
      openRequests: () => this.openRequests(),
      moveRequest: (g, path, folder) => void moveRequest(this.workspace, g, path, folder),
      moveFolder: (g, folder, target) => void moveFolder(this.workspace, g, folder, target),
    });
    // A request opens only while its file is there (a restored one may have been deleted since).
    this.workspace.requestFactory = (ref, host) => (collections.request(ref.groupId, ref.path) ? new RequestPane(ref, host) : null);
    collections.on(() => {
      this.sidebar.render();
      this.updateStatus(this.workspace.activePane());
    });
    gitSync.openTerminal = (folder) => this.workspace.open(this.defaultSpec('', folder), 'tab');
    gitSync.start();
    gitSync.on((groupId) => {
      this.sidebar.render();
      // Sync stays on the branch it started on: remember it the first time it is known.
      const g = store.config.groups.find((x) => x.id === groupId);
      const branch = gitSync.get(groupId)?.status?.branch;
      if (g && g.sync !== 'off' && !g.syncBranch && branch)
        store.update((c) => {
          const x = c.groups.find((y) => y.id === groupId);
          if (x) x.syncBranch = branch;
        });
    });

    this.buildLayout();
    this.areaEl.append(this.welcomeEl);
    store.on(() => this.onConfigChange());
    this.onConfigChange();
    this.onWorkspaceChange();
    this.installGlobalHandlers();
  }

  // ---- layout ---------------------------------------------------------

  private buildLayout(): void {
    const resizer = h('div', { class: 'sidebar-resizer', title: 'Drag to resize' });
    resizer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      resizer.setPointerCapture(e.pointerId);
      document.body.classList.add('resizing-col');
      let width = store.settings.sidebarWidth;
      const move = (ev: PointerEvent) => {
        width = clamp(ev.clientX, 160, Math.min(700, innerWidth - 300));
        this.appEl.style.setProperty('--sidebar-width', `${width}px`);
      };
      const up = () => {
        resizer.removeEventListener('pointermove', move);
        resizer.removeEventListener('pointerup', up);
        document.body.classList.remove('resizing-col');
        store.update((c) => (c.settings.sidebarWidth = width));
      };
      resizer.addEventListener('pointermove', move);
      resizer.addEventListener('pointerup', up);
    });

    const newTabBtn = h('button', {
      class: 'icon-btn new-tab',
      title: `New terminal in the current directory (${shortcutFor('newTab')})`,
      html: icons.plus,
      onclick: () => this.newTerminal('tab'),
    });
    const newTabMenu = h('button', { class: 'icon-btn new-tab-menu', title: 'More…', html: icons.chevronDown });
    newTabMenu.addEventListener('click', () => showMenuBelow(newTabMenu, this.newTabMenuEntries()));

    const tabbar = h(
      'header',
      { class: 'tabbar' },
      h('button', {
        class: 'icon-btn toggle-sidebar',
        title: `Toggle sidebar (${shortcutFor('toggleSidebar')})`,
        html: icons.sidebar,
        onclick: () => this.toggleSidebar(),
      }),
      this.tabsEl,
      newTabBtn,
      newTabMenu,
      h('span', { class: 'tabbar-fill' }),
      this.updateBtn,
      this.claudeBtn,
    );
    updater.on(() => this.renderUpdateButton());
    // Claude Code updates itself in the background; terminals keep the version they started with.
    window.setTimeout(() => void this.checkClaude(), 20_000);
    window.setInterval(() => void this.checkClaude(), 5 * 60_000);
    window.addEventListener('focus', () => {
      if (Date.now() - this.claudeCheckedAt > 60_000) void this.checkClaude();
    });
    this.syncBtn.addEventListener('click', (e) => this.syncMenu(e));
    window.setInterval(() => void this.refreshSync(), 20_000);
    window.addEventListener('shellman:restart-to-update', () => void this.restartToUpdate());
    this.tabsEl.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        this.tabsEl.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });
    tabbar.addEventListener('dblclick', (e) => {
      if (e.target === tabbar || (e.target as HTMLElement).classList.contains('tabbar-fill')) this.newTerminal('tab');
    });

    const main = h('main', { class: 'main' }, tabbar, this.areaEl, h('footer', { class: 'statusbar' }, this.statusLeft, this.syncBtn, this.statusRight));
    this.appEl.replaceChildren(this.sidebar.el, resizer, main);
  }

  private onConfigChange(): void {
    const s = store.settings;
    this.appEl.classList.toggle('no-sidebar', !s.sidebarVisible);
    this.appEl.style.setProperty('--sidebar-width', `${s.sidebarWidth}px`);
    const key = JSON.stringify({ ...s, sidebarVisible: 0, sidebarWidth: 0, otherTerminalsCollapsed: 0 });
    if (key !== this.appliedSettings) {
      this.appliedSettings = key;
      applyUiTheme(getTheme(s.theme));
      this.workspace.applySettings();
    }
    collections.sync(store.config.groups);
    this.configureSync();
    this.workspace.refreshTabs();
    this.sidebar.render();
    this.renderWelcome();
  }

  private onWorkspaceChange(): void {
    this.scheduleWorkspaceSave();
    this.trackSync();
    const empty = this.workspace.tabs.length === 0;
    this.welcomeEl.hidden = !empty;
    this.sidebar.render();
    const tab = this.workspace.activeTab;
    const title = tab ? `${this.workspace.tabLabel(tab)} — Shellman` : 'Shellman';
    if (document.title !== title) {
      document.title = title;
      void getCurrentWindow().setTitle(title).catch(() => undefined);
    }
    if (empty) this.updateStatus(null);
  }

  private updateStatus(pane: WorkspacePane | null): void {
    if (pane instanceof RequestPane) return this.updateRequestStatus(pane);
    if (pane instanceof FilesPane) return this.updateFilesStatus(pane);
    if (pane instanceof NotePane) return this.updateNoteStatus(pane);
    if (!isTerminal(pane)) {
      this.statusLeft.replaceChildren(h('span', { class: 'muted' }, `${store.config.sessions.length} saved sessions`));
      this.statusRight.replaceChildren(h('span', { class: 'muted' }, `${shortcutFor('palette')} quick open`));
      return;
    }
    const conn = pane.connection;
    const state =
      pane.state === 'exited'
        ? `${conn ? 'disconnected' : 'exited'} (${pane.exitCode ?? '?'})`
        : pane.state === 'error'
          ? 'failed'
          : pane.state === 'starting'
            ? conn ? 'connecting…' : 'starting…'
            : pane.state === 'idle'
              ? 'not connected'
              : pane.state === 'login'
                ? 'waiting for a user name'
                : '';
    if (conn) {
      setChildren(
        this.statusLeft,
        h(
          'button',
          {
            class: 'status-shell',
            title: 'Reconnect or copy the command',
            onclick: (e: MouseEvent) =>
              showMenu(e.clientX, e.clientY - 4, [
                { label: 'Reconnect', icon: 'globe', action: () => this.reconnect(pane) },
                { label: `Copy ${connectionKindName(conn.kind)} command`, icon: 'copy', action: () => void this.copyConnectionCommand(conn) },
              ]),
          },
          connectionKindName(conn.kind),
        ),
        h('span', { class: 'muted mono' }, connectionTarget(conn)),
      );
    } else {
      const cwd = h('button', { class: 'status-link', title: 'Open in Explorer', onclick: () => void api.openDir(pane.cwd).catch((e) => toast(String(e), 'error')) }, pane.cwd);
      setChildren(
        this.statusLeft,
        h(
          'button',
          {
            class: 'status-shell',
            title: 'Change shell or open another one here',
            onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY - 4, [...this.changeShellEntries(pane), 'separator', ...this.newHereEntries(pane)]),
          },
          pane.shell?.name ?? '',
        ),
        cwd,
        pane.spec.command ? h('span', { class: 'muted mono' }, `> ${pane.spec.command}`) : null,
      );
    }
    setChildren(
      this.statusRight,
      state ? h('span', { class: 'status-state' }, state) : null,
      h('span', { class: 'muted' }, `${pane.term.cols}×${pane.term.rows}`),
    );
    if (this.workspace.activeTab) {
      const title = `${this.workspace.tabLabel(this.workspace.activeTab)} — Shellman`;
      if (document.title !== title) {
        document.title = title;
        void getCurrentWindow().setTitle(title).catch(() => undefined);
      }
    }
  }

  /** A note's file, or that Shellman keeps it. */
  private updateNoteStatus(pane: NotePane): void {
    setChildren(
      this.statusLeft,
      h('span', { class: 'status-shell static' }, 'Note'),
      pane.path
        ? h('button', { class: 'status-link', title: 'Open the folder in Explorer', onclick: () => void api.openDir(dirName(pane.path)).catch((e) => toast(String(e), 'error')) }, pane.path)
        : h('span', { class: 'muted' }, 'Not saved to a file: Shellman keeps it until you close it'),
    );
    setChildren(this.statusRight, pane.dirty && pane.path ? h('span', { class: 'muted' }, 'unsaved changes') : null, pane.eolLabel ? h('span', { class: 'muted' }, pane.eolLabel) : null);
    if (this.workspace.activeTab) {
      const title = `${this.workspace.tabLabel(this.workspace.activeTab)} — Shellman`;
      if (document.title !== title) {
        document.title = title;
        void getCurrentWindow().setTitle(title).catch(() => undefined);
      }
    }
  }

  /** A Files pane's folder, branch and changes. */
  private updateFilesStatus(pane: FilesPane): void {
    const n = pane.changeCount;
    setChildren(
      this.statusLeft,
      h('span', { class: 'status-shell static' }, 'Files'),
      h('button', { class: 'status-link', title: 'Open in Explorer', onclick: () => void api.openDir(pane.root).catch((e) => toast(String(e), 'error')) }, pane.root),
      pane.branch ? h('span', { class: 'muted mono' }, pane.branch) : null,
    );
    setChildren(this.statusRight, n === null ? null : h('span', { class: 'muted' }, n === 1 ? '1 change' : `${n} changes`), h('span', { class: 'muted' }, 'read-only'));
    if (this.workspace.activeTab) {
      const title = `${this.workspace.tabLabel(this.workspace.activeTab)} — Shellman`;
      if (document.title !== title) {
        document.title = title;
        void getCurrentWindow().setTitle(title).catch(() => undefined);
      }
    }
  }

  /**
   * The folder a Files pane shows for `pane`: a terminal's session folder (or its own folder outside
   * every session), or a request group's linked folder.
   */
  private filesRoot(pane: WorkspacePane | null): string | null {
    // A worktree terminal: the worktree's folder, not the session's own.
    if (isTerminal(pane) && pane.spec.worktree && isInside(pane.cwd, pane.spec.worktree.path)) return pane.spec.cwd;
    if (isTerminal(pane)) return pane.connection ? null : (this.workspace.ownerOf(pane)?.cwd ?? pane.cwd);
    if (pane instanceof RequestPane) return (pane.group && collections.get(pane.group.id)?.folder) || null;
    if (pane instanceof FilesPane) return pane.root;
    return null;
  }

  private showFiles(pane = this.workspace.activePane()): boolean {
    const root = this.filesRoot(pane);
    if (!root) {
      toast('Open a terminal in a folder first: the Files pane shows its files.');
      return false;
    }
    void this.openFilesOf(pane, root);
    return true;
  }

  /**
   * Opens the files `pane` works on, from `root` (see filesRoot). A terminal listed under its session
   * can work in another worktree of the repository: its shell went there with `cd`, or the Claude Code
   * running in it did (`claude -w`, or mid-conversation). Then it is that worktree's files.
   */
  private async openFilesOf(pane: WorkspacePane | null, root: string): Promise<void> {
    const wt = isTerminal(pane) ? pane.spec.worktree : undefined;
    // In a worktree made here, what changed is everything since it started (committed or not).
    const own = (w: NonNullable<typeof wt>) => ({ base: w.base, baseLabel: w.base.startsWith('merge-base:') ? w.base.slice(11) : `${w.base.slice(0, 7)} (where ${w.branch} started)` });
    if (isTerminal(pane) && !pane.connection) {
      const where = (await pane.claudeFolder()) ?? pane.cwd;
      // Elsewhere, or deeper in: Claude Code keeps its worktrees inside the repository (`.claude\worktrees`).
      if (where && pathKey(where) !== pathKey(root)) {
        const info = await api.worktreeInfo(root).catch(() => null);
        const now = info && worktreeOf(where, info.worktrees);
        if (info && now && pathKey(now.path) !== pathKey(worktreeOf(root, info.worktrees)?.path ?? '')) {
          const madeHere = wt?.base && pathKey(wt.path) === pathKey(now.path);
          this.workspace.openFiles(folderInWorktree(now.path, info.prefix), madeHere ? own(wt) : worktreeBase(now, info));
          return;
        }
        // Somewhere else altogether: the repository it is in there (or that folder), not the session's.
        if (!isInside(where, root) && !now) {
          const there = await api.worktreeInfo(where).catch(() => null);
          const w = there && worktreeOf(there.top, there.worktrees);
          this.workspace.openFiles(there?.top ?? where, there && w ? worktreeBase(w, there) : {});
          return;
        }
      }
    }
    this.workspace.openFiles(root, wt?.base ? own(wt) : {});
  }

  /** A request pane's group, environment (a menu to change it) and file. */
  private updateRequestStatus(pane: RequestPane): void {
    const group = pane.group;
    const c = group && collections.get(group.id);
    const env = group ? collections.env(group) : '';
    const protectedEnv = group ? collections.environment(group)?.protected : false;
    setChildren(
      this.statusLeft,
      group
        ? h(
            'button',
            {
              class: `status-shell${protectedEnv ? ' protected' : ''}`,
              title: 'Environment of the group',
              onclick: (e: MouseEvent) => showMenu(e.clientX, e.clientY - 4, environmentEntries(group)),
            },
            h('span', { class: 'status-dot', style: `background:${groupColor(store.config.groups, group.id) || 'var(--muted)'}` }),
            `${group.name} · ${env || 'no environment'}`,
          )
        : null,
      c
        ? h(
            'button',
            { class: 'status-link', title: 'Open the folder in Explorer', onclick: () => void api.openDir(`${c.folder}\\${requestFolder(pane.ref.path).replace(/\//g, '\\')}`.replace(/\\$/, '')).catch((e) => toast(String(e), 'error')) },
            `${c.folder}\\${pane.ref.path.replace(/\//g, '\\')}`,
          )
        : null,
    );
    setChildren(this.statusRight, pane.status ? h('span', { class: 'muted' }, pane.status) : null, h('span', { class: 'muted' }, 'curl'));
    if (this.workspace.activeTab) {
      const title = `${this.workspace.tabLabel(this.workspace.activeTab)} — Shellman`;
      if (document.title !== title) {
        document.title = title;
        void getCurrentWindow().setTitle(title).catch(() => undefined);
      }
    }
  }

  /** Open request panes for the sidebar: `groupId/path` keys. */
  private openRequests(): { open: string[]; dirty: string[]; active: string | null } {
    const open: string[] = [];
    const dirty: string[] = [];
    for (const p of this.workspace.panes.values()) {
      if (!(p instanceof RequestPane)) continue;
      const key = `${p.ref.groupId}/${p.ref.path}`;
      open.push(key);
      if (p.dirty) dirty.push(key);
    }
    const a = this.workspace.activePane();
    return { open, dirty, active: a instanceof RequestPane ? `${a.ref.groupId}/${a.ref.path}` : null };
  }

  private renderWelcome(): void {
    const sessions = store.config.sessions;
    const style = (color: string) => (color ? `--session-color:${color}` : undefined);
    const card = (s: SavedSession) =>
      h(
        'button',
        {
          class: 'welcome-card',
          style: style(sessionColor(store.config.groups, s)),
          title: s.connection ? connectionLabel(s.connection) : s.cwd,
          onclick: () => this.openSession(s, 'tab'),
        },
        h('span', { class: 'welcome-card-icon', html: s.connection ? icons.globe : icons.terminal }),
        h('span', { class: 'welcome-card-name' }, s.name),
        h('span', { class: 'welcome-card-sub' }, s.connection ? connectionLabel(s.connection) : s.command || baseName(s.cwd)),
      );
    setChildren(
      this.welcomeEl,
      h(
        'div',
        { class: 'welcome-inner' },
        h('h1', null, 'Shellman'),
        h('p', { class: 'muted' }, 'Pick a saved session, or start a terminal.'),
        h(
          'div',
          { class: 'welcome-actions' },
          h('button', { class: 'btn primary', onclick: () => this.newTerminal('tab') }, h('span', { html: icons.terminal }), 'New terminal'),
          h('button', { class: 'btn', onclick: () => void this.openDirectory() }, h('span', { html: icons.folder }), 'Open directory…'),
          h('button', { class: 'btn', onclick: () => void this.createSession({}) }, h('span', { html: icons.plus }), 'New session…'),
          h('button', { class: 'btn', onclick: () => this.newConnection() }, h('span', { html: icons.globe }), 'New connection…'),
          h('button', { class: 'btn', onclick: () => this.workspace.openNote() }, h('span', { html: icons.note }), 'New note'),
        ),
        sessions.length ? h('div', { class: 'welcome-grid' }, ...sessions.slice(0, 24).map(card)) : null,
        h(
          'div',
          { class: 'welcome-tips' },
          ...(
            [
              ['palette', 'quick open a saved session, or type user@host'],
              ['newConnection', 'new SSH or Telnet connection'],
              ['newNote', 'new note'],
              ['newTab', 'new tab in the current directory'],
              ['splitRight', 'split right'],
              ['splitDown', 'split down'],
            ] as const
          ).map(([a, label]) => h('div', null, h('kbd', null, shortcutFor(a)), ` ${label}`)),
        ),
      ),
    );
  }

  /**
   * After an update, shows once what changed since the version that ran before (not on a fresh install).
   * `releases` is the changelog baked into this build; the e2e tests pass their own, since local builds
   * have none.
   */
  showWhatsNewAfterUpdate(releases: Release[] = bundledChangelog().releases): void {
    const current = store.sys.version;
    const last = store.settings.lastVersion;
    if (!current || last === current) return;
    store.update((c) => (c.settings.lastVersion = current));
    if (store.freshInstall || !store.settings.showWhatsNew) return;
    const shown = releasesSince(releases, last, current);
    if (shown.length) whatsNewDialog(shown);
  }

  // ---- reopening terminals after a restart ----------------------------

  /** Reopens the tabs and splits that were open when Shellman last closed. */
  async restoreWorkspace(): Promise<void> {
    const mode = store.settings.restoreTerminals;
    let raw: unknown = null;
    try {
      const loaded = await api.loadWorkspace();
      raw = loaded.value;
      if (loaded.notice) toast(loaded.notice, 'error', 12000);
    } catch (e) {
      // The file is there but can't be read: leave it alone instead of overwriting it (saving stays off).
      toast(`Could not reopen the previous tabs: ${e}`, 'error', 10000);
      return;
    }
    try {
      const all = normalizeSnapshot(raw);
      // Notes always reopen: their text may be kept nowhere else.
      const snap = all && mode === 'off' ? notesOnly(all) : all;
      // Text kept for notes that are no longer open goes.
      const open = all ? all.tabs.flatMap((t) => snapshotNotes(t.root)).map((n) => n.id) : [];
      void api.noteBackupPrune(open).catch((e) => console.warn('Could not tidy the notes folder:', e));
      if (!snap) return;
      // Request panes reopen from their files.
      await collections.ready();
      // A folder that no longer exists falls back to its session's folder, then to the default one.
      const specs = snap.tabs.flatMap((t) => snapshotPanes(t.root));
      await Promise.all(
        specs.map(async (spec) => {
          if (mode === 'shells') spec.command = '';
          if (await api.dirExists(spec.cwd)) return;
          const session = store.session(spec.sessionId);
          spec.cwd = session && (await api.dirExists(session.cwd)) ? session.cwd : store.defaultCwd();
        }),
      );
      const tabs = snap.tabs.map((t) => this.workspace.restoreTab(t));
      const active = tabs[snap.activeTab] ?? tabs.filter(Boolean).pop();
      if (active) this.workspace.activateTab(active.id, true);
    } catch (e) {
      console.warn('Could not reopen the previous terminals:', e);
    } finally {
      this.canSaveWorkspace = true;
      this.scheduleWorkspaceSave();
    }
  }

  /**
   * Saves at most once a second. A throttle, not a debounce: Claude's animated title changes a
   * tab several times a second, which would keep postponing a debounced save for a whole task.
   */
  private scheduleWorkspaceSave(): void {
    if (!this.canSaveWorkspace || this.workspaceTimer !== undefined) return;
    this.workspaceTimer = window.setTimeout(() => {
      this.workspaceTimer = undefined;
      void this.saveWorkspace();
    }, 1000);
  }

  /**
   * Writes the open tabs now (when they changed). Saves run one after another, so an older one can
   * never finish last. `final` stops later saves while the app shuts down.
   */
  saveWorkspace(final = false): Promise<void> {
    clearTimeout(this.workspaceTimer);
    this.workspaceTimer = undefined;
    if (!this.canSaveWorkspace) return this.workspaceSaving;
    if (final) this.canSaveWorkspace = false;
    const snap = this.workspace.snapshot();
    const json = JSON.stringify(snap);
    if (json === this.savedWorkspace) return this.workspaceSaving;
    this.savedWorkspace = json;
    this.workspaceSaving = this.workspaceSaving.then(() =>
      api.saveWorkspace(snap).catch((e) => console.warn('Could not save the open terminals:', e)),
    );
    return this.workspaceSaving;
  }

  // ---- updates ---------------------------------------------------------

  private renderUpdateButton(): void {
    const st = updater.state;
    const b = this.updateBtn;
    b.hidden = !(st.kind === 'available' || st.kind === 'downloading' || st.kind === 'ready');
    b.disabled = st.kind === 'downloading';
    b.classList.toggle('ready', st.kind === 'ready');
    if (st.kind === 'available') {
      b.textContent = `Update Shellman to ${st.version}`;
      b.title = 'Download the new version in the background';
      b.onclick = () => void updater.download();
    } else if (st.kind === 'downloading') {
      b.textContent = `Downloading Shellman ${st.version}${st.percent === null ? '…' : ` ${st.percent}%`}`;
      b.title = '';
      b.onclick = null;
    } else if (st.kind === 'ready') {
      b.textContent = 'Restart to update Shellman';
      b.title = `Shellman ${st.version} is downloaded. Restart now, or it is installed when you close Shellman.`;
      if (this.claudeUpdate) b.title += `\nClaude terminals also come back on Claude Code ${this.claudeUpdate.version}.`;
      b.onclick = () => void this.restartToUpdate();
    }
    const c = this.claudeUpdate;
    const cb = this.claudeBtn;
    // Restarting Shellman starts every terminal again, so then that one restart is enough.
    cb.hidden = !c || st.kind === 'ready';
    if (c) {
      cb.textContent = `Claude Code ${c.version} · Restart Claude terminals`;
      cb.title = `${c.behind} Claude terminal${c.behind > 1 ? 's run' : ' runs'} an older version. Each one continues its conversation.`;
      cb.onclick = () => void this.restartClaudeTerminals();
    }
  }

  // ---- Claude Code updates -------------------------------------------

  /** Terminals running the Claude Code they were started with. */
  private claudePanes(): Pane[] {
    return [...this.workspace.panes.values()].filter((p) => isTerminal(p) && p.isClaude) as Pane[];
  }

  /** Looks for Claude terminals that run an older Claude Code than the one installed now. */
  private async checkClaude(): Promise<void> {
    if (this.claudeChecking) return;
    this.claudeCheckedAt = Date.now();
    // WSL has its own Claude Code; only Windows terminals are compared with the Windows one.
    const panes = this.claudePanes().filter((p) => !p.runsInWsl);
    let update: { version: string; behind: number } | null = null;
    if (panes.length) {
      this.claudeChecking = true;
      try {
        const installed = await api.claudeInstalledVersion().catch(() => null);
        if (installed) {
          const infos = await Promise.all(panes.map((p) => p.claudeInfo()));
          const behind = infos.filter((i) => !!i?.version && compareVersions(installed, i.version) > 0).length;
          if (behind) update = { version: installed, behind };
        }
      } finally {
        this.claudeChecking = false;
      }
    }
    this.claudeUpdate = update;
    this.renderUpdateButton();
  }

  /** Restarts every Claude terminal; each one continues its conversation (on the newest Claude Code). */
  private async restartClaudeTerminals(): Promise<void> {
    const panes = this.claudePanes();
    if (!panes.length) {
      toast('No Claude terminals are open');
      return;
    }
    const infos = await Promise.all(panes.map((p) => p.claudeInfo()));
    // Claude writes "idle" while it waits for you; anything else is a reply (or a question) on its way.
    const working = panes.filter((_, i) => !!infos[i]?.status && infos[i]?.status !== 'idle');
    let restart = panes;
    if (working.length) {
      const idle = panes.length - working.length;
      const names = [...new Set(working.map((p) => p.name))].slice(0, 5).join(', ');
      const many = working.length > 1;
      const answer = await choiceDialog(
        'Restart Claude terminals?',
        `${working.length} Claude terminal${many ? 's are' : ' is'} still working (${names}). Restarting ${many ? 'them' : 'it'} stops the current reply. The conversation itself is kept.`,
        [
          { label: 'Cancel', value: 'cancel' as const },
          ...(idle ? [{ label: `Restart ${idle} idle only`, value: 'idle' as const }] : []),
          { label: panes.length > 1 ? `Restart all ${panes.length}` : 'Restart', value: 'all' as const, kind: 'danger' as const },
        ],
      );
      if (answer !== 'idle' && answer !== 'all') return;
      if (answer === 'idle') restart = panes.filter((p) => !working.includes(p));
    }
    for (const p of restart) p.restart();
    toast(`Restarted ${restart.length} Claude terminal${restart.length > 1 ? 's' : ''}`);
    if (restart.length === panes.length) {
      this.claudeUpdate = null;
      this.renderUpdateButton();
    }
    // Claude writes down its version once it has started.
    window.setTimeout(() => void this.checkClaude(), 15_000);
  }

  /** Installs the downloaded update and starts the new version. */
  private async restartToUpdate(): Promise<void> {
    if (!updater.ready) return;
    if (!(await this.workspace.confirmUnsaved(this.workspace.unsavedPanes()))) return;
    const busy = await this.workspace.busyPanes();
    if (busy.length) {
      const names = [...new Set(busy.map((p) => p.name))].slice(0, 5).join(', ');
      const ok = await confirmDialog(
        'Restart to update?',
        `${busy.length} pane${busy.length > 1 ? 's are' : ' is'} still busy: a running program or a request on its way (${names}). Restarting will end ${busy.length > 1 ? 'them' : 'it'}.`,
        'Restart',
        true,
      );
      if (!ok) return;
    }
    await this.workspace.followClaude();
    await this.workspace.flush();
    await this.saveWorkspace(true);
    await store.flush();
    const live = [...this.workspace.panes.values()].filter((p) => isTerminal(p) && p.isRunning) as Pane[];
    // The terminals are ended before the installer runs; keep their panes open meanwhile.
    this.workspace.keepPanesOnExit = true;
    if (await updater.install(true)) return;
    // The installer didn't start: Shellman keeps running, so bring the terminals back.
    this.workspace.keepPanesOnExit = false;
    this.canSaveWorkspace = true;
    for (const p of live) p.restart();
  }

  // ---- opening terminals ---------------------------------------------

  private defaultSpec(shellId = '', cwd = store.defaultCwd()): LaunchSpec {
    return { name: baseName(cwd), cwd, command: '', shellId, env: {}, color: '', sessionId: null };
  }

  private sessionSpec(s: SavedSession): LaunchSpec {
    if (s.connection) return this.connectionSpec(s.connection, s);
    return { name: s.name, cwd: s.cwd, command: s.command, shellId: s.shellId, env: { ...s.env }, color: sessionColor(store.config.groups, s), sessionId: s.id };
  }

  /** A connection, from a saved session or typed (ad hoc). The client runs in the home directory. */
  private connectionSpec(c: Connection, s?: SavedSession): LaunchSpec {
    return {
      name: s?.name ?? connectionTarget(c),
      cwd: store.sys.homeDir,
      command: '',
      shellId: '',
      env: { ...s?.env },
      color: s ? sessionColor(store.config.groups, s) : '',
      sessionId: s?.id ?? null,
      connection: { ...c },
    };
  }

  private openConnection(c: Connection, placement: SplitPlacement): void {
    const pane = this.workspace.activePane();
    this.workspace.open(this.connectionSpec(c), pane ? placement : 'tab', pane?.id);
  }

  private newConnection(): void {
    void this.createSession({ connection: newSshConnection() });
  }

  private reconnect(pane: Pane): void {
    pane.restart();
    this.workspace.setActivePane(pane.id, true);
  }

  private async copyConnectionCommand(c: Connection): Promise<void> {
    const keyFile = c.kind === 'ssh' && c.identityKey ? await api.sshPublicKeyFile(c.identityKey).catch(() => '') : '';
    await api.clipboardWrite(connectionCommand(c, keyFile)).then(
      () => toast('Command copied'),
      (e) => toast(String(e), 'error'),
    );
  }

  /** New plain shell next to the active pane (same directory and shell as a terminal there). */
  newTerminal(placement: SplitPlacement, shellId?: string): void {
    const pane = this.workspace.activePane();
    const terminal = this.workspace.activeTerminal();
    // Next to a request: a terminal in its folder (e.g. for git or the server's logs).
    const folder = pane instanceof RequestPane ? pane.group && collections.get(pane.group.id)?.folder : undefined;
    const spec = terminal ? this.workspace.specFrom(terminal, false) : this.defaultSpec('', folder || undefined);
    if (shellId !== undefined) spec.shellId = shellId;
    this.workspace.open(spec, pane ? placement : 'tab', pane?.id);
  }

  /** `plain`: the session's folder, shell and environment, without its startup command. */
  openSession(s: SavedSession, placement: SplitPlacement, shellId?: string, plain = false): void {
    if (s.newWorktree && !plain && !s.connection && store.settings.worktrees) return void this.openInNewWorktree(s, placement, shellId);
    const pane = this.workspace.activePane();
    const spec = this.sessionSpec(s);
    if (shellId !== undefined && !s.connection) spec.shellId = shellId;
    if (plain) spec.command = '';
    this.workspace.open(spec, pane ? placement : 'tab', pane?.id);
  }

  // ---- Claude conversations ---------------------------------------------

  /** The newest Claude conversations in a session's folder; picking one resumes it in a new tab. */
  private async claudeMenu(s: SavedSession, x: number, y: number): Promise<void> {
    const shell = store.resolveShell(s.shellId);
    if (!shell) return toast('No shell found. Add one in Settings.', 'error');
    // The first look in WSL may have to start it.
    const slow = setTimeout(() => toast(shell.kind === 'wsl' ? 'Asking WSL for its Claude conversations…' : 'Reading Claude conversations…'), 800);
    const list = await api
      .claudeRecent(shell, s.cwd, s.env, 15)
      .catch((e) => (toast(String(e), 'error'), undefined))
      .finally(() => clearTimeout(slow));
    if (!list) return;
    const open = (id: string) => [...this.workspace.panes.values()].find((p) => isTerminal(p) && p.spec.claudeId === id);
    const entries: MenuEntry[] = list.length
      ? list.map((c): MenuEntry => {
          const pane = open(c.id);
          // A worktree by its name, another subfolder by its path.
          const where = c.subfolder.replace(/^\.claude\\worktrees\\/, '');
          return {
            label: where ? `${c.title} (${where})` : c.title,
            icon: pane ? 'terminal' : 'play',
            shortcut: pane ? 'open' : timeAgo(c.modified),
            action: () => (pane ? this.workspace.setActivePane(pane.id, true) : this.resumeClaude(s, c)),
          };
        })
      : [{ label: 'No Claude conversations here yet', disabled: true }];
    showMenu(x, y, entries);
  }

  private resumeClaude(s: SavedSession, c: RecentConversation): void {
    const pane = this.workspace.activePane();
    const spec = this.sessionSpec(s);
    if (c.subfolder) spec.cwd = `${s.cwd.replace(/[\\/]+$/, '')}\\${c.subfolder}`;
    spec.claudeId = c.id;
    spec.claudeStarted = true;
    this.workspace.open(spec, 'tab', pane?.id);
  }

  // ---- Claude conversation sync -------------------------------------------

  private configureSync(): void {
    const settings = syncSettings(store.settings);
    const key = JSON.stringify(settings);
    if (key === this.syncSent) return;
    this.syncSent = key;
    void api.claudeSyncConfigure(settings).then(() => window.setTimeout(() => void this.refreshSync(), 2000));
  }

  /** Tells the backend which conversations the open Claude terminals have, to mirror them. */
  private trackSync(): void {
    const specs = [...this.workspace.panes.values()].filter(isTerminal).filter((p) => !p.connection).map((p) => p.spec);
    const ids = trackedIds(specs);
    const key = ids.join();
    if (key === this.syncTracked) return;
    this.syncTracked = key;
    void api.claudeSyncTrack(ids);
  }

  private async refreshSync(): Promise<void> {
    const st = syncOn(store.settings) ? await api.claudeSyncStatus().catch(() => null) : null;
    this.syncStatus = st;
    this.syncBtn.hidden = st?.state !== 'attention';
    if (st?.state === 'attention') {
      this.syncBtn.textContent = 'Conversation sync paused';
      this.syncBtn.title = st.message;
    }
  }

  private syncMenu(e: MouseEvent): void {
    const st = this.syncStatus;
    if (!st) return;
    toast(st.message, 'error', 10000);
    const retry: MenuEntry = {
      label: 'Try again',
      icon: 'refresh',
      action: () => void api.claudeSyncRetry().then(() => window.setTimeout(() => void this.refreshSync(), 3000)),
    };
    const settings: MenuEntry = { label: 'Claude sync settings…', icon: 'gear', action: () => openSettings('Claude sync') };
    showMenu(e.clientX, e.clientY - 4, st.needsKey ? [settings, retry] : [retry, settings]);
  }

  private importClaude(): void {
    const terminals = () => [...this.workspace.panes.values()].filter(isTerminal).filter((p) => !p.connection);
    void importClaudeConversation({
      openCwds: () => terminals().map((p) => p.cwd),
      isOpen: (id) => terminals().some((p) => p.spec.claudeId === id),
      resume: (id, cwd) => this.resumeImported(id, cwd),
      openSettings: () => openSettings('Claude sync'),
    });
  }

  /** A tab that resumes an imported conversation: with the saved Claude session of that folder, if there is one. */
  private resumeImported(id: string, cwd: string): void {
    const session = store.config.sessions.find((s) => !s.connection && pathKey(s.cwd) === pathKey(cwd) && isTrackableClaude(s.command));
    const spec = session ? this.sessionSpec(session) : { ...this.defaultSpec('', cwd), command: 'claude' };
    spec.cwd = cwd;
    spec.claudeId = id;
    spec.claudeStarted = true;
    this.workspace.open(spec, 'tab', this.workspace.activePane()?.id);
  }

  /** "Remove from sync folder" (or undo it) for a Claude terminal's conversation. */
  private syncEntries(pane: Pane): MenuEntry[] {
    const id = pane.spec.claudeId;
    if (!id || !pane.spec.claudeStarted || pane.connection || !syncOn(store.settings)) return [];
    const removed = this.syncStatus?.removed.includes(id) ?? false;
    return [
      removed
        ? { label: 'Mirror to sync folder again', icon: 'refresh', action: () => void this.setSyncRemoved(id, false) }
        : { label: 'Remove from sync folder', icon: 'trash', action: () => void this.setSyncRemoved(id, true) },
    ];
  }

  private async setSyncRemoved(id: string, removed: boolean): Promise<void> {
    if (removed && !(await confirmDialog('Remove from sync folder?', "This computer's copy of the conversation is deleted from the sync folder and isn't mirrored again. It stays on this computer.", 'Remove', true))) return;
    try {
      await api.claudeSyncSetRemoved(id, removed);
      await this.refreshSync();
      toast(removed ? 'Removed from the sync folder' : 'Mirrored to the sync folder again');
    } catch (e) {
      toast(String(e), 'error');
    }
  }

  // ---- worktrees --------------------------------------------------------

  /** Asks for a name, makes a worktree of the session's repository, and opens the session there. */
  private async openInNewWorktree(s: SavedSession, placement: SplitPlacement, shellId?: string): Promise<void> {
    try {
      const wt = await askNewWorktree(s.cwd, s.name);
      if (!wt) return;
      this.openInWorktree(s, wt.ref, wt.cwd, placement, false, shellId);
      if (wt.copied) toast(`Copied ${wt.copied} ignored ${wt.copied === 1 ? 'file' : 'files'} into the worktree.`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error', 8000);
    }
  }

  private openInWorktree(s: SavedSession, ref: { path: string; branch: string; base: string }, cwd: string, placement: SplitPlacement, plain: boolean, shellId?: string): void {
    const pane = this.workspace.activePane();
    const spec = this.sessionSpec(s);
    spec.cwd = cwd;
    spec.worktree = { ...ref };
    if (shellId !== undefined) spec.shellId = shellId;
    if (plain) spec.command = '';
    this.workspace.open(spec, pane ? placement : 'tab', pane?.id);
  }

  /** The worktrees of a session's repository: open a terminal or the files in one, or remove it. */
  private async worktreesMenu(s: SavedSession, x: number, y: number): Promise<void> {
    const info = await api.worktreeInfo(s.cwd).catch((e) => (toast(String(e), 'error'), undefined));
    if (info === undefined) return;
    if (!info) return toast(`${s.name} isn't in a git repository.`);
    const linked = info.worktrees.filter((w) => !w.main);
    const entries: MenuEntry[] = [
      { label: 'New worktree…', icon: 'plus', action: () => void this.openInNewWorktree(s, 'tab') },
      'separator',
      ...(linked.length
        ? linked.map((w): MenuEntry => {
            const branch = w.branch ?? `(${w.head.slice(0, 7)})`;
            const cwd = folderInWorktree(w.path, info.prefix);
            // A worktree found here (not made in this run) is compared with where it left the main branch.
            const compare = worktreeBase(w, info);
            const ref = { path: w.path, branch: w.branch ?? '', base: compare.base };
            return {
              label: `${branch}${w.prunable ? ' (folder gone)' : ''}`,
              icon: 'folder',
              submenu: [
                ...(w.prunable
                  ? []
                  : [
                      s.command
                        ? { label: `Run ${s.command.length > 20 ? `${s.command.slice(0, 19)}…` : s.command} here`, icon: 'play' as const, action: () => this.openInWorktree(s, ref, cwd, 'tab', false) }
                        : null,
                      { label: 'Open a terminal here', icon: 'terminal' as const, action: () => this.openInWorktree(s, ref, cwd, 'tab', true) },
                      { label: 'Show files', icon: 'files' as const, action: () => void this.workspace.openFiles(cwd, compare) },
                    ].filter((e): e is NonNullable<typeof e> => !!e)),
                'separator',
                { label: 'Remove worktree…', icon: 'trash', danger: true, action: () => void this.removeWorktree({ path: w.path, branch: w.branch }, s.cwd) },
              ],
            };
          })
        : [{ label: 'No worktrees yet', disabled: true }]),
    ];
    showMenu(x, y, entries);
  }

  /** Removes a worktree after asking, closing the terminals and Files panes that are in it first. */
  private async removeWorktree(ref: { path: string; branch: string | null }, repoFolder: string): Promise<void> {
    const inIt = [...this.workspace.panes.values()].filter((p) => (isTerminal(p) && !p.connection && isInside(p.cwd, ref.path)) || (p instanceof FilesPane && isInside(p.root, ref.path)));
    const terminals = inIt.filter(isTerminal).length;
    const answer = await askRemoveWorktree(ref, terminals);
    if (!answer) return;
    for (const p of inIt) this.workspace.closePane(p.id);
    // The shells that were in the folder take a moment to exit, and Windows can't delete a folder in use.
    const attempt = () => api.worktreeRemove(repoFolder, ref.path, answer.deleteBranch, answer.force);
    try {
      await new Promise((r) => setTimeout(r, inIt.length ? 600 : 0));
      await attempt().catch(async () => {
        await new Promise((r) => setTimeout(r, 1500));
        return attempt();
      });
      toast(`Removed the worktree${answer.deleteBranch && ref.branch ? ` and the branch ${ref.branch}` : ''}.`);
    } catch (e) {
      toast(String(e), 'error', 10000);
    }
  }

  /** The worktree entries of a terminal's menu, when it is in one. */
  private worktreeEntries(pane: Pane): MenuEntry[] {
    const wt = pane.spec.worktree;
    if (!wt || !isInside(pane.cwd, wt.path)) return [];
    const repo = store.session(pane.spec.sessionId)?.cwd ?? wt.path;
    return [{ label: `Remove worktree ${wt.branch}…`, icon: 'trash', danger: true, action: () => void this.removeWorktree({ path: wt.path, branch: wt.branch || null }, repo) }];
  }

  /** New plain terminal in `pane`'s directory with the given shell. */
  private openHere(pane: Pane, shellId: string, placement: SplitPlacement): void {
    const spec = this.workspace.specFrom(pane, false);
    spec.shellId = shellId;
    // Keep it listed under the same saved session in the sidebar.
    spec.sessionId = pane.spec.sessionId;
    spec.color = pane.spec.sessionId ? pane.spec.color : '';
    this.workspace.open(spec, placement, pane.id);
  }

  private async changeShell(pane: Pane, shellId: string): Promise<void> {
    if (store.settings.confirmClose && (await pane.hasRunningProgram())) {
      const name = store.resolveShell(shellId)?.name ?? 'another shell';
      if (!(await confirmDialog(`Switch "${pane.name}" to ${name}?`, 'A program is still running in this terminal and will be ended.', 'Switch', true))) return;
    }
    pane.switchShell(shellId);
    this.workspace.setActivePane(pane.id, true);
  }

  private changeShellEntries(pane: Pane): MenuEntry[] {
    return shellEntries((id) => void this.changeShell(pane, id), pane.shell?.id, 'Switch to ');
  }

  private newHereEntries(pane: Pane): MenuEntry[] {
    return shellEntries((id) => this.openHere(pane, id, 'tab'), undefined, 'New tab: ');
  }

  /** Open terminals grouped under the saved session they belong to, for the sidebar tree. */
  private openTerminals(): Map<string | null, OpenTerminal[]> {
    const out = new Map<string | null, OpenTerminal[]>();
    const active = this.workspace.activePane();
    this.workspace.tabs.forEach((tab, i) => {
      const panes = this.workspace.panesOf(tab);
      const inactive = tab.id !== this.workspace.activeTabId;
      for (const p of panes) {
        if (p instanceof FilesPane) {
          // Listed under the session whose folder it shows.
          const owner = ownerSession(store.config.sessions, p.root, null)?.id ?? null;
          const list = out.get(owner) ?? [];
          list.push({
            paneId: p.id,
            tab: i + 1,
            label: p.name,
            shell: '',
            tooltip: [`Tab ${i + 1}: ${this.workspace.tabLabel(tab)}`, p.location, '', 'Click: focus · Middle-click: close'].join('\n'),
            active: p === active,
            status: '',
          });
          out.set(owner, list);
          continue;
        }
        if (!isTerminal(p)) continue;
        // Opened from a session, or (for ad-hoc terminals) sitting in a session's directory.
        const owner = this.workspace.ownerOf(p)?.id ?? null;
        // Its branch when it is in a worktree: one made here, or another one of the repository it went to.
        const repo = p.connection ? null : this.workspace.repoOf(p);
        const inWorktree = p.spec.worktree && isInside(p.cwd, p.spec.worktree.path) ? p.spec.worktree.branch : repo?.linked ? (repo.branch ?? '') : '';
        const shell = p.connection ? connectionKindName(p.connection.kind) : inWorktree || (p.shell?.name ?? '');
        // Same name as the tab (a renamed tab's name applies when it is the only pane).
        const label = (panes.length === 1 ? tab.customTitle : null) || this.workspace.paneLabel(p);
        const status: OpenTerminal['status'] =
          p.state === 'exited' || p.state === 'error'
            ? 'exited'
            : p.progress
              ? 'progress'
              : inactive && tab.bell
                ? 'bell'
                : inactive && tab.busy
                  ? 'busy'
                  : inactive && tab.unread
                    ? 'unread'
                    : '';
        const list = out.get(owner) ?? [];
        list.push({
          paneId: p.id,
          tab: i + 1,
          label,
          shell: label === shell ? '' : shell,
          tooltip: [`Tab ${i + 1}${panes.length > 1 ? ` (${panes.length} panes)` : ''}: ${this.workspace.tabLabel(tab)}`, p.location, '', 'Click: focus · Middle-click: close'].join('\n'),
          active: p === active,
          status,
        });
        out.set(owner, list);
      }
    });
    return out;
  }

  private openGroup(g: Group): void {
    for (const s of store.config.sessions.filter((x) => x.groupId === g.id)) this.workspace.open(this.sessionSpec(s), 'tab');
  }

  /** A new note, in a split of the active pane or in a tab. */
  private newNote(placement: SplitPlacement = 'tab'): void {
    const pane = this.workspace.activePane();
    this.workspace.openNote({ placement: pane ? placement : 'tab', targetPaneId: pane?.id });
  }

  private async openNoteFile(placement: SplitPlacement = 'tab'): Promise<void> {
    const path = await openDialog({
      title: 'Open a text file as a note',
      filters: [
        { name: 'Text files', extensions: ['txt', 'log', 'md'] },
        { name: 'All files', extensions: ['*'] },
      ],
    }).catch(() => null);
    if (typeof path !== 'string') return;
    const pane = this.workspace.activePane();
    this.workspace.openNote({ path, placement: pane ? placement : 'tab', targetPaneId: pane?.id });
  }

  /** Adds a terminal's selection to the note last used (a new one when there is none). */
  private addToNote(text: string): void {
    const note = latestNote();
    if (!note || !this.workspace.panes.has(note.id)) {
      this.workspace.openNote({ text: appendText('', text) });
      return;
    }
    void note.append(text).then(() => toast(`Added to "${note.name}"`, 'info', 2500, () => this.workspace.setActivePane(note.id, true)));
  }

  private async openDirectory(placement: SplitPlacement = 'tab'): Promise<void> {
    const dir = await pickDirectory(this.workspace.activeTerminal()?.cwd ?? store.defaultCwd());
    if (!dir) return;
    const pane = this.workspace.activePane();
    this.workspace.open(this.defaultSpec(this.workspace.activeTerminal()?.spec.shellId ?? '', dir), pane ? placement : 'tab', pane?.id);
  }

  private newTabMenuEntries(): MenuEntry[] {
    const pane = this.workspace.activeTerminal();
    const here = pane ? ` in ${baseName(pane.cwd)}` : '';
    return [
      ...store.shells.map((s): MenuEntry => ({ label: `${s.name}${here}`, icon: 'terminal', action: () => this.newTerminal('tab', s.id) })),
      'separator',
      { label: 'Open directory…', icon: 'folder', action: () => void this.openDirectory() },
      { label: 'New terminal in default directory', icon: 'terminal', action: () => this.workspace.open(this.defaultSpec(), 'tab') },
      { label: 'Quick open saved session…', icon: 'search', shortcut: shortcutFor('palette'), action: () => this.palette() },
      { label: 'New connection…', icon: 'globe', shortcut: shortcutFor('newConnection'), action: () => this.newConnection() },
      { label: 'Import sessions…', icon: 'globe', action: () => importSessions() },
      'separator',
      { label: 'New note', icon: 'note', shortcut: shortcutFor('newNote'), action: () => this.workspace.openNote() },
      { label: 'Open text file as note…', icon: 'file', action: () => void this.openNoteFile() },
      'separator',
      { label: 'Restart Claude terminals', icon: 'refresh', action: () => void this.restartClaudeTerminals() },
      { label: 'Import Claude conversation…', icon: 'list', action: () => this.importClaude() },
      'separator',
      { label: 'Settings', icon: 'gear', shortcut: shortcutFor('settings'), action: () => openSettings() },
      { label: 'Keyboard shortcuts', icon: 'keyboard', action: () => openShortcuts() },
    ];
  }

  private palette(): void {
    const items: PaletteItem[] = store.config.sessions.map((s) => ({
      label: s.name,
      detail: s.connection ? connectionLabel(s.connection) : s.command ? `${s.command} · ${s.cwd}` : s.cwd,
      icon: s.connection ? 'globe' : undefined,
      color: sessionColor(store.config.groups, s),
      keywords: [groupPath(store.config.groups, s.groupId)],
      run: (placement) => this.openSession(s, placement),
    }));
    const pane = this.workspace.activeTerminal();
    for (const sh of store.shells) {
      items.push({
        label: `New ${sh.name}${pane ? ` in ${baseName(pane.cwd)}` : ''}`,
        detail: pane?.cwd ?? store.defaultCwd(),
        icon: 'plus',
        run: (placement) => this.newTerminal(placement, sh.id),
      });
    }
    const filesRoot = this.filesRoot(this.workspace.activePane());
    if (filesRoot) items.push({ label: `Show files of ${baseName(filesRoot)}`, detail: filesRoot, icon: 'files', run: () => void this.showFiles(this.workspace.activePane()) });
    items.push({ label: 'Open directory…', icon: 'folder', run: (placement) => void this.openDirectory(placement) });
    items.push({ label: 'New note', icon: 'note', detail: 'Text to keep: commands, log output…', keywords: ['notepad', 'scratch'], run: (placement) => this.newNote(placement) });
    items.push({ label: 'Open text file as note…', icon: 'file', run: (placement) => void this.openNoteFile(placement) });
    items.push({ label: 'New connection…', icon: 'globe', detail: 'SSH or Telnet', run: () => this.newConnection() });
    items.push({ label: 'Import sessions…', icon: 'globe', detail: 'SSH and Telnet sessions from XShell', run: () => importSessions() });
    items.push({ label: 'Import Claude conversation…', icon: 'list', detail: 'Continue a conversation from another computer', keywords: ['sync'], run: () => this.importClaude() });
    showPalette(items, 'Open a saved session, or type user@host to connect…', (q) => {
      const c = parseQuickConnect(q);
      if (!c) return [];
      const connect = (conn: Connection, label: string): PaletteItem => ({
        label,
        detail: connectionCommand(conn),
        icon: 'globe',
        run: (placement) => this.openConnection(conn, placement),
      });
      const items = [connect(c, `Connect to ${connectionTarget(c)}`)];
      // Password servers may never get to ask when the agent offers many keys first.
      if (c.kind === 'ssh' && !c.passwordAuth) items.push(connect({ ...c, passwordAuth: true }, `Connect to ${connectionTarget(c)} with a password`));
      return items;
    });
  }

  // ---- sessions & groups ----------------------------------------------

  /** Opens a new terminal or connection from the dialog; it is saved only if "Remember" was ticked. */
  private async createSession(initial: Partial<SavedSession>, opts: { remember?: boolean } = {}): Promise<void> {
    const res = await editSession(initial, 'new', opts);
    if (!res) return;
    const pane = this.workspace.activePane();
    if (!res.save) {
      this.workspace.open({ ...this.sessionSpec(res.session), sessionId: null }, 'tab', pane?.id);
      return;
    }
    store.update((c) => c.sessions.push(res.session));
    this.openSession(res.session, 'tab');
    toast(`Saved "${res.session.name}"`);
  }

  /** Saves a session, from an open pane (which then belongs to it) or from scratch. */
  private async saveSession(initial: Partial<SavedSession>, fromPane?: Pane): Promise<void> {
    const res = await editSession(initial, 'save');
    if (!res) return;
    store.update((c) => c.sessions.push(res.session));
    if (fromPane && !fromPane.spec.sessionId) {
      fromPane.spec = { ...fromPane.spec, sessionId: res.session.id, color: sessionColor(store.config.groups, res.session) };
      fromPane.rename(res.session.name);
      this.sidebar.render();
    }
    toast(`Saved "${res.session.name}"`);
  }

  private saveAsSession(pane: Pane): void {
    void this.saveSession(
      {
        name: pane.spec.sessionId ? `${pane.name} (copy)` : pane.name,
        connection: pane.connection ? { ...pane.connection } : null,
        cwd: pane.connection ? '' : pane.cwd,
        command: pane.spec.command,
        shellId: pane.spec.shellId,
        // The session's own colour, so a copy in the same group still follows the group's.
        color: store.session(pane.spec.sessionId)?.color ?? pane.spec.color,
        env: pane.spec.env,
      },
      pane,
    );
  }

  private async editExisting(s: SavedSession): Promise<void> {
    const res = await editSession(s, 'edit');
    if (!res) return;
    store.update((c) => {
      const i = c.sessions.findIndex((x) => x.id === s.id);
      if (i >= 0) c.sessions[i] = res.session;
    });
  }

  private async removeSession(s: SavedSession): Promise<void> {
    if (!(await confirmDialog('Delete session?', `"${s.name}" will be removed from the sidebar. Open terminals are not affected.`, 'Delete', true))) return;
    store.update((c) => (c.sessions = c.sessions.filter((x) => x.id !== s.id)));
  }

  private async createGroup(parentId: string | null = null): Promise<void> {
    const res = await editGroup(parentId ? 'New subgroup' : 'New group', { name: '', color: '', parentId });
    if (!res) return;
    store.update((c) => {
      c.groups.push({ ...newGroup(res.name, parentId, res.color), ...res });
      const parent = c.groups.find((g) => g.id === parentId);
      if (parent) parent.collapsed = false;
    });
  }

  private async editGroup(g: Group): Promise<void> {
    const res = await editGroup('Edit group', g);
    if (res)
      store.update((c) => {
        const x = c.groups.find((y) => y.id === g.id);
        if (!x) return;
        // Turning sync on (or another folder) starts on the branch checked out then.
        if (res.folder !== x.folder || (x.sync === 'off' && res.sync !== 'off')) x.syncBranch = '';
        Object.assign(x, res);
      });
    if (res?.folder) void gitSync.refresh(g.id);
  }

  private async removeGroup(g: Group): Promise<void> {
    const { sessions, groups } = store.config;
    const count = sessions.filter((s) => s.groupId === g.id).length;
    const subgroups = groups.filter((x) => x.parentId === g.id).length;
    const what = [count ? `${count} session${count > 1 ? 's' : ''}` : '', subgroups ? `${subgroups} subgroup${subgroups > 1 ? 's' : ''}` : ''].filter(Boolean).join(' and ');
    const parent = groups.find((x) => x.id === g.parentId);
    const kept = what ? `The ${what} in it will be kept, ${parent ? `in "${parent.name}"` : 'outside any group'}.` : g.folder ? '' : 'The group is empty.';
    const folder = g.folder ? `Its requests folder (${g.folder}) is no longer linked; nothing in it is deleted.` : '';
    if (!(await confirmDialog(`Delete group "${g.name}"?`, [kept, folder].filter(Boolean).join(' '), 'Delete', true))) return;
    if (!(await this.closeRequestsOf(g))) return;
    store.update((c) => deleteGroup(c, g.id));
  }

  /** Closes a group's request panes, asking about unsaved changes first; false = kept open. */
  private async closeRequestsOf(g: Group): Promise<boolean> {
    const panes = [...this.workspace.panes.values()].filter((p): p is RequestPane => p instanceof RequestPane && p.ref.groupId === g.id);
    if (!(await this.workspace.confirmUnsaved(panes))) return false;
    for (const p of panes) this.workspace.closePane(p.id);
    return true;
  }

  // ---- menus ----------------------------------------------------------

  private paneMenu(pane: WorkspacePane, e: MouseEvent): void {
    if (pane instanceof RequestPane) return this.requestPaneMenu(pane, e);
    if (pane instanceof FilesPane) return this.filesPaneMenu(pane, e);
    if (pane instanceof NotePane) return this.notePaneMenu(pane, e);
    if (!isTerminal(pane)) return;
    const hasSel = pane.term.hasSelection();
    const note = latestNote();
    const conn = pane.connection;
    const localOnly = (entries: MenuEntry[]): MenuEntry[] => (conn ? [] : entries);
    const tab = this.workspace.tabOf(pane);
    const split = !!tab && this.workspace.panesOf(tab).length > 1;
    showMenu(e.clientX, e.clientY, [
      { label: 'Copy', icon: 'copy', shortcut: 'Ctrl+C', disabled: !hasSel, action: () => void pane.copySelection(true) },
      { label: 'Paste', icon: 'paste', shortcut: 'Ctrl+V', action: () => void pane.paste() },
      { label: note ? `Add to "${note.name}"` : 'Add to a new note', icon: 'note', disabled: !hasSel, action: () => this.addToNote(pane.term.getSelection()) },
      'separator',
      { label: 'Split right', icon: 'splitRight', shortcut: shortcutFor('splitRight'), action: () => this.workspace.open(this.workspace.specFrom(pane, false), 'right', pane.id) },
      { label: 'Split down', icon: 'splitDown', shortcut: shortcutFor('splitDown'), action: () => this.workspace.open(this.workspace.specFrom(pane, false), 'down', pane.id) },
      { label: 'New tab in this pane', icon: 'plus', action: () => this.workspace.open(this.workspace.specFrom(pane, false), 'stack', pane.id) },
      {
        label: 'Duplicate',
        icon: 'duplicate',
        shortcut: shortcutFor('duplicate'),
        disabled: !pane.spec.command && !conn,
        action: () => this.workspace.open(this.workspace.specFrom(pane, true), 'right', pane.id),
      },
      { label: 'Move to new tab', icon: 'popOut', shortcut: shortcutFor('movePaneToTab'), disabled: !split, action: () => this.workspace.moveToNewTab(pane.id) },
      {
        label: conn ? 'New local tab' : 'New tab here',
        icon: 'terminal',
        shortcut: shortcutFor('newTab'),
        action: () => this.workspace.open(this.workspace.specFrom(pane, false), 'tab'),
      },
      ...localOnly([
        { label: 'New tab here with', icon: 'terminal', submenu: this.newHereEntries(pane) },
        { label: 'Switch shell', icon: 'terminal', submenu: this.changeShellEntries(pane) },
      ]),
      'separator',
      { label: 'Find…', icon: 'search', shortcut: shortcutFor('find'), action: () => pane.openSearch() },
      { label: 'Save as session…', icon: 'save', shortcut: shortcutFor('saveSession'), action: () => this.saveAsSession(pane) },
      ...localOnly([{ label: 'Show files', icon: 'files', shortcut: shortcutFor('showFiles'), action: () => void this.showFiles(pane) }]),
      ...this.worktreeEntries(pane),
      ...this.syncEntries(pane),
      conn
        ? { label: `Copy ${connectionKindName(conn.kind)} command`, icon: 'copy', action: () => void this.copyConnectionCommand(conn) }
        : { label: 'Open folder in Explorer', icon: 'openExternal', action: () => void api.openDir(pane.cwd).catch((err) => toast(String(err), 'error')) },
      { label: 'Clear', action: () => pane.term.clear() },
      { label: conn ? 'Reconnect' : 'Restart', action: () => pane.restart() },
      'separator',
      { label: 'Close pane', icon: 'x', danger: true, shortcut: shortcutFor('closePane'), action: () => void this.workspace.requestClosePane(pane.id) },
    ]);
  }

  private filesPaneMenu(pane: FilesPane, e: MouseEvent): void {
    const tab = this.workspace.tabOf(pane);
    const split = !!tab && this.workspace.panesOf(tab).length > 1;
    const terminal = (placement: SplitPlacement) =>
      this.workspace.open({ name: baseName(pane.root), cwd: pane.root, command: '', shellId: '', env: {}, color: '', sessionId: null }, placement, pane.id);
    const path = pane.path ? `${pane.root}\\${pane.path.replace(/\//g, '\\')}` : pane.root;
    showMenu(e.clientX, e.clientY, [
      { label: 'Open folder in VS Code', icon: 'openExternal', action: () => pane.openInEditor(true) },
      { label: 'Open folder in Explorer', icon: 'openExternal', action: () => void api.openDir(pane.root).catch((err) => toast(String(err), 'error')) },
      { label: 'Copy path', icon: 'copy', action: () => void api.clipboardWrite(path).then(() => toast('Path copied')) },
      { label: 'Refresh', icon: 'refresh', action: () => void pane.refresh() },
      'separator',
      { label: 'Terminal in split right', icon: 'splitRight', shortcut: shortcutFor('splitRight'), action: () => terminal('right') },
      { label: 'Terminal in split down', icon: 'splitDown', shortcut: shortcutFor('splitDown'), action: () => terminal('down') },
      { label: 'Terminal as tab in this pane', icon: 'plus', action: () => terminal('stack') },
      { label: 'Move to new tab', icon: 'popOut', shortcut: shortcutFor('movePaneToTab'), disabled: !split, action: () => this.workspace.moveToNewTab(pane.id) },
      'separator',
      { label: 'Close pane', icon: 'x', danger: true, shortcut: shortcutFor('closePane'), action: () => void this.workspace.requestClosePane(pane.id) },
    ]);
  }

  private notePaneMenu(pane: NotePane, e: MouseEvent): void {
    const tab = this.workspace.tabOf(pane);
    const split = !!tab && this.workspace.panesOf(tab).length > 1;
    showMenu(e.clientX, e.clientY, [
      { label: 'Save', icon: 'save', shortcut: 'Ctrl+S', action: () => void pane.save() },
      { label: 'Save as…', icon: 'save', action: () => void pane.saveAs() },
      { label: 'Find…', icon: 'search', shortcut: 'Ctrl+F', action: () => pane.openSearch() },
      { label: 'Wrap long lines', icon: pane.wraps ? 'check' : undefined, action: () => pane.toggleWrap() },
      ...(pane.path
        ? [
            { label: 'Copy path', icon: 'copy' as const, action: () => void api.clipboardWrite(pane.path).then(() => toast('Path copied')) },
            { label: 'Open folder in Explorer', icon: 'openExternal' as const, action: () => void api.openDir(dirName(pane.path)).catch((err) => toast(String(err), 'error')) },
          ]
        : []),
      'separator',
      { label: 'New note', icon: 'note', shortcut: shortcutFor('newNote'), action: () => this.workspace.openNote() },
      { label: 'Terminal in split right', icon: 'splitRight', shortcut: shortcutFor('splitRight'), action: () => this.newTerminal('right') },
      { label: 'Terminal in split down', icon: 'splitDown', shortcut: shortcutFor('splitDown'), action: () => this.newTerminal('down') },
      { label: 'Terminal as tab in this pane', icon: 'plus', action: () => this.newTerminal('stack') },
      { label: 'Move to new tab', icon: 'popOut', shortcut: shortcutFor('movePaneToTab'), disabled: !split, action: () => this.workspace.moveToNewTab(pane.id) },
      'separator',
      { label: 'Close pane', icon: 'x', danger: true, shortcut: shortcutFor('closePane'), action: () => void this.workspace.requestClosePane(pane.id) },
    ]);
  }

  private requestPaneMenu(pane: RequestPane, e: MouseEvent): void {
    const tab = this.workspace.tabOf(pane);
    const split = !!tab && this.workspace.panesOf(tab).length > 1;
    const group = pane.group;
    // Text selected in this pane (a variable's value, say); text fields have their own menu.
    const selected = pane.menuSelection;
    showMenu(e.clientX, e.clientY, [
      { label: 'Copy', icon: 'copy', shortcut: 'Ctrl+C', disabled: !selected, action: () => void api.clipboardWrite(selected) },
      'separator',
      { label: 'Send', icon: 'play', shortcut: 'Ctrl+Enter', action: () => void pane.send() },
      { label: 'Save', icon: 'save', shortcut: 'Ctrl+S', action: () => void pane.save() },
      { label: 'Copy as curl', icon: 'copy', action: () => void pane.copyAsCurl() },
      'separator',
      { label: 'Terminal in split right', icon: 'splitRight', shortcut: shortcutFor('splitRight'), action: () => this.newTerminal('right') },
      { label: 'Terminal in split down', icon: 'splitDown', shortcut: shortcutFor('splitDown'), action: () => this.newTerminal('down') },
      { label: 'Terminal as tab in this pane', icon: 'plus', action: () => this.newTerminal('stack') },
      { label: 'Move to new tab', icon: 'popOut', shortcut: shortcutFor('movePaneToTab'), disabled: !split, action: () => this.workspace.moveToNewTab(pane.id) },
      'separator',
      { label: 'Rename…', icon: 'edit', disabled: !group, action: () => group && void renameRequest(this.workspace, group, pane.ref.path) },
      { label: 'Duplicate', icon: 'duplicate', disabled: !group, action: () => group && void duplicateRequest(this.workspace, group, pane.ref.path) },
      'separator',
      { label: 'Close pane', icon: 'x', danger: true, shortcut: shortcutFor('closePane'), action: () => void this.workspace.requestClosePane(pane.id) },
    ]);
  }

  /** A request in the sidebar. */
  private requestMenu(group: Group, path: string, e: MouseEvent): void {
    const ws = this.workspace;
    const c = collections.get(group.id);
    showMenu(e.clientX, e.clientY, [
      { label: 'Open', icon: 'play', action: () => openRequest(ws, group, path, 'pin') },
      { label: 'Open in split right', icon: 'splitRight', action: () => openRequest(ws, group, path, 'right') },
      { label: 'Open in split down', icon: 'splitDown', action: () => openRequest(ws, group, path, 'down') },
      {
        label: 'Copy as curl',
        icon: 'copy',
        action: () => {
          const entry = collections.request(group.id, path);
          if (entry) void copyRequestAsCurl(group, entry.doc);
        },
      },
      'separator',
      { label: 'Rename…', icon: 'edit', action: () => void renameRequest(ws, group, path) },
      { label: 'Duplicate', icon: 'duplicate', action: () => void duplicateRequest(ws, group, path) },
      { label: 'Show in Explorer', icon: 'openExternal', disabled: !c, action: () => c && void api.openDir(`${c.folder}\\${requestFolder(path).replace(/\//g, '\\')}`.replace(/\\$/, '')) },
      'separator',
      { label: 'Delete', icon: 'trash', danger: true, action: () => void deleteRequest(ws, group, path) },
    ]);
  }

  /** A folder of requests in the sidebar. */
  private folderMenu(group: Group, folder: string, e: MouseEvent): void {
    const ws = this.workspace;
    const c = collections.get(group.id);
    showMenu(e.clientX, e.clientY, [
      { label: 'New request…', icon: 'plus', action: () => void createRequest(ws, group, folder) },
      { label: 'New folder…', icon: 'folderPlus', action: () => void createFolder(group, folder) },
      { label: 'Paste curl command…', icon: 'paste', action: () => pasteCurl(ws, group, folder) },
      'separator',
      { label: 'Rename…', icon: 'edit', action: () => void renameFolder(ws, group, folder) },
      { label: 'Show in Explorer', icon: 'openExternal', disabled: !c, action: () => c && void api.openDir(`${c.folder}\\${folder.replace(/\//g, '\\')}`) },
      'separator',
      { label: 'Delete folder', icon: 'trash', danger: true, action: () => void deleteFolder(ws, group, folder) },
    ]);
  }

  /** Group menu entries about requests. */
  private groupRequestEntries(group: Group): MenuEntry[] {
    const ws = this.workspace;
    if (!group.folder) {
      return [
        {
          label: 'Link a requests folder…',
          icon: 'folder',
          action: async () => {
            const dir = await pickDirectory(store.defaultCwd());
            if (dir) await linkFolder(group, dir);
          },
        },
      ];
    }
    const c = collections.get(group.id);
    const env = collections.env(group);
    const sync = gitSync.get(group.id);
    const branch = sync?.status?.branch;
    const syncEntries: MenuEntry[] =
      group.sync === 'off'
        ? []
        : [
            { label: 'Sync now', icon: 'play', disabled: !sync?.repo || !!sync.running, action: () => void gitSync.sync(group) },
            ...(sync?.problem?.kind === 'conflict'
              ? [{ label: 'Resolve the conflict…', icon: 'edit' as const, action: () => void gitSync.resolve(group, (sync.problem as { files: string[] }).files) }]
              : []),
            ...(sync?.problem?.kind === 'branch' && branch
              ? [
                  {
                    label: `Sync on branch "${branch}" instead`,
                    action: () =>
                      store.update((cfg) => {
                        const x = cfg.groups.find((y) => y.id === group.id);
                        if (x) x.syncBranch = branch;
                      }),
                  },
                ]
              : []),
            'separator' as const,
          ];
    return [
      ...syncEntries,
      { label: 'New request…', icon: 'plus', disabled: !c, action: () => void createRequest(ws, group) },
      { label: 'New request folder…', icon: 'folderPlus', disabled: !c, action: () => void createFolder(group) },
      { label: 'Paste curl command…', icon: 'paste', disabled: !c, action: () => pasteCurl(ws, group) },
      { label: 'Import from Postman…', icon: 'globe', disabled: !c, action: () => void importPostman(group) },
      { label: 'Variables…', icon: 'edit', disabled: !c, action: () => editVariables(group) },
      { label: 'Environment', icon: 'gear', disabled: !c, submenu: environmentEntries(group) },
      {
        label: `Clear cookies${env ? ` (${env})` : ''}`,
        disabled: !c,
        action: () => void api.httpClearCookies(`${group.id}/${env}`).then(() => toast('Cookies cleared')),
      },
      { label: 'Open requests folder', icon: 'openExternal', action: () => void api.openDir(group.folder).catch((err) => toast(String(err), 'error')) },
      { label: 'Read the folder again', action: () => void collections.reload(group.id) },
      {
        label: 'Unlink requests folder',
        action: async () => {
          if (!(await confirmDialog(`Unlink "${group.folder}"?`, 'Its requests no longer show in the group. Nothing in the folder is deleted.', 'Unlink'))) return;
          if (!(await this.closeRequestsOf(group))) return;
          store.update((cfg) => {
            const g = cfg.groups.find((x) => x.id === group.id);
            if (g) g.folder = '';
          });
        },
      },
    ];
  }

  /**
   * "Move into current tab": `move` puts a tab or terminal next to the focused pane of the tab on
   * screen. Not offered for that tab itself.
   */
  private moveIntoEntry(from: Tab | undefined, move: (targetPaneId: string, side: DropSide) => void): MenuEntry {
    const target = this.workspace.activePane();
    const side = (label: string, icon: IconName, dir: DropSide): MenuEntry => ({ label, icon, action: () => target && move(target.id, dir) });
    return {
      label: 'Move into current tab',
      icon: 'splitRight',
      disabled: !target || !from || from === this.workspace.activeTab,
      submenu: [side('Split right', 'splitRight', 'right'), side('Split down', 'splitDown', 'down'), side('As tabs in the focused pane', 'plus', 'center')],
    };
  }

  /** Context menu for a terminal in the sidebar tree. */
  private terminalMenu(pane: Pane, e: MouseEvent): void {
    const tab = this.workspace.tabOf(pane);
    const moveToTab: MenuEntry = {
      label: 'Move to new tab',
      icon: 'popOut',
      disabled: !tab || this.workspace.panesOf(tab).length < 2,
      action: () => this.workspace.moveToNewTab(pane.id),
    };
    const moveInto = this.moveIntoEntry(tab, (target, side) => this.workspace.movePane(pane.id, target, side));
    if (pane.connection) {
      showMenu(e.clientX, e.clientY, [
        { label: 'Focus', icon: 'globe', action: () => this.workspace.setActivePane(pane.id, true) },
        { label: 'Connect again in split right', icon: 'splitRight', action: () => this.workspace.open(this.workspace.specFrom(pane, true), 'right', pane.id) },
        { label: 'Connect again in split down', icon: 'splitDown', action: () => this.workspace.open(this.workspace.specFrom(pane, true), 'down', pane.id) },
        moveToTab,
        moveInto,
        'separator',
        { label: 'Rename tab…', icon: 'edit', disabled: !tab, action: () => tab && void this.renameTab(tab) },
        { label: 'Reconnect', action: () => this.reconnect(pane) },
        'separator',
        { label: 'Close', icon: 'x', danger: true, action: () => void this.workspace.requestClosePane(pane.id) },
      ]);
      return;
    }
    showMenu(e.clientX, e.clientY, [
      { label: 'Focus', icon: 'terminal', action: () => this.workspace.setActivePane(pane.id, true) },
      { label: 'Split right here', icon: 'splitRight', action: () => this.openHere(pane, pane.spec.shellId, 'right') },
      { label: 'Split down here', icon: 'splitDown', action: () => this.openHere(pane, pane.spec.shellId, 'down') },
      { label: 'New tab here with', icon: 'terminal', submenu: this.newHereEntries(pane) },
      { label: 'Switch shell', icon: 'terminal', submenu: this.changeShellEntries(pane) },
      { label: 'Show files', icon: 'files', action: () => void this.showFiles(pane) },
      ...this.worktreeEntries(pane),
      ...this.syncEntries(pane),
      moveToTab,
      moveInto,
      'separator',
      { label: 'Rename tab…', icon: 'edit', disabled: !tab, action: () => tab && void this.renameTab(tab) },
      { label: 'Restart', action: () => pane.restart() },
      'separator',
      { label: 'Close', icon: 'x', danger: true, action: () => void this.workspace.requestClosePane(pane.id) },
    ]);
  }

  private tabMenu(tab: Tab, e: MouseEvent): void {
    const active = this.workspace.panes.get(tab.activePaneId);
    const pane = isTerminal(active) ? active : null;
    showMenu(e.clientX, e.clientY, [
      { label: 'Rename…', icon: 'edit', shortcut: shortcutFor('renameTab'), action: () => void this.renameTab(tab) },
      { label: 'New tab here', icon: 'terminal', disabled: !pane, action: () => pane && this.workspace.open(this.workspace.specFrom(pane, false), 'tab') },
      { label: 'Duplicate tab', icon: 'duplicate', disabled: !pane, action: () => pane && this.workspace.open(this.workspace.specFrom(pane, true), 'tab') },
      { label: 'Save as session…', icon: 'save', disabled: !pane, action: () => pane && this.saveAsSession(pane) },
      this.moveIntoEntry(tab, (target, side) => this.workspace.moveTabInto(tab, target, side)),
      'separator',
      { label: 'Close other tabs', disabled: this.workspace.tabs.length < 2, action: () => void this.closeOtherTabs(tab) },
      { label: 'Close tab', icon: 'x', danger: true, action: () => void this.workspace.requestCloseTab(tab.id) },
    ]);
  }

  private async renameTab(tab: Tab): Promise<void> {
    const name = await promptDialog('Rename tab', 'Tab name (empty = automatic)', tab.customTitle ?? this.workspace.tabLabel(tab));
    if (name !== null) this.workspace.renameTab(tab, name);
    this.workspace.activePane()?.focus();
  }

  private async closeOtherTabs(keep: Tab): Promise<void> {
    const others = this.workspace.tabs.filter((t) => t !== keep);
    if (!(await this.workspace.confirmUnsaved(others.flatMap((t) => this.workspace.panesOf(t))))) return;
    if (store.settings.confirmClose) {
      const busy = (await Promise.all(others.flatMap((t) => this.workspace.panesOf(t)).map((p) => p.hasRunningProgram()))).filter(Boolean).length;
      if (busy && !(await confirmDialog('Close other tabs?', `${busy} terminal${busy > 1 ? 's have' : ' has'} a running program.`, 'Close', true))) return;
    }
    this.workspace.closeOtherTabs(keep);
  }

  // ---- shortcuts ------------------------------------------------------

  private toggleSidebar(): void {
    store.update((c) => (c.settings.sidebarVisible = !c.settings.sidebarVisible));
    this.workspace.activePane()?.focus();
  }

  private zoomFont(delta: number | null): void {
    store.update((c) => {
      c.settings.fontSize = delta === null ? 14 : clamp(c.settings.fontSize + delta, 6, 48);
    });
  }

  /** Runs an app shortcut. Returns false if it does not apply right now. */
  runAction(m: Match): boolean {
    const ws = this.workspace;
    const pane = ws.activePane();
    const terminal = ws.activeTerminal();
    switch (m.action) {
      case 'newTab':
        this.newTerminal('tab');
        return true;
      case 'splitRight':
        this.newTerminal('right');
        return true;
      case 'splitDown':
        this.newTerminal('down');
        return true;
      case 'duplicate':
        if (terminal) ws.open(ws.specFrom(terminal, true), 'right', terminal.id);
        return !!terminal;
      case 'closePane':
        if (pane) void ws.requestClosePane(pane.id);
        return !!pane;
      case 'zoomPane':
        ws.toggleZoom();
        return true;
      case 'movePaneToTab':
        if (pane) ws.moveToNewTab(pane.id);
        return !!pane;
      case 'equalize':
        ws.equalize();
        return true;
      case 'focusLeft':
      case 'focusRight':
      case 'focusUp':
      case 'focusDown':
        ws.moveFocus(m.action.slice(5).toLowerCase() as 'left' | 'right' | 'up' | 'down');
        return true;
      case 'nextTab':
        ws.cycleTab(1);
        return true;
      case 'prevTab':
        ws.cycleTab(-1);
        return true;
      case 'goToTab':
        ws.goToTab(m.arg ?? 0);
        return true;
      case 'find':
        pane?.openSearch();
        return !!pane;
      case 'palette':
        this.palette();
        return true;
      case 'showFiles':
        return this.showFiles();
      case 'newNote':
        this.workspace.openNote();
        return true;
      case 'newConnection':
        this.newConnection();
        return true;
      case 'toggleSidebar':
        this.toggleSidebar();
        return true;
      case 'settings':
        openSettings();
        return true;
      case 'saveSession':
        if (terminal) this.saveAsSession(terminal);
        else void this.saveSession({});
        return true;
      case 'renameTab':
        if (ws.activeTab) void this.renameTab(ws.activeTab);
        return !!ws.activeTab;
      case 'copy':
        if (terminal) void terminal.copySelection(false);
        return !!terminal;
      case 'paste':
        if (terminal) void terminal.paste();
        return !!terminal;
      case 'fontUp':
        this.zoomFont(1);
        return true;
      case 'fontDown':
        this.zoomFont(-1);
        return true;
      case 'fontReset':
        this.zoomFont(null);
        return true;
    }
  }

  private installGlobalHandlers(): void {
    window.addEventListener('keydown', (e) => {
      if (isDialogOpen()) return;
      // Send and save reach the active request pane also when nothing in it has focus (e.g. after
      // clicking the response). Inside the pane, the pane handles them itself.
      const active = this.workspace.activePane();
      // Only from the pane itself or from nowhere in particular: Ctrl+Enter in the sidebar filter, or
      // Ctrl+S in a terminal reached with Tab, stays theirs.
      const target = e.target as Node | null;
      const fromPane = !target || target === document.body || (active instanceof RequestPane && active.el.contains(target));
      const requestKey = active instanceof RequestPane && fromPane ? matchRequestKey(e) : null;
      if (requestKey && active instanceof RequestPane) {
        e.preventDefault();
        if (requestKey === 'send') void active.send();
        else void active.save();
        return;
      }
      const editable = isEditableTarget(e.target);
      const m = matchKey(e);
      // In a text field, copy, paste and redo (Ctrl+Shift+Z, not maximize) stay the field's.
      if (m && !(editable && (m.action === 'copy' || m.action === 'paste' || m.action === 'zoomPane'))) {
        if (this.runAction(m)) {
          e.preventDefault();
          return;
        }
      }
      if (BLOCKED_KEYS.has(e.code) || BLOCKED_KEYS.has(e.key)) e.preventDefault();
      else if (e.ctrlKey && !editable && BLOCKED_CTRL.has(e.code)) e.preventDefault();
      else if (e.altKey && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) e.preventDefault();
    });

    window.addEventListener('contextmenu', (e) => {
      if (!isEditableTarget(e.target)) e.preventDefault();
    });
    // Keep middle-click from starting autoscroll.
    window.addEventListener('mousedown', (e) => {
      if (e.button === 1) e.preventDefault();
    });

    window.addEventListener('focus', () => {
      if (!isDialogOpen() && !document.querySelector('.menu, .palette')) this.workspace.activePane()?.focus();
    });

    void getCurrentWindow().onCloseRequested(async (event) => {
      if (!(await this.workspace.confirmUnsaved(this.workspace.unsavedPanes()))) {
        event.preventDefault();
        return;
      }
      if (store.settings.confirmClose) {
        const busy = await this.workspace.busyPanes();
        if (busy.length) {
          const names = [...new Set(busy.map((p) => p.name))].slice(0, 5).join(', ');
          const ok = await confirmDialog(
            'Quit Shellman?',
            `${busy.length} pane${busy.length > 1 ? 's are' : ' is'} still busy: a running program or a request on its way (${names}). Quitting will end ${busy.length > 1 ? 'them' : 'it'}.`,
            'Quit',
            true,
          );
          if (!ok) {
            event.preventDefault();
            return;
          }
        }
      }
      await this.workspace.followClaude();
      await this.workspace.flush();
      await this.saveWorkspace(true);
      await store.flush();
      // A downloaded update is installed on the way out; the next start runs the new version.
      if (updater.ready) await updater.install(false);
    });
  }
}

/** The folder a file is in. */
const dirName = (path: string): string => path.replace(/[\\/][^\\/]*$/, '');

async function main(): Promise<void> {
  try {
    await store.init();
  } catch (e) {
    toast(`Start-up failed: ${e}`, 'error', 15000);
  }
  applyUiTheme(getTheme(store.settings.theme));
  const app = new App();
  (window as any).__shellman = app;
  // For the end-to-end tests, which set up sessions and settings directly.
  (window as any).__shellmanStore = store;
  await app.restoreWorkspace();
  app.showWhatsNewAfterUpdate();
  updater.start();
}

void main();
