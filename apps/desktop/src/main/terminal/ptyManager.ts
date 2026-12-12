import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions } from 'node-pty';
import type { WebContents } from 'electron';

import { createLogger } from '../logger.js';
import {
  resolveShellForCreate,
  type ShellId,
  type ResolvedShell,
} from './shellResolver.js';
import { defaultPtySpawn, releaseWindowsPtyOnExit, type PtySpawnFn } from './ptyFactory.js';

const log = createLogger('terminal/pty-manager');

const TERMINAL_NAME = 'xterm-256color';
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const OUTPUT_BYTES = 256 * 1024;
const SETTLED_OUTPUT_BYTES = 16 * 1024;
const OUTPUT_CHUNKS = 256;
const READ_BYTES = 64 * 1024;

export interface PtyOwner {
  isDestroyed(): boolean;
  once(event: 'destroyed', listener: () => void): unknown;
}

const ENV_KEYS_TO_STRIP: readonly string[] = [
  'TERMINFO',
  'TERMINFO_DIRS',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TERM_SESSION_ID',
  'LC_TERMINAL',
  'LC_TERMINAL_VERSION',
  'ITERM_PROFILE',
  'ITERM_SESSION_ID',
  'ITERM_SHELL_INTEGRATION_INSTALLED',
  'VSCODE_INJECTION',
  'VSCODE_PID',
  'VSCODE_GIT_IPC_HANDLE',
  'VSCODE_GIT_ASKPASS_NODE',
  'VSCODE_GIT_ASKPASS_EXTRA_ARGS',
  'VSCODE_GIT_ASKPASS_MAIN',
  'VSCODE_IPC_HOOK_CLI',
  'VSCODE_NLS_CONFIG',
  'VSCODE_CWD',
  'GIT_ASKPASS',
];

export interface CreateOptions<Owner extends PtyOwner = WebContents> {
  id: string;
  cwd: string;
  cols?: number;
  rows?: number;
  shellPref?: ShellId | null;
  owner: Owner;
  env?: Record<string, string | undefined>;
  inheritEnv?: boolean;
  program?: { command: string; args: string[] };
  retainOutput?: boolean;
}

export interface CreateResult {
  shellId: Exclude<ShellId, 'auto'> | 'program';
  shellDisplayName: string;
  pid: number;
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
}

export interface DataPayload {
  id: string;
  chunk: string;
  generation?: string;
  sequence?: number;
}

export interface ExitPayload {
  id: string;
  exit: ExitInfo;
  generation?: string;
}

export interface PtyEventSink<Owner extends PtyOwner = WebContents> {
  emitData: (target: Owner, payload: DataPayload) => void;
  emitExit: (target: Owner, payload: ExitPayload) => void;
}

interface OutputChunk { sequence: number; data: string }

export interface PtySnapshot extends CreateResult {
  id: string;
  generation: string;
  cwd: string;
  cols: number;
  rows: number;
  startedAt: number;
  status: 'running' | 'stopping' | 'exited';
  exit: ExitInfo | null;
}

export interface PtyOutput {
  generation: string;
  chunks: OutputChunk[];
  cursor: number;
  hasMore: boolean;
  resetRequired: boolean;
  exit: ExitInfo | null;
  session?: CreateResult & { cols: number; rows: number };
}

interface PtySession<Owner extends PtyOwner> {
  id: string;
  pty: IPty;
  resolved: Omit<ResolvedShell, 'id'> & { id: CreateResult['shellId'] };
  cwd: string;
  cols: number;
  rows: number;
  shellPref: ShellId | null;
  exit: ExitInfo | null;
  owner: Owner;
  env?: CreateOptions['env'];
  inheritEnv?: boolean;
  program?: CreateOptions['program'];
  retainOutput?: boolean;
  active: boolean;
  stopping: boolean;
  killed: boolean;
  generation: string;
  startedAt: number;
  output: OutputChunk[];
  outputBytes: number;
  sequence: number;
  pendingInput: string;
  flushScheduled: boolean;
  dataDisposer: { dispose(): void };
  exitDisposer: { dispose(): void };
  decoder: StringDecoder;
}

export interface PtyManagerDeps<Owner extends PtyOwner = WebContents> {
  spawn?: PtySpawnFn;
  sink: PtyEventSink<Owner>;
  platform?: NodeJS.Platform;
  resolveFallbackOwner?: (deadOwner: Owner) => Owner | null;
}

export class PtyManager<Owner extends PtyOwner = WebContents> {
  private readonly sessions = new Map<string, PtySession<Owner>>();
  private readonly trackedOwners = new WeakSet<Owner>();
  private readonly spawnFn: PtySpawnFn;
  private readonly sink: PtyEventSink<Owner>;
  private readonly platform: NodeJS.Platform;
  private readonly resolveFallbackOwner?: (deadOwner: Owner) => Owner | null;

  constructor(deps: PtyManagerDeps<Owner>) {
    this.spawnFn = deps.spawn ?? defaultPtySpawn;
    this.sink = deps.sink;
    this.platform = deps.platform ?? process.platform;
    this.resolveFallbackOwner = deps.resolveFallbackOwner;
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  isOwned(id: string, owner: Owner): boolean {
    return this.sessions.get(id)?.owner === owner;
  }

  list(owner?: Owner): PtySnapshot[] {
    return [...this.sessions.values()].filter(session => owner === undefined || session.owner === owner).map(session => ({
      id: session.id, generation: session.generation, pid: session.pty.pid, cwd: session.cwd,
      shellId: session.resolved.id, shellDisplayName: session.resolved.displayName,
      cols: session.cols, rows: session.rows, startedAt: session.startedAt,
      status: session.exit ? 'exited' : session.stopping ? 'stopping' : 'running',
      exit: session.exit ? { ...session.exit } : null,
    }));
  }

  read(id: string, cursor = 0, generation?: string, includeSession = false): PtyOutput {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('invalid terminal cursor');
    const session = this.sessions.get(id);
    if (!session) throw new Error(`terminal session not found: ${id}`);
    const oldest = session.output[0]?.sequence ?? session.sequence + 1;
    const resetRequired = (generation !== undefined && generation !== session.generation) || cursor < oldest - 1 || cursor > session.sequence;
    let next = resetRequired ? oldest - 1 : cursor;
    let bytes = 0;
    const chunks: OutputChunk[] = [];
    for (const chunk of session.output) {
      if (chunk.sequence <= next) continue;
      const size = Buffer.byteLength(chunk.data);
      if (bytes + size > READ_BYTES) break;
      chunks.push({ ...chunk }); bytes += size; next = chunk.sequence;
    }
    return { generation: session.generation, chunks, cursor: next, hasMore: next < session.sequence,
      resetRequired, exit: session.exit ? { ...session.exit } : null,
      ...(includeSession ? { session: {
        shellId: session.resolved.id, shellDisplayName: session.resolved.displayName, pid: session.pty.pid,
        cols: session.cols, rows: session.rows,
      } } : {}),
    };
  }

  stop(id: string): void {
    const session = this.sessions.get(id);
    if (!session || session.exit || session.stopping) return;
    session.stopping = true; session.pendingInput = '';
    try {
      if (this.platform === 'win32') session.pty.kill();
      else session.pty.kill('SIGKILL');
      session.killed = true;
      if (this.platform === 'win32') {
        try {
          releaseWindowsConPtyResources(session.pty, false);
        } catch (err) {
          log.warn('windows conpty cleanup failed on stop', {
            safe: { id },
            sensitive: { error: err },
          });
        }
      }
    } catch (error) { session.stopping = false; throw error; }
  }

  create(opts: CreateOptions<Owner>): CreateResult {
    const existing = this.sessions.get(opts.id);
    if (existing) {
      if (existing.exit) {
        throw new Error(`terminal session already exists (exited): ${opts.id}`);
      }
      existing.owner = opts.owner;
      this.trackOwner(opts.owner);
      log.info('pty attached (already exists)', {
        safe: {
          id: opts.id,
          shellId: existing.resolved.id,
          shellDisplayName: existing.resolved.displayName,
          pid: existing.pty.pid,
        },
      });
      return {
        shellId: existing.resolved.id,
        shellDisplayName: existing.resolved.displayName,
        pid: existing.pty.pid,
      };
    }
    const session = this.spawnSession(opts);
    this.sessions.set(opts.id, session);
    this.trackOwner(opts.owner);
    log.info('pty created', {
      safe: {
        id: opts.id,
        shellId: session.resolved.id,
        shellDisplayName: session.resolved.displayName,
        cols: session.cols,
        rows: session.rows,
        pid: session.pty.pid,
      },
    });
    return {
      shellId: session.resolved.id,
      shellDisplayName: session.resolved.displayName,
      pid: session.pty.pid,
    };
  }

  write(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (!session || session.exit || session.stopping) return;
    session.pendingInput += data;
    if (session.flushScheduled) return;
    session.flushScheduled = true;
    queueMicrotask(() => this.flushPendingInput(id));
  }

  private flushPendingInput(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.flushScheduled = false;
    if (session.exit || session.stopping || session.pendingInput.length === 0) return;
    const chunk = session.pendingInput;
    session.pendingInput = '';
    try {
      session.pty.write(chunk);
    } catch (err) {
      log.warn('pty write failed', {
        safe: { id, length: chunk.length },
        sensitive: { error: err },
      });
    }
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    if (!session || session.exit) return;
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return;
    if (session.cols === cols && session.rows === rows) return;
    try {
      session.pty.resize(cols, rows);
      session.cols = cols;
      session.rows = rows;
    } catch (err) {
      log.warn('pty resize failed', {
        safe: { id, cols, rows },
        sensitive: { error: err },
      });
    }
  }

  dispose(id: string, generation?: string): void {
    const session = this.sessions.get(id);
    if (!session || (generation !== undefined && session.generation !== generation)) return;
    this.sessions.delete(id);
    session.active = false;
    try {
      session.dataDisposer.dispose();
      session.exitDisposer.dispose();
    } catch {
    }
    if (!session.killed && (!session.exit || this.platform === 'win32') && !session.stopping) {
      session.killed = true;
      try {
        if (session.exit && this.platform === 'win32') {
          releaseWindowsConPtyResources(session.pty, true);
        } else {
          session.pty.kill();
          if (this.platform === 'win32') {
            releaseWindowsConPtyResources(session.pty, false);
          }
        }
      } catch (err) {
        log.warn('pty kill failed on dispose', {
          safe: { id },
          sensitive: { error: err },
        });
      }
    } else if (this.platform === 'win32') {
      try {
        releaseWindowsConPtyResources(session.pty, false);
      } catch (err) {
        log.warn('windows conpty cleanup failed on dispose', {
          safe: { id },
          sensitive: { error: err },
        });
      }
    }
    log.info('pty disposed', { safe: { id, alreadyExited: session.exit != null } });
  }

  restart(id: string, owner: Owner): CreateResult {
    const old = this.sessions.get(id);
    if (!old) throw new Error(`terminal session not found: ${id}`);
    if (!old.exit) throw new Error(`terminal session still running: ${id}`);
    this.dispose(id);
    return this.create({
      id,
      cwd: old.cwd,
      cols: old.cols,
      rows: old.rows,
      shellPref: old.shellPref,
      env: old.env,
      inheritEnv: old.inheritEnv,
      program: old.program,
      retainOutput: old.retainOutput,
      owner,
    });
  }

  disposeOwner(owner: Owner): void {
    for (const [id, session] of this.sessions) {
      if (session.owner === owner) this.dispose(id);
    }
  }

  __debugListSessions(): Array<{
    id: string;
    exit: ExitInfo | null;
    shellId: string;
    shellPref: ShellId | null;
    cols: number;
    rows: number;
  }> {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      exit: s.exit,
      shellId: s.resolved.id,
      shellPref: s.shellPref,
      cols: s.cols,
      rows: s.rows,
    }));
  }

  private spawnSession(opts: CreateOptions<Owner>): PtySession<Owner> {
    const cols = opts.cols && opts.cols > 0 ? opts.cols : DEFAULT_COLS;
    const rows = opts.rows && opts.rows > 0 ? opts.rows : DEFAULT_ROWS;
    const program = opts.program ? { command: opts.program.command, args: [...opts.program.args] } : undefined;
    const resolved = program ? { id: 'program' as const, ...program, displayName: 'Program' }
      : resolveShellForCreate(opts.shellPref ?? null);

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.inheritEnv === false ? {} : process.env)) {
      if (typeof v === 'string') env[k] = v;
    }
    ensureMacTerminalUtf8Locale(env, this.platform);
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (typeof v === 'string') env[k] = v;
        else if (v === undefined) delete env[k];
      }
    }
    for (const k of ENV_KEYS_TO_STRIP) delete env[k];
    env.TERM = TERMINAL_NAME;

    const spawnOpts: IPtyForkOptions | IWindowsPtyForkOptions = {
      name: TERMINAL_NAME,
      cols,
      rows,
      cwd: opts.cwd,
      env,
      encoding: 'utf8',
    };

    const pty = this.spawnFn(resolved.command, resolved.args, spawnOpts);
    if (this.platform === 'win32') releaseWindowsPtyOnExit(pty);
    const session: PtySession<Owner> = {
      id: opts.id,
      pty,
      resolved,
      cwd: opts.cwd,
      cols,
      rows,
      shellPref: opts.shellPref ?? null,
      exit: null,
      owner: opts.owner,
      env: opts.env ? { ...opts.env } : undefined,
      inheritEnv: opts.inheritEnv,
      program,
      retainOutput: opts.retainOutput,
      active: true,
      stopping: false,
      killed: false,
      generation: opts.retainOutput ? randomUUID() : '',
      startedAt: Date.now(),
      output: [],
      outputBytes: 0,
      sequence: 0,
      pendingInput: '',
      flushScheduled: false,
      decoder: new StringDecoder('utf8'),
      dataDisposer: { dispose() {} },
      exitDisposer: { dispose() {} },
    };

    const emitData = (chunk: string, sequence?: number) => {
      if (!session.active) return;
      if (!session.owner.isDestroyed()) {
        this.sink.emitData(session.owner, { id: session.id, chunk,
          ...(sequence !== undefined ? { generation: session.generation, sequence } : {}),
        });
      }
    };
    session.dataDisposer = pty.onData(opts.retainOutput ? (chunk: string) => {
      if (!session.active) return;
      for (let start = 0; start < chunk.length;) {
        let end = Math.min(chunk.length, start + 4 * 1024);
        if (end < chunk.length && /[\uD800-\uDBFF]/.test(chunk[end - 1])) end--;
        const data = chunk.slice(start, end); start = end;
        session.output.push({ sequence: ++session.sequence, data });
        session.outputBytes += Buffer.byteLength(data);
        while (session.outputBytes > OUTPUT_BYTES || session.output.length > OUTPUT_CHUNKS) {
          session.outputBytes -= Buffer.byteLength(session.output.shift()!.data);
        }
        emitData(data, session.sequence);
      }
    } : (chunk: string) => emitData(chunk));

    session.exitDisposer = pty.onExit(({ exitCode, signal }) => {
      if (!session.active || session.exit) return;
      const exitInfo: ExitInfo = {
        code: typeof exitCode === 'number' ? exitCode : null,
        signal: signal != null ? String(signal) : null,
      };
      session.exit = exitInfo;
      if (session.retainOutput) {
        while (session.outputBytes > SETTLED_OUTPUT_BYTES) {
          session.outputBytes -= Buffer.byteLength(session.output.shift()!.data);
        }
      }
      session.pendingInput = '';
      log.info('pty exit', {
        safe: { id: session.id, code: exitInfo.code, signal: exitInfo.signal },
      });
      if (this.platform === 'win32' && (!session.killed || isWindowsTerminalPendingReady(session.pty))) {
        session.killed = true;
        try {
          session.exitDisposer.dispose();
        } catch {
        }
        try {
          releaseWindowsConPtyResources(session.pty, true);
        } catch (err) {
          log.warn('pty kill failed on windows exit', {
            safe: { id: session.id },
            sensitive: { error: err },
          });
        }
      }
      if (!session.owner.isDestroyed()) {
        this.sink.emitExit(session.owner, { id: session.id, exit: exitInfo,
          ...(session.retainOutput ? { generation: session.generation } : {}),
        });
      }
    });

    return session;
  }

  private trackOwner(owner: Owner): void {
    if (this.trackedOwners.has(owner)) return;
    this.trackedOwners.add(owner);
    owner.once('destroyed', () => {
      this.handleOwnerDestroyed(owner);
    });
  }

  private handleOwnerDestroyed(owner: Owner): void {
    const fallback = this.resolveFallbackOwner?.(owner) ?? null;
    if (!fallback || fallback === owner || fallback.isDestroyed()) {
      this.disposeOwner(owner);
      return;
    }
    let transferred = 0;
    for (const session of this.sessions.values()) {
      if (session.owner !== owner) continue;
      session.owner = fallback;
      transferred += 1;
    }
    if (transferred > 0) {
      this.trackOwner(fallback);
      log.info('pty sessions transferred to fallback owner on webContents destroy', {
        safe: { count: transferred },
      });
    }
  }
}

interface WindowsPtySocketLike {
  destroyed?: boolean;
  destroy?: () => void;
  once?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
  removeListener?: (event: string, listener: () => void) => unknown;
}

interface WindowsPtyAgentLike {
  _inSocket?: WindowsPtySocketLike;
  _outSocket?: WindowsPtySocketLike;
  _ptyNative?: { kill?: (pty: unknown, useConptyDll?: unknown) => void };
  _pty?: unknown;
  _useConptyDll?: unknown;
  _conoutSocketWorker?: { dispose?: () => void };
}

interface WindowsTerminalLike {
  _agent?: WindowsPtyAgentLike;
  _socket?: WindowsPtySocketLike;
  _isReady?: boolean;
  _deferNoArgs?: (fn: () => void) => void;
  _deferreds?: Array<{ run: () => void }>;
}

const releasedWindowsPtys = new WeakSet<IPty>();
const scheduledWindowsPtys = new WeakSet<IPty>();

function getWindowsTerminal(pty: IPty): WindowsTerminalLike {
  return pty as unknown as WindowsTerminalLike;
}

function getWindowsPtyAgent(pty: IPty): WindowsPtyAgentLike | null {
  const candidate = Reflect.get(pty, '_agent');
  if (!candidate || typeof candidate !== 'object') return null;
  return candidate as WindowsPtyAgentLike;
}

function isWindowsTerminalPendingReady(pty: IPty): boolean {
  return getWindowsTerminal(pty)._isReady === false;
}

function destroyWindowsInSocket(agent: WindowsPtyAgentLike): void {
  if (agent._inSocket && !agent._inSocket.destroyed) {
    agent._inSocket.destroy?.();
  }
}

function closeWindowsPseudoConsole(pty: IPty, agent: WindowsPtyAgentLike): void {
  if (typeof agent._ptyNative?.kill === 'function' && agent._pty !== undefined) {
    agent._ptyNative.kill(agent._pty, agent._useConptyDll);
    agent._conoutSocketWorker?.dispose?.();
    return;
  }
  pty.kill();
}

function scheduleDeferredWindowsRelease(pty: IPty, agent: WindowsPtyAgentLike): void {
  if (scheduledWindowsPtys.has(pty) || releasedWindowsPtys.has(pty)) return;
  const terminal = getWindowsTerminal(pty);
  const outSocket = agent._outSocket ?? terminal._socket;
  if (outSocket?.destroyed) {
    releasedWindowsPtys.add(pty);
    destroyWindowsInSocket(agent);
    closeWindowsPseudoConsole(pty, agent);
    return;
  }
  const hasDeferHook = typeof terminal._deferNoArgs === 'function' || Array.isArray(terminal._deferreds);
  const hasCloseHook = typeof outSocket?.once === 'function';
  if (!hasDeferHook && !hasCloseHook) {
    releasedWindowsPtys.add(pty);
    destroyWindowsInSocket(agent);
    return;
  }
  scheduledWindowsPtys.add(pty);
  const detachClose = () => {
    if (!outSocket) return;
    if (typeof outSocket.off === 'function') outSocket.off('close', onSocketClose);
    else if (typeof outSocket.removeListener === 'function') outSocket.removeListener('close', onSocketClose);
  };
  const onDeferredReady = () => {
    detachClose();
    if (releasedWindowsPtys.has(pty)) return;
    releasedWindowsPtys.add(pty);
    try {
      destroyWindowsInSocket(agent);
    } catch (err) {
      log.warn('windows conpty deferred cleanup failed', {
        safe: {},
        sensitive: { error: err },
      });
    }
  };
  const onSocketClose = () => {
    if (releasedWindowsPtys.has(pty)) return;
    releasedWindowsPtys.add(pty);
    try {
      destroyWindowsInSocket(agent);
      if (isWindowsTerminalPendingReady(pty)) {
        closeWindowsPseudoConsole(pty, agent);
      }
    } catch (err) {
      log.warn('windows conpty close cleanup failed', {
        safe: {},
        sensitive: { error: err },
      });
    }
  };
  if (hasCloseHook) {
    outSocket!.once!('close', onSocketClose);
  }
  if (typeof terminal._deferNoArgs === 'function') {
    terminal._deferNoArgs(onDeferredReady);
  } else if (Array.isArray(terminal._deferreds)) {
    terminal._deferreds.push({ run: onDeferredReady });
  }
}

function releaseWindowsConPtyResources(pty: IPty, closePseudoConsole: boolean): void {
  if (releasedWindowsPtys.has(pty)) return;
  const agent = getWindowsPtyAgent(pty);
  if (!agent) {
    if (closePseudoConsole) {
      releasedWindowsPtys.add(pty);
      pty.kill();
    }
    return;
  }
  if (!closePseudoConsole && isWindowsTerminalPendingReady(pty)) {
    scheduleDeferredWindowsRelease(pty, agent);
    return;
  }
  releasedWindowsPtys.add(pty);
  destroyWindowsInSocket(agent);
  if (!closePseudoConsole) return;
  closeWindowsPseudoConsole(pty, agent);
}

export function ensureMacTerminalUtf8Locale(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): void {
  if (platform !== 'darwin' || env.LC_ALL?.trim()) return;

  const charLocale = env.LC_CTYPE?.trim() || env.LANG?.trim() || 'C';
  const normalized = charLocale.toUpperCase();
  if (normalized !== 'C' && normalized !== 'POSIX') return;

  env.LC_CTYPE = 'UTF-8';
}
