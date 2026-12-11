import { Terminal, type IBufferLine, type ILink, type ITerminalOptions } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { api, type ClaudeInfo, type PtyMessage } from './api';
import { claudeCommand, isTrackableClaude, isUuid } from './claude';
import { uid } from './config';
import { connectionError, connectionLabel, connectionRequest, connectionTarget, needsLegacyAlgorithms } from './connection';
import { fileUriPath, findPathLinks, resolvePath } from './fileLinks';
import { h } from './dom';
import { icons } from './icons';
import { matchKey } from './keys';
import { isWindowsPath, parseOsc7, parseOsc777, parseOsc9 } from './osc';
import { paneHeader, type PaneEvents, type WorkspacePane } from './panes';
import type { SnapshotLeaf } from './snapshot';
import { getTheme } from './themes';
import type { LaunchSpec, Settings, ShellProfile } from './types';

/**
 * idle: a restored connection waiting for Enter before it connects.
 * login: an SSH connection without a user name, asking for one ("login as:") before it connects.
 */
export type PaneState = 'idle' | 'login' | 'starting' | 'running' | 'exited' | 'error';

export interface PaneHost extends PaneEvents {
  resolveShell(id: string): ShellProfile | null;
  windowsBuild: number;
  /** Where SSH/Telnet clients run. */
  homeDir: string;
  onOutput(pane: Pane): void;
  onBell(pane: Pane): void;
  onNotify(pane: Pane, title: string, body: string): void;
  onExit(pane: Pane, code: number | null): void;
  /** The pane's connection settings changed (e.g. old algorithms were allowed); keep its session in step. */
  onConnectionChange(pane: Pane): void;
  /** A file path in the output was Ctrl+clicked: show the file (`line` 1-based). */
  onOpenFile(pane: Pane, path: string, line: number | null): void;
}

/** How long a path is known to be (or not be) a file, before it is checked again. */
const FILE_CHECK_MS = 5000;

/** Where each character of a buffer line's text is (0-based cells; wide characters take two). */
function cellsOf(line: IBufferLine): number[] {
  const cells: number[] = [];
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    // An empty cell reads as a space in translateToString.
    for (let i = 0; i < (cell.getChars() || ' ').length; i++) cells.push(x);
  }
  return cells;
}

function terminalOptions(s: Settings, windowsBuild: number): ITerminalOptions {
  return {
    allowProposedApi: true,
    fontFamily: s.fontFamily,
    fontSize: s.fontSize,
    lineHeight: s.lineHeight,
    cursorStyle: s.cursorStyle,
    cursorBlink: s.cursorBlink,
    cursorInactiveStyle: 'outline',
    // Right-click pastes or opens the menu; it must not change the selection first.
    rightClickSelectsWord: false,
    scrollback: s.scrollback,
    theme: getTheme(s.theme).term,
    windowsPty: { backend: 'conpty', buildNumber: windowsBuild || undefined },
    smoothScrollDuration: 0,
    rescaleOverlappingGlyphs: true,
    drawBoldTextInBrightColors: true,
    minimumContrastRatio: 1,
  };
}

export class Pane implements WorkspacePane {
  readonly id = uid('p-');
  readonly kind = 'terminal';
  readonly dirty = false;
  spec: LaunchSpec;
  cwd: string;
  title = '';
  state: PaneState = 'starting';
  exitCode: number | null = null;
  progress: { state: number; value: number } | null = null;
  shell: ShellProfile | null = null;
  lastOutput = 0;
  lastInput = 0;

  readonly el: HTMLDivElement;
  readonly term: Terminal;
  private readonly host: PaneHost;
  private readonly termEl: HTMLDivElement;
  private readonly header: ReturnType<typeof paneHeader>;
  private readonly fit = new FitAddon();
  private readonly search = new SearchAddon();
  private searchBox: HTMLElement | null = null;
  private webgl: WebglAddon | null = null;
  private ptyId: number | null = null;
  private pendingInput: string[] = [];
  private generation = 0;
  private opened = false;
  private disposed = false;
  private fitQueued = false;
  private resizeTimer: number | undefined;
  private resizeObserver: ResizeObserver;
  /** A connection's latest output, to recognise why it ended. */
  private recentOutput = '';
  /** The connection ended because the server only has old algorithms; A allows them. */
  private offerLegacy = false;
  /** What is typed at the "login as:" prompt. */
  private loginInput = '';
  /** The user name was asked once (an empty answer keeps ssh's default on reconnects too). */
  private loginAsked = false;
  /** Paths printed in the output that were checked: are they files? */
  private readonly knownFiles = new Map<string, { file: boolean; at: number }>();
  /** A look-up of the Claude conversation shown now is due (see followClaude). */
  private claudeTimer: number | undefined;
  /** The terminal title without Claude's spinner, when the conversation was last looked up. */
  private claudeTopic = '';

  constructor(spec: LaunchSpec, host: PaneHost) {
    // A terminal that starts Claude gets its own conversation (kept when it is restored or restarted).
    this.spec = !spec.claudeId && isTrackableClaude(spec.command) ? { ...spec, claudeId: crypto.randomUUID(), claudeStarted: false } : spec;
    this.cwd = spec.cwd;
    this.host = host;

    this.header = paneHeader((action) => host.onHeaderAction(this, action));
    this.termEl = h('div', { class: 'pane-term' });
    this.el = h('div', { class: 'pane', dataset: { pane: this.id } }, this.header.el, this.termEl);
    this.el.addEventListener('mousedown', () => host.onFocus(this));
    this.termEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const mode = host.settings().rightClick;
      if (e.shiftKey || mode === 'menu') return host.onContextMenu(this, e);
      host.onFocus(this);
      // A program that reads the mouse (Claude Code, vim, tmux…) has already been sent this click and
      // handles it itself; Claude Code pastes on right-click, so pasting here too would paste twice.
      if (this.term.modes.mouseTrackingMode !== 'none') return;
      if (mode === 'copyPaste' && this.term.hasSelection()) void this.copySelection(true);
      else void this.paste();
    });
    this.termEl.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        e.stopPropagation();
        host.onShortcut(this, { action: e.deltaY < 0 ? 'fontUp' : 'fontDown' });
      },
      { capture: true, passive: false },
    );

    this.term = new Terminal({
      ...terminalOptions(host.settings(), host.windowsBuild),
      linkHandler: {
        activate: (e, text) => this.openLink(e, text),
        // For file:// links (shown in the Files pane); other schemes are ignored in openLink.
        allowNonHttpProtocols: true,
      },
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.search);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.term.loadAddon(new WebLinksAddon((e, uri) => this.openLink(e, uri)));
    this.term.registerLinkProvider({ provideLinks: (y, callback) => this.provideFileLinks(y, callback) });

    this.term.onData((d) => this.sendInput(d));
    this.term.onBinary((d) => {
      if (this.ptyId !== null) void api.writeBytes(this.ptyId, Array.from(d, (c) => c.charCodeAt(0) & 0xff));
    });
    this.term.onResize(({ cols, rows }) => this.schedulePtyResize(cols, rows));
    this.term.onTitleChange((t) => {
      this.title = this.isShellPathTitle(t) ? '' : t;
      this.updateHeader();
      host.onInfoChange(this);
      this.queueFollowClaude();
    });
    this.term.onBell(() => host.onBell(this));
    this.term.onSelectionChange(() => {
      if (host.settings().copyOnSelect && this.term.hasSelection()) void this.copySelection(false);
    });
    this.term.attachCustomKeyEventHandler((e) => this.handleKey(e));
    this.registerOscHandlers();

    this.resizeObserver = new ResizeObserver(() => this.queueFit());
    this.updateHeader();
  }

  get name(): string {
    return this.spec.name;
  }

  get color(): string {
    return this.spec.color;
  }

  get ended(): boolean {
    return this.state === 'exited' || this.state === 'error' || this.state === 'idle';
  }

  /** Saved with its current directory, so it reopens where it was. */
  snapshot(): SnapshotLeaf {
    return { pane: { ...this.spec, cwd: this.cwd, env: { ...this.spec.env } } };
  }

  /** SSH/Telnet connection, if this pane connects to a remote host. */
  get connection() {
    return this.spec.connection;
  }

  /** The current directory, or for a connection "ssh user@host". */
  get location(): string {
    return this.spec.connection ? connectionLabel(this.spec.connection) : this.cwd;
  }

  /** Console hosts default the title to the program's path, which is just noise. */
  private isShellPathTitle(title: string): boolean {
    const program = this.spec.connection ? `${this.spec.connection.kind}.exe` : this.shell?.path;
    const exe = program?.split(/[\\/]/).pop()?.toLowerCase();
    const t = title.trim().toLowerCase();
    return !!exe && (t === exe || t.endsWith(`\\${exe}`) || t.endsWith(`/${exe}`));
  }

  get isRunning(): boolean {
    return this.state === 'running' || this.state === 'starting';
  }

  /** Runs the Claude Code it was started with, which a restart resumes. */
  get isClaude(): boolean {
    return !!this.spec.claudeId && this.isRunning;
  }

  get runsInWsl(): boolean {
    return this.shell?.kind === 'wsl';
  }

  /** The Claude Code running in this terminal now (its version and whether it is working). */
  async claudeInfo(): Promise<ClaudeInfo | null> {
    const { claudeId } = this.spec;
    if (!claudeId || this.ptyId === null || this.state !== 'running') return null;
    return api.claudeInfo(this.ptyId, claudeId).catch(() => null);
  }

  /** The folder the Claude Code running here works in now, which can be a worktree the shell isn't in. */
  async claudeFolder(): Promise<string | null> {
    const { claudeId } = this.spec;
    if (!claudeId || this.ptyId === null || this.state !== 'running') return null;
    return api.claudeFolder(this.ptyId, claudeId).catch(() => null);
  }

  /** True when the shell has started a program that is still running, or a connection is open. */
  async hasRunningProgram(): Promise<boolean> {
    if (this.ptyId === null || this.state !== 'running') return false;
    if (this.spec.connection) return true;
    // If the check fails, assume a pane started with a command (e.g. claude) is busy.
    return api.hasChildren(this.ptyId).catch(() => this.spec.command.trim() !== '');
  }

  /** Must be called once the element is in the document. */
  mount(): void {
    if (this.opened || this.disposed) return;
    this.term.open(this.termEl);
    this.opened = true;
    this.term.textarea?.addEventListener('focus', () => this.host.onFocus(this));
    this.resizeObserver.observe(this.termEl);
    this.fitNow();
  }

  /** Shows a connection without connecting; Enter connects (used for restored tabs). */
  showIdle(): void {
    this.generation++;
    this.state = 'idle';
    this.term.write(`\x1b[90m[${connectionLabel(this.spec.connection!)}: press Enter to connect.]\x1b[0m\r\n`);
    this.updateHeader();
    this.host.onInfoChange(this);
  }

  async start(): Promise<void> {
    if (this.spec.connection) return this.connect();
    const gen = ++this.generation;
    this.state = 'starting';
    this.exitCode = null;
    this.progress = null;
    this.host.onInfoChange(this);

    const shell = this.host.resolveShell(this.spec.shellId);
    if (!shell) return this.fail('No shell found. Add one in Settings.');
    this.shell = shell;
    this.fitNow();

    const raw = this.spec.command.trim();
    const { claudeId } = this.spec;
    const command = raw && claudeId && isTrackableClaude(raw) ? claudeCommand(raw, claudeId, !!this.spec.claudeStarted, shell.kind) : raw;

    try {
      const id = await api.spawn(
        {
          shell,
          cwd: this.spec.cwd,
          command: command || null,
          env: this.spec.env,
          shellIntegration: this.host.settings().shellIntegration,
          cols: this.term.cols,
          rows: this.term.rows,
        },
        (msg) => this.onPtyMessage(gen, msg),
      );
      if (this.started(gen, id) && claudeId && !this.spec.claudeStarted) this.spec = { ...this.spec, claudeStarted: true };
    } catch (err) {
      if (gen === this.generation) this.fail(String(err));
    }
  }

  /**
   * Claude titles the terminal with the conversation's topic, which changes on `/resume`, so look the
   * conversation up then. The spinner in front changes all the time and doesn't count. Restart and
   * quitting look again, for switches that keep the title (`/clear`).
   */
  private queueFollowClaude(): void {
    const topic = this.title.replace(/^[^\p{L}\p{N}]+/u, '');
    if (!this.spec.claudeId || topic === this.claudeTopic) return;
    this.claudeTopic = topic;
    clearTimeout(this.claudeTimer);
    this.claudeTimer = window.setTimeout(() => void this.followClaude(), 1000);
  }

  /**
   * Keeps the conversation this terminal shows now, so it is the one that comes back. `/resume` and
   * `/clear` inside Claude switch to another conversation. Gives up after `limitMs`, if given.
   */
  async followClaude(limitMs?: number): Promise<void> {
    const { claudeId } = this.spec;
    const ptyId = this.ptyId;
    if (!claudeId || ptyId === null || this.state !== 'running') return;
    const lookup = api.claudeSession(ptyId, claudeId).catch(() => null);
    const now = limitMs === undefined ? await lookup : await Promise.race([lookup, new Promise<null>((r) => setTimeout(() => r(null), limitMs))]);
    if (ptyId !== this.ptyId || !isUuid(now) || now === this.spec.claudeId) return;
    this.spec = { ...this.spec, claudeId: now, claudeStarted: true };
    this.host.onInfoChange(this);
  }

  /** Starts ssh.exe / telnet.exe for the pane's connection. */
  private async connect(): Promise<void> {
    const conn = this.spec.connection!;
    if (conn.kind === 'ssh' && !conn.user && !this.loginAsked) return this.askLogin();
    const gen = ++this.generation;
    this.recentOutput = '';
    this.offerLegacy = false;
    this.state = 'starting';
    this.exitCode = null;
    this.progress = null;
    this.shell = null;
    this.host.onInfoChange(this);
    this.fitNow();
    try {
      const id = await api.spawn(
        {
          shell: null,
          connection: connectionRequest(conn),
          sshPath: this.host.settings().sshPath,
          cwd: this.spec.cwd || this.host.homeDir,
          command: null,
          env: this.spec.env,
          shellIntegration: false,
          cols: this.term.cols,
          rows: this.term.rows,
        },
        (msg) => this.onPtyMessage(gen, msg),
      );
      this.started(gen, id);
    } catch (err) {
      if (gen === this.generation) this.fail(String(err));
    }
  }

  /** Asks for the SSH user name in the terminal, like PuTTY. */
  private askLogin(): void {
    this.generation++;
    this.state = 'login';
    this.loginInput = '';
    this.term.write(`\x1b[90m[ssh ${connectionTarget(this.spec.connection!)}] Enter = ssh's default user (Windows or ~/.ssh/config), Esc = cancel\x1b[0m\r\nlogin as: `);
    this.updateHeader();
    this.host.onInfoChange(this);
  }

  private loginKeys(data: string): void {
    if (data === '\x1b' || data === '\x03') {
      this.state = 'idle';
      this.term.write('\r\n\x1b[90m[Cancelled. Press Enter to connect.]\x1b[0m\r\n');
      this.updateHeader();
      this.host.onInfoChange(this);
      return;
    }
    if (data.startsWith('\x1b')) return; // arrows and other keys
    for (const ch of data) {
      if (ch === '\r') return this.submitLogin();
      if (ch === '\x7f' || ch === '\b') {
        if (!this.loginInput) continue;
        this.loginInput = [...this.loginInput].slice(0, -1).join('');
        this.term.write('\b \b');
      } else if (ch >= ' ' && ch !== '\x7f') {
        this.loginInput += ch;
        this.term.write(ch);
      }
    }
  }

  private submitLogin(): void {
    const user = this.loginInput.trim();
    const conn = { ...this.spec.connection!, user };
    this.term.write('\r\n');
    const problem = user ? connectionError(conn) : null;
    if (problem) {
      this.loginInput = '';
      this.term.write(`\x1b[31m${problem}\x1b[0m\r\nlogin as: `);
      return;
    }
    this.loginAsked = true;
    // Kept for reconnects, duplicates and when the tab is reopened.
    if (user) this.spec = { ...this.spec, connection: conn };
    void this.connect();
  }

  /**
   * Takes over the started process `id`. Returns false (and ends the process) when the pane was
   * restarted or closed while it was starting.
   */
  private started(gen: number, id: number): boolean {
    if (gen !== this.generation || this.disposed) {
      void api.kill(id);
      return false;
    }
    // It may already have ended (a client that fails at once) before the spawn call returned.
    if (this.state === 'exited') return true;
    this.ptyId = id;
    if (this.state === 'starting') this.state = 'running';
    const queued = this.pendingInput.join('');
    this.pendingInput = [];
    if (queued) void api.write(id, queued);
    // The size may have changed while the process was starting.
    void api.resize(id, this.term.cols, this.term.rows);
    this.host.onInfoChange(this);
    return true;
  }

  /** Reconnects with old algorithms allowed, and keeps that for the pane's session. */
  allowLegacyAlgorithms(): void {
    const conn = this.spec.connection;
    if (!conn) return;
    this.spec = { ...this.spec, connection: { ...conn, legacyAlgorithms: true } };
    this.host.onConnectionChange(this);
    this.restart();
  }

  restart(): void {
    if (!this.spec.claudeId || this.state !== 'running') return this.restartNow();
    // Claude may have switched conversations since the last look: start again with the one it shows.
    // Not waiting long, as the first look in WSL has to ask WSL.
    void this.followClaude(1000).finally(() => this.restartNow());
  }

  private restartNow(): void {
    if (this.disposed) return;
    if (this.ptyId !== null) void api.kill(this.ptyId);
    this.ptyId = null;
    this.pendingInput = [];
    this.term.write('\r\n');
    void this.start();
  }

  /** Restarts in the current directory with another shell (the startup command runs again). */
  switchShell(shellId: string): void {
    this.spec = { ...this.spec, shellId, cwd: this.cwd };
    this.restart();
  }

  private fail(message: string): void {
    this.state = 'error';
    this.term.write(`\r\n\x1b[31m${message}\x1b[0m\r\n\x1b[90mPress Enter to retry.\x1b[0m\r\n`);
    this.host.onInfoChange(this);
  }

  private onPtyMessage(gen: number, msg: PtyMessage): void {
    if (gen !== this.generation || this.disposed) return;
    if (typeof msg === 'string') {
      this.term.write(msg);
      if (this.spec.connection) this.recentOutput = (this.recentOutput + msg).slice(-4000);
      this.lastOutput = performance.now();
      this.host.onOutput(this);
      return;
    }
    this.ptyId = null;
    this.state = 'exited';
    this.exitCode = msg.exit;
    this.progress = null;
    const code = msg.exit === null ? 'unknown' : String(msg.exit);
    const conn = this.spec.connection;
    this.offerLegacy = conn?.kind === 'ssh' && !conn.legacyAlgorithms && needsLegacyAlgorithms(this.recentOutput);
    this.term.write(
      this.offerLegacy
        ? `\r\n\x1b[33m[This server only offers old algorithms. Press A to reconnect allowing them for this host (weaker, e.g. ssh-rsa with SHA-1), or Enter to retry.]\x1b[0m\r\n`
        : conn
          ? `\r\n\x1b[90m[Connection closed (exit code ${code}). Press Enter to reconnect.]\x1b[0m\r\n`
          : `\r\n\x1b[90m[Process exited with code ${code}. Press Enter to restart.]\x1b[0m\r\n`,
    );
    this.updateHeader();
    this.host.onInfoChange(this);
    this.host.onExit(this, msg.exit);
  }

  sendInput(data: string): void {
    if (this.disposed) return;
    if (this.state === 'login') return this.loginKeys(data);
    if (this.state === 'exited' || this.state === 'error' || this.state === 'idle') {
      if (data === '\r') this.restart();
      else if (this.offerLegacy && (data === 'a' || data === 'A')) this.allowLegacyAlgorithms();
      return;
    }
    this.lastInput = performance.now();
    if (this.ptyId === null) this.pendingInput.push(data);
    else void api.write(this.ptyId, data);
  }

  private handleKey(e: KeyboardEvent): boolean {
    if (e.type !== 'keydown') return true;
    const match = matchKey(e);
    if (match && this.host.onShortcut(this, match)) {
      e.preventDefault();
      e.stopPropagation();
      return false;
    }
    const onlyCtrl = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
    if (onlyCtrl && e.code === 'KeyC' && this.term.hasSelection()) {
      e.preventDefault();
      void this.copySelection(true);
      return false;
    }
    if (onlyCtrl && e.code === 'KeyV') {
      e.preventDefault();
      void this.paste();
      return false;
    }
    if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && this.host.settings().shiftEnterNewline) {
      e.preventDefault();
      this.sendInput('\x1b\r');
      return false;
    }
    if (e.key === 'Escape' && this.searchBox) {
      this.closeSearch();
      return false;
    }
    return true;
  }

  async copySelection(clear: boolean): Promise<void> {
    const text = this.term.getSelection();
    if (!text) return;
    await api.clipboardWrite(text).catch(() => undefined);
    if (clear) this.term.clearSelection();
  }

  /**
   * Pastes clipboard text. When the clipboard holds no text (e.g. a
   * screenshot) the raw Ctrl+V is forwarded so programs like Claude Code can
   * read the image from the clipboard themselves.
   */
  async paste(): Promise<void> {
    const text = await api.clipboardRead().catch(() => '');
    if (text) this.term.paste(text);
    else this.sendInput('\x16');
    this.term.focus();
  }

  private openLink(e: MouseEvent, uri: string): void {
    if (!e.ctrlKey) return;
    // A program that tracks the mouse (Claude Code's fullscreen view, for one)
    // gets this click too and opens the link itself; opening it here as well
    // would open it twice. Shift keeps the click from the program.
    if (this.term.modes.mouseTrackingMode !== 'none' && !e.shiftKey) return;
    const file = fileUriPath(uri);
    if (file) this.host.onOpenFile(this, file, null);
    else if (/^https?:\/\//i.test(uri)) void api.openUrl(uri).catch(() => undefined);
  }

  /**
   * Paths of files in a line of output (`src/app.ts:42`, `C:\…\Program.cs(12,5)`) as links that open
   * in the Files pane. Only paths that are files on this computer become links.
   */
  private provideFileLinks(y: number, callback: (links: ILink[] | undefined) => void): void {
    const line = this.spec.connection ? undefined : this.term.buffer.active.getLine(y - 1);
    if (!line) return callback(undefined);
    const text = line.translateToString(true);
    const found = findPathLinks(text).flatMap((link) => {
      const path = resolvePath(link.path, this.cwd);
      return path ? [{ link, path }] : [];
    });
    if (!found.length) return callback(undefined);
    const now = performance.now();
    const unknown = [...new Set(found.map((f) => f.path))].filter((p) => now - (this.knownFiles.get(p)?.at ?? -Infinity) > FILE_CHECK_MS);
    const done = () => {
      const cells = cellsOf(line);
      const links = found
        .filter((f) => this.knownFiles.get(f.path)?.file)
        .map(({ link, path }): ILink => ({
          range: { start: { x: (cells[link.start] ?? link.start) + 1, y }, end: { x: (cells[link.end - 1] ?? link.end - 1) + 1, y } },
          text: text.slice(link.start, link.end),
          decorations: { pointerCursor: true, underline: true },
          activate: (e) => {
            if (e.ctrlKey) this.host.onOpenFile(this, path, link.line);
          },
        }));
      callback(links.length ? links : undefined);
    };
    if (!unknown.length) return done();
    api.filesExist(unknown).then(
      (files) => {
        unknown.forEach((p, i) => this.knownFiles.set(p, { file: !!files[i], at: performance.now() }));
        if (this.knownFiles.size > 500) this.knownFiles.clear();
        done();
      },
      () => callback(undefined),
    );
  }

  private registerOscHandlers(): void {
    const setCwd = (path: string) => {
      // A remote shell's folder means nothing on this machine.
      if (this.spec.connection || !isWindowsPath(path) || path === this.cwd) return;
      this.cwd = path;
      this.host.onInfoChange(this);
    };
    const handle = (r: ReturnType<typeof parseOsc9>) => {
      if (!r) return;
      if (r.kind === 'cwd') setCwd(r.path);
      else if (r.kind === 'notify') this.host.onNotify(this, r.title, r.body);
      else if (r.kind === 'progress') {
        this.progress = r.state === 0 ? null : { state: r.state, value: r.value };
        this.updateHeader();
        this.host.onInfoChange(this);
      }
    };
    this.term.parser.registerOscHandler(7, (data) => {
      const p = parseOsc7(data);
      if (p) setCwd(p);
      return true;
    });
    this.term.parser.registerOscHandler(9, (data) => {
      handle(parseOsc9(data));
      return true;
    });
    this.term.parser.registerOscHandler(777, (data) => {
      handle(parseOsc777(data));
      return true;
    });
  }

  /** Name and colour of the session the terminal is in now (it follows `cd`); null = its own. */
  private identity: { name: string; color: string } | null = null;

  setIdentity(name: string, color: string): void {
    if (this.identity?.name === name && this.identity.color === color) return;
    this.identity = { name, color };
    this.updateHeader();
  }

  private updateHeader(): void {
    const name = this.identity?.name ?? this.spec.name;
    this.header.name.textContent = name;
    this.header.title.textContent = this.title && this.title !== name ? this.title : '';
    this.el.style.setProperty('--session-color', (this.identity?.color ?? this.spec.color) || 'transparent');
    this.el.classList.toggle('exited', this.ended);
    this.header.dot.className = `pane-dot${this.progress ? ' busy' : ''}`;
  }

  rename(name: string): void {
    this.spec = { ...this.spec, name };
    this.updateHeader();
    this.host.onInfoChange(this);
  }

  queueFit(): void {
    if (this.fitQueued) return;
    this.fitQueued = true;
    requestAnimationFrame(() => {
      this.fitQueued = false;
      this.fitNow();
    });
  }

  fitNow(): void {
    if (!this.opened || this.disposed) return;
    if (this.termEl.offsetWidth < 10 || this.termEl.offsetHeight < 10) return;
    const dims = this.fit.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
    const cols = Math.max(2, dims.cols);
    const rows = Math.max(1, dims.rows);
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
  }

  private schedulePtyResize(cols: number, rows: number): void {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => {
      if (this.ptyId !== null) void api.resize(this.ptyId, cols, rows).catch(() => undefined);
    }, 40);
  }

  focus(): void {
    this.term.focus();
  }

  setActive(active: boolean): void {
    this.el.classList.toggle('active', active);
  }

  setZoomed(zoomed: boolean): void {
    this.header.setZoomed(zoomed);
  }

  /** GPU rendering. Contexts are limited, so the workspace turns this on and off. */
  get hasGpu(): boolean {
    return this.webgl !== null;
  }

  enableGpu(): void {
    if (this.webgl || !this.opened || this.disposed || !this.host.settings().gpuAcceleration) return;
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => this.disableGpu());
      this.term.loadAddon(addon);
      this.webgl = addon;
    } catch {
      this.webgl = null;
    }
  }

  disableGpu(): void {
    if (!this.webgl) return;
    try {
      this.webgl.dispose();
    } catch {
      // already gone
    }
    this.webgl = null;
  }

  applySettings(s: Settings): void {
    const o = terminalOptions(s, this.host.windowsBuild);
    this.term.options.fontFamily = o.fontFamily;
    this.term.options.fontSize = o.fontSize;
    this.term.options.lineHeight = o.lineHeight;
    this.term.options.cursorStyle = o.cursorStyle;
    this.term.options.cursorBlink = o.cursorBlink;
    this.term.options.scrollback = o.scrollback;
    this.term.options.theme = o.theme;
    if (!s.gpuAcceleration) this.disableGpu();
    this.queueFit();
  }

  // ---- search ---------------------------------------------------------

  openSearch(): void {
    if (this.searchBox) {
      this.searchBox.querySelector('input')?.select();
      return;
    }
    const input = h('input', { class: 'input small', placeholder: 'Find', spellcheck: false });
    const count = h('span', { class: 'search-count' });
    let caseSensitive = false;
    let regex = false;
    const decorations = {
      matchBackground: '#5a4a1a',
      activeMatchBackground: '#c07a00',
      matchOverviewRuler: '#a08030',
      activeMatchColorOverviewRuler: '#ffb000',
    };
    const opts = () => ({ caseSensitive, regex, decorations });
    const next = () => this.search.findNext(input.value, opts());
    const prev = () => this.search.findPrevious(input.value, opts());
    const toggle = (label: string, title: string, set: (v: boolean) => void) => {
      const b = h('button', { class: 'toggle-btn', title }, label);
      b.addEventListener('click', () => {
        const on = !b.classList.contains('on');
        b.classList.toggle('on', on);
        set(on);
        next();
        input.focus();
      });
      return b;
    };
    const sub = this.search.onDidChangeResults(({ resultIndex, resultCount }) => {
      count.textContent = input.value ? (resultCount ? `${resultIndex + 1}/${resultCount}` : 'No results') : '';
    });
    input.addEventListener('input', () => {
      if (input.value) next();
      else {
        this.search.clearDecorations();
        count.textContent = '';
      }
    });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) prev();
        else next();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.closeSearch();
      }
    });
    this.searchBox = h(
      'div',
      { class: 'search-box' },
      h('span', { class: 'search-icon', html: icons.search }),
      input,
      count,
      toggle('Aa', 'Match case', (v) => (caseSensitive = v)),
      toggle('.*', 'Regular expression', (v) => (regex = v)),
      h('button', { class: 'icon-btn small', title: 'Previous (Shift+Enter)', html: icons.chevronDown, style: 'transform:rotate(180deg)', onclick: prev }),
      h('button', { class: 'icon-btn small', title: 'Next (Enter)', html: icons.chevronDown, onclick: next }),
      h('button', { class: 'icon-btn small', title: 'Close (Esc)', html: icons.x, onclick: () => this.closeSearch() }),
    );
    (this.searchBox as any)._dispose = () => sub.dispose();
    const sel = this.term.getSelection();
    if (sel && !sel.includes('\n')) input.value = sel;
    this.el.append(this.searchBox);
    input.focus();
    input.select();
    if (input.value) next();
  }

  closeSearch(): void {
    if (!this.searchBox) return;
    (this.searchBox as any)._dispose?.();
    this.searchBox.remove();
    this.searchBox = null;
    this.search.clearDecorations();
    this.term.focus();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    clearTimeout(this.resizeTimer);
    clearTimeout(this.claudeTimer);
    this.resizeObserver.disconnect();
    if (this.ptyId !== null) void api.kill(this.ptyId);
    this.ptyId = null;
    this.disableGpu();
    this.term.dispose();
    this.el.remove();
  }
}
