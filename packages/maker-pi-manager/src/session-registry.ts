import { spawn, ChildProcessWithoutNullStreams, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { makeServerError } from './server.js';
import type { PiListEntry } from './protocol.js';

export interface PiSessionState {
  sessionId: string;
  child: ChildProcess;
  pid: number;
  sockPath: string;
  envHash: string;
  envFile: string;
  lastActivity: number;
  lastActivityMono: bigint;
  attachedSocket: net.Socket | null;
  server: net.Server;
  startedAt: number;
  dying: boolean;
  deathPromise: Promise<void>;
}

export interface PiSessionRegistryOptions {
  sockDir: string;
  envDir: string;
  idleTimeoutMs?: number;
  onSessionClosed?: (sessionId: string, reason: 'completed' | 'killed' | 'idle_timeout' | 'error', detail?: string) => void;
  logger?: Pick<Console, 'debug' | 'info' | 'warn' | 'error'>;
}

const SOCK_EXT = '.pi.sock';
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
function sockFileName(sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
  return `pi-${digest}${SOCK_EXT}`;
}
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FS_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,31}$/;
const MAX_SESSIONS = 36;
const KILL_GRACE_MS = 3_000;
const KILL_CONFIRM_MS = 5_000;
const DETACHED_CONTROL_FRAME_MAX_BYTES = 64 * 1024;
const CONTROL_FRAME_PREFIX_RE = /^\s*\{\s*"type"\s*:\s*"(extension_ui_(?:request|response|close))"/;
const MALFORMED_CONTROL_FRAME_PREFIX_RE = /^\s*\{\s*"type"\s*:\s*"(extension_ui_[A-Za-z0-9_]*)/;
const MALFORMED_REORDERED_CONTROL_FRAME_RE = /^\s*\{[^{}]*[{,\s]"type"\s*:\s*"(extension_ui_[A-Za-z0-9_]*)/;
const TOP_LEVEL_TYPE_PREFIX_RE = /^\s*\{\s*"type"\s*:\s*"/;
const CONTROL_FRAME_OVERFLOW_PREFIX_RE = /^\s*\{?\s*"type"\s*:\s*"(extension_ui_[A-Za-z0-9_]*)/;
const DETACHED_NON_BLOCKING_UI_METHODS = new Set([
  'notify',
  'setStatus',
  'setWidget',
  'setTitle',
  'set_editor_text',
]);
const DETACHED_KNOWN_BLOCKING_UI_METHODS = new Set([
  'input',
  'confirm',
  'select',
  'editor',
]);

type ControlFrameLogType =
  | 'extension_ui_request'
  | 'extension_ui_response'
  | 'extension_ui_close'
  | 'extension_ui_unknown';

type DetachedLineClassification =
  | { kind: 'ordinary' }
  | { kind: 'non-blocking-ui'; frameType: 'extension_ui_request'; method: string }
  | { kind: 'blocking-control'; frameType: ControlFrameLogType; method?: string };

function normalizeControlFrameLogType(rawType: string): ControlFrameLogType {
  if (
    rawType === 'extension_ui_request' ||
    rawType === 'extension_ui_response' ||
    rawType === 'extension_ui_close'
  ) {
    return rawType;
  }
  return 'extension_ui_unknown';
}

function matchMalformedControlFrameType(text: string): ControlFrameLogType | null {
  const head = text.slice(0, 1024);
  const direct = MALFORMED_CONTROL_FRAME_PREFIX_RE.exec(head);
  if (direct) return normalizeControlFrameLogType(direct[1]);
  if (TOP_LEVEL_TYPE_PREFIX_RE.test(head)) return null;
  const reordered = MALFORMED_REORDERED_CONTROL_FRAME_RE.exec(head)?.[1];
  return reordered ? normalizeControlFrameLogType(reordered) : null;
}

function matchOverflowControlFrameType(text: string): ControlFrameLogType | null {
  const head = text.slice(0, 1024);
  const direct = CONTROL_FRAME_OVERFLOW_PREFIX_RE.exec(head);
  if (direct) return normalizeControlFrameLogType(direct[1]);
  if (TOP_LEVEL_TYPE_PREFIX_RE.test(head)) return null;
  const reordered = MALFORMED_REORDERED_CONTROL_FRAME_RE.exec(head)?.[1];
  return reordered ? normalizeControlFrameLogType(reordered) : null;
}

function classifyDetachedStdoutLine(line: string): DetachedLineClassification {
  if (!line) return { kind: 'ordinary' };
  const prefixMatch = CONTROL_FRAME_PREFIX_RE.exec(line);
  const candidate = prefixMatch !== null || (line.startsWith('{') && line.includes('"extension_ui_'));
  if (!candidate) return { kind: 'ordinary' };

  if (
    line.length > DETACHED_CONTROL_FRAME_MAX_BYTES ||
    Buffer.byteLength(line, 'utf8') > DETACHED_CONTROL_FRAME_MAX_BYTES
  ) {
    const frameType = prefixMatch
      ? normalizeControlFrameLogType(prefixMatch[1])
      : matchMalformedControlFrameType(line);
    return frameType ? { kind: 'blocking-control', frameType } : { kind: 'ordinary' };
  }

  try {
    const parsed = JSON.parse(line) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const type = record.type;
      if (type === 'extension_ui_response' || type === 'extension_ui_close') {
        return { kind: 'blocking-control', frameType: type };
      }
      if (type === 'extension_ui_request') {
        const method = typeof record.method === 'string' ? record.method : undefined;
        if (method && DETACHED_NON_BLOCKING_UI_METHODS.has(method)) {
          return { kind: 'non-blocking-ui', frameType: 'extension_ui_request', method };
        }
        return {
          kind: 'blocking-control',
          frameType: 'extension_ui_request',
          method: method && DETACHED_KNOWN_BLOCKING_UI_METHODS.has(method) ? method : 'unknown',
        };
      }
      return { kind: 'ordinary' };
    }
  } catch {
  }

  const malformedType = prefixMatch
    ? normalizeControlFrameLogType(prefixMatch[1])
    : matchMalformedControlFrameType(line);
  return malformedType ? { kind: 'blocking-control', frameType: malformedType } : { kind: 'ordinary' };
}

export class PiSessionRegistry {
  private readonly sessions = new Map<string, PiSessionState>();
  private readonly pendingSpawns = new Map<string, Promise<{ sessionId: string; sockPath: string; isReattach: boolean }>>();
  private readonly sockDir: string;
  private readonly envDir: string;
  private readonly idleTimeoutMs: number;
  private readonly onSessionClosed?: PiSessionRegistryOptions['onSessionClosed'];
  private readonly logger: Required<PiSessionRegistryOptions>['logger'];
  private readonly idleTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private shutdownCleanupBatch: ((p: Promise<void>) => void) | null = null;

  constructor(opts: PiSessionRegistryOptions) {
    this.sockDir = opts.sockDir;
    this.envDir = opts.envDir;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 1_800_000;
    this.onSessionClosed = opts.onSessionClosed;
    this.logger = opts.logger ?? console;
    fs.mkdirSync(this.sockDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.envDir, { recursive: true, mode: 0o700 });
    this.cleanupStaleState();
    if (this.idleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => this.recycleIdle(), 30_000);
      this.idleTimer.unref?.();
    }
  }

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  private cleanupStaleState(): void {
    try {
      for (const f of fs.readdirSync(this.envDir)) {
        fs.rmSync(path.join(this.envDir, f), { force: true });
      }
      for (const f of fs.readdirSync(this.sockDir)) {
        fs.rmSync(path.join(this.sockDir, f), { force: true });
      }
      this.logger.debug?.('cleaned stale pi-manager session state', {
        envDir: this.envDir,
        sockDir: this.sockDir,
      });
    } catch (err) {
      this.logger.warn?.('stale state cleanup failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async ensure(
    sessionId: string,
    cmd: string,
    env: Record<string, string>,
    envHash: string,
    restart: boolean,
  ): Promise<{ sessionId: string; sockPath: string; isReattach: boolean }> {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw makeServerError('INVALID_PARAMS', `unsafe sessionId ${JSON.stringify(sessionId)} — only [A-Za-z0-9_-] allowed`);
    }
    if (this.shuttingDown) {
      throw makeServerError('INTERNAL', 'pi-manager is shutting down');
    }
    if (typeof cmd !== 'string' || cmd.includes('\0')) {
      throw makeServerError(
        'INVALID_PARAMS',
        'unsafe cmd — must be a string without NUL bytes',
      );
    }
    if (typeof envHash !== 'string' || envHash.includes('\0')) {
      throw makeServerError('INVALID_PARAMS', 'unsafe envHash — must be a string without NUL bytes');
    }
    for (const [key, value] of Object.entries(env)) {
      if (!ENV_KEY_RE.test(key) || /[\r\n\0]/.test(value)) {
        throw makeServerError('INVALID_PARAMS', `unsafe env entry ${JSON.stringify(key)}`);
      }
    }

    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (existing.dying) {
        await existing.deathPromise.catch(() => {});
      }
      const refreshed = this.sessions.get(sessionId);
      if (refreshed) {
        if (!restart || refreshed.envHash === envHash) {
          if (refreshed.dying) {
            let survived = false;
            try {
              await refreshed.deathPromise;
            } catch {
              survived = true;
            }
            if (!survived) {
              const deadline = Date.now() + 5000;
              while (this.sessions.get(sessionId) === refreshed && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
            }
            const after = this.sessions.get(sessionId);
            if (after && after.dying) {
              throw makeServerError(
                'SESSION_KILL_SURVIVED',
                `pi session ${sessionId} survived SIGKILL — refusing to reattach`,
              );
            }
            if (after) {
              return { sessionId, sockPath: after.sockPath, isReattach: true };
            }
          } else {
            return { sessionId, sockPath: refreshed.sockPath, isReattach: true };
          }
        } else {
          await this.kill(sessionId);
        }
      }
    }

    const pending = this.pendingSpawns.get(sessionId);
    if (pending) return pending;
    if (this.sessions.size + this.pendingSpawns.size >= MAX_SESSIONS) {
      throw makeServerError(
        'SESSION_LIMIT_EXCEEDED',
        `session limit reached (${MAX_SESSIONS}) — refusing to spawn more`,
      );
    }
    const promise = this.spawnSession(sessionId, cmd, env, envHash)
      .finally(() => this.pendingSpawns.delete(sessionId));
    this.pendingSpawns.set(sessionId, promise);
    return promise;
  }

  async kill(sessionId: string): Promise<void> {
    const pending = this.pendingSpawns.get(sessionId);
    if (pending) {
      try {
        await pending;
      } catch {
        return;
      }
    }
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw makeServerError('SESSION_NOT_FOUND', `no session ${sessionId}`);
    }
    if (entry.dying) {
      await entry.deathPromise;
      return;
    }
    await this.killChild(entry, { allowAttached: true });
    await this.teardown(entry, 'killed');
  }

  list(): PiListEntry[] {
    const now = Date.now();
    return [...this.sessions.values()].map((entry) => ({
      sessionId: entry.sessionId,
      pid: entry.pid,
      sockPath: entry.sockPath,
      envHash: entry.envHash,
      lastActivity: entry.lastActivity,
      startedAt: entry.startedAt,
      isAttached: entry.attachedSocket !== null,
      ageMs: Math.max(0, now - entry.startedAt),
      lastActivityMs: Math.max(0, now - entry.lastActivity),
    }));
  }

  get(sessionId: string): PiSessionState | undefined {
    return this.sessions.get(sessionId);
  }

  async shutdownAll(reason: 'killed' | 'completed' = 'killed'): Promise<void> {
    this.shuttingDown = true;
    const cleanupBatch: Promise<void>[] = [];
    this.shutdownCleanupBatch = (p) => { cleanupBatch.push(p); };
    await Promise.allSettled([...this.pendingSpawns.values()]);
    const survivors: string[] = [];
    const handled = new Set<string>();
    for (let pass = 0; pass < 2; pass += 1) {
      const ids = [...this.sessions.keys()];
      if (ids.length === 0) break;
      for (const id of ids) {
        const entry = this.sessions.get(id);
        if (!entry) continue;
        if (handled.has(id)) continue;
        handled.add(id);
        try {
          await this.killChild(entry, { allowAttached: true });
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === 'SESSION_KILL_SURVIVED') {
            this.logger.error('shutdownAll: session survived SIGKILL — keeping entry (credentials still held)', {
              sessionId: entry.sessionId,
            });
            survivors.push(entry.sessionId);
            continue;
          }
        }
        this.teardown(entry, reason, undefined, (p) => cleanupBatch.push(p));
      }
    }
    this.shutdownCleanupBatch = null;
    await Promise.allSettled(cleanupBatch);
    if (survivors.length > 0) {
      throw makeServerError(
        'SESSION_KILL_SURVIVED',
        `shutdown: ${survivors.length} pi session(s) survived SIGKILL — ${survivors.join(', ')}; daemon exit will leak credential-holding processes`,
        { sessionIds: survivors },
      );
    }
  }

  close(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
  }

  private async spawnSession(
    sessionId: string,
    cmd: string,
    env: Record<string, string>,
    envHash: string,
  ): Promise<{ sessionId: string; sockPath: string; isReattach: boolean }> {
    const envFile = path.join(this.envDir, `env-${sessionId}`);
    const remoteHome = os.homedir();
    const expandHome = (v: string): string =>
      v.startsWith('$HOME/') ? `${remoteHome}/${v.slice('$HOME/'.length)}` : v;
    const envContent = Object.entries(env)
      .map(([key, value]) => `${key}=${expandHome(value)}`)
      .join('\n');
    await fsPromises.rm(envFile, { force: true }).catch(() => {});
    try {
      const tmpPrefix = `env-${sessionId}.tmp-`;
      for (const f of await fsPromises.readdir(this.envDir)) {
        if (f.startsWith(tmpPrefix)) {
          await fsPromises.rm(path.join(this.envDir, f), { force: true }).catch(() => {});
        }
      }
    } catch {
    }
    const envTmp = path.join(this.envDir, `env-${sessionId}.tmp-${process.pid}`);
    try {
      await fsPromises.writeFile(envTmp, envContent, { mode: 0o600 });
      await fsPromises.rename(envTmp, envFile);
    } catch (err) {
      await fsPromises.rm(envTmp, { force: true }).catch(() => {});
      throw makeServerError('INTERNAL', `env-file write failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const sockPath = path.join(this.sockDir, sockFileName(sessionId));
    try {
      await fsPromises.rm(sockPath, { force: true });
    } catch (err) {
      this.logger.warn?.('stale sock cleanup failed — continuing', {
        sessionId,
        sockPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (this.shuttingDown) {
      await fsPromises.rm(envFile, { force: true }).catch(() => {});
      throw makeServerError('INTERNAL', 'pi-manager is shutting down');
    }

    const childEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin:/usr/local/bin',
      HOME: process.env.HOME,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
    };
    for (const [key, value] of Object.entries(env)) {
      childEnv[key] = expandHome(value);
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn('bash', ['-c', cmd], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
      });
    } catch (err) {
      this.logger.warn?.('pi spawn threw synchronously — cleaning up env-file', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      await fsPromises.rm(envFile, { force: true }).catch(() => {});
      throw makeServerError(
        'INVALID_PARAMS',
        `invalid spawn input: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    child.on('error', (err) => {
      this.logger.warn('pi child error', { sessionId, error: err.message });
    });
    if (child.pid === undefined) {
      await fsPromises.rm(envFile, { force: true }).catch((err) => {
        this.logger.warn?.('env-file cleanup failed', {
          sessionId,
          stage: 'spawn_no_pid',
          errorCode: getControlledFsErrorCode(err),
        });
      });
      throw makeServerError('INTERNAL', `pi exited immediately (code=${child.exitCode} signal=${child.signalCode})`);
    }

    const state: PiSessionState = {
      sessionId,
      child,
      pid: child.pid,
      sockPath,
      envHash,
      envFile,
      lastActivity: Date.now(),
      lastActivityMono: process.hrtime.bigint(),
      attachedSocket: null,
      server: net.createServer(),
      startedAt: Date.now(),
      dying: false,
      deathPromise: Promise.resolve(),
    };

    const server = state.server;
    server.on('connection', (conn) => {
      this.logger.debug('session bridge connected', { sessionId });
      if (state.attachedSocket) {
        const old = state.attachedSocket;
        old.removeAllListeners('data');
        try { old.destroy(); } catch { }
      }
      state.attachedSocket = conn;
      state.lastActivity = Date.now();
      state.lastActivityMono = process.hrtime.bigint();
      conn.on('data', (chunk: Buffer) => {
        state.lastActivity = Date.now();
        state.lastActivityMono = process.hrtime.bigint();
        if (child.stdin.destroyed) return;
        const ok = child.stdin.write(chunk);
        if (!ok && !conn.destroyed) {
          conn.pause();
          child.stdin.once('drain', () => {
            if (!conn.destroyed) conn.resume();
          });
        }
      });
      conn.on('close', () => {
        if (state.attachedSocket === conn) state.attachedSocket = null;
      });
      conn.on('error', () => { });
    });
    server.on('error', (err) => {
      this.logger.warn('session socket error', { sessionId, error: err.message });
    });

    let detachedParts: Buffer[] = [];
    let detachedBytes = 0;
    const takeDetachedBytes = () => {
      const data = detachedParts.length === 1 ? detachedParts[0] : Buffer.concat(detachedParts, detachedBytes);
      detachedParts = [];
      detachedBytes = 0;
      return data;
    };
    child.stdout.on('data', (chunk: Buffer) => {
      state.lastActivity = Date.now();
      state.lastActivityMono = process.hrtime.bigint();
      const conn = state.attachedSocket;
      if (conn && !conn.destroyed) {
        if (detachedBytes > 0) conn.write(takeDetachedBytes());
        const ok = conn.write(chunk, (err) => {
          if (err && state.attachedSocket === conn) {
            state.attachedSocket = null;
            try { conn.destroy(); } catch { }
          }
        });
        if (!ok) {
          child.stdout.pause();
          let resumed = false;
          const resume = (): void => {
            if (resumed) return;
            resumed = true;
            if (!child.stdout.destroyed) child.stdout.resume();
          };
          conn.once('drain', resume);
          conn.once('close', resume);
        }
      } else {
        let start = 0;
        while (start < chunk.length) {
          const nl = chunk.indexOf(0x0a, start);
          const part = chunk.subarray(start, nl === -1 ? chunk.length : nl);
          detachedParts.push(part);
          detachedBytes += part.length;
          if (nl === -1) break;
          start = nl + 1;
          const line = takeDetachedBytes().toString('utf8').trim();
          const classification = classifyDetachedStdoutLine(line);
          if (classification.kind === 'non-blocking-ui') {
            this.logger.debug?.('pi discarded non-blocking extension UI frame while detached', {
              sessionId,
              frameType: classification.frameType,
              method: classification.method,
              frameLength: line.length,
            });
          } else if (classification.kind === 'blocking-control') {
            this.logger.warn('pi dropped a control frame while detached — killing session (fail-closed)', {
              sessionId,
              frameType: classification.frameType,
              ...(classification.method ? { method: classification.method } : {}),
              frameLength: line.length,
            });
            void this.killChild(state, { allowAttached: true })
              .then((killed) => {
                if (killed) {
                  return this.teardown(state, 'error', 'dropped control frame while detached (fail-closed)');
                }
              })
              .catch((err) => {
                this.logger.error('pi control-frame kill failed — session may be wedged', {
                  sessionId,
                  error: err instanceof Error ? err.message : String(err),
                });
              });
            return;
          }
        }
        if (detachedBytes > DETACHED_CONTROL_FRAME_MAX_BYTES) {
          const overflowType = matchOverflowControlFrameType(takeDetachedBytes().toString('utf8'));
          if (overflowType) {
            this.logger.warn('pi detached buffer overflowed with control frame prefix — killing session (fail-closed)', {
              sessionId,
              frameType: overflowType,
            });
            void this.killChild(state, { allowAttached: true })
              .then((killed) => {
                if (killed) {
                  return this.teardown(state, 'error', 'detached control frame buffer overflow (fail-closed)');
                }
              })
              .catch((err) => {
                this.logger.error('pi control-frame overflow kill failed — session may be wedged', {
                  sessionId,
                  error: err instanceof Error ? err.message : String(err),
                });
              });
            return;
          }
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const text = scrubCredentialText(chunk.toString('utf8').trim());
      if (text) {
        this.logger.warn?.('pi stderr', { sessionId, line: text.slice(0, 500) });
      }
    });
    child.on('close', (code, signal) => {
      this.logger.info('pi child exited', { sessionId, code, signal });
      this.teardown(
        state,
        state.dying ? 'killed' : code === 0 ? 'completed' : 'error',
        `pi exited code=${code ?? 'null'} signal=${signal ?? 'null'}`,
        this.shutdownCleanupBatch ?? undefined,
      );
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(sockPath, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      try {
        await fsPromises.chmod(sockPath, 0o600);
      } catch {
      }
    } catch (err) {
      this.logger.warn('pi session spawn failed — cleaning up child', { sessionId, error: String(err) });
      try { server.close(); } catch { }
      try { child.kill('SIGKILL'); } catch { }
      const confirmed = await waitForExit(child, KILL_CONFIRM_MS);
      await fsPromises.rm(envFile, { force: true }).catch(() => {});
      if (!confirmed) {
        throw makeServerError(
          'SESSION_KILL_SURVIVED',
          `pi child survived SIGKILL after spawn failure — refusing to proceed`,
        );
      }
      throw err;
    }

    this.sessions.set(sessionId, state);
    if (child.exitCode != null || child.signalCode != null) {
      this.logger.warn('pi exited before registration — cleaning up zombie', {
        sessionId,
        code: child.exitCode,
        signal: child.signalCode,
      });
      await this.teardown(
        state,
        state.dying ? 'killed' : child.exitCode === 0 ? 'completed' : 'error',
        `pi exited before registration code=${child.exitCode} signal=${child.signalCode}`,
      );
      throw makeServerError('INTERNAL', `pi exited immediately (code=${child.exitCode} signal=${child.signalCode})`);
    }
    this.logger.info('pi session spawned', { sessionId, pid: child.pid });
    this.logger.info('pi session spawn debug', {
      sessionId,
      codingAgentDir: env.PI_CODING_AGENT_DIR ?? '(unset)',
      permissionFile: env.CINDY_PI_PERMISSION_FILE ?? '(unset)',
      cmdHead: cmd.slice(0, 120),
    });
    return { sessionId, sockPath, isReattach: false };
  }

  private async killChild(entry: PiSessionState, opts?: { allowAttached?: boolean }): Promise<boolean> {
    if (entry.dying) {
      await entry.deathPromise;
      return true;
    }
    if (!opts?.allowAttached && entry.attachedSocket !== null) {
      this.logger.debug('killChild aborted — client attached', { sessionId: entry.sessionId });
      return false;
    }
    if (!opts?.allowAttached && entry.attachedSocket !== null) {
      this.logger.debug('killChild aborted — client attached between check and signal (TOCTOU)', {
        sessionId: entry.sessionId,
      });
      return false;
    }
    entry.dying = true;
    entry.deathPromise = (async (): Promise<void> => {
      const child = entry.child;
      if (!child.pid) return;
      try {
        child.kill('SIGTERM');
      } catch { }
      const terminated = await waitForExit(child, KILL_GRACE_MS);
      if (terminated) return;
      try {
        child.kill('SIGKILL');
      } catch { }
      const confirmed = await waitForExit(child, KILL_CONFIRM_MS);
      if (!confirmed) {
        throw makeServerError('SESSION_KILL_SURVIVED', `pi process survived SIGKILL (uninterruptible state); refusing to proceed`);
      }
    })();
    await entry.deathPromise;
    return true;
  }

  private teardown(
    entry: PiSessionState,
    reason: 'completed' | 'killed' | 'idle_timeout' | 'error',
    detail?: string,
    onCleanup?: (p: Promise<void>) => void,
  ): Promise<void> {
    if (this.sessions.get(entry.sessionId) !== entry) return Promise.resolve();
    this.sessions.delete(entry.sessionId);
    try { entry.server.close(); } catch { }
    try { entry.server.unref?.(); } catch { }
    if (entry.attachedSocket) {
      try { entry.attachedSocket.destroy(); } catch { }
      entry.attachedSocket = null;
    }
    const cleanupEnv = fsPromises.rm(entry.envFile, { force: true }).catch((err) => {
      this.logger.warn?.('env-file cleanup failed', {
        sessionId: entry.sessionId,
        envFile: entry.envFile,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    const cleanupSock = fsPromises.rm(entry.sockPath, { force: true }).catch((err) => {
      this.logger.warn?.('socket cleanup failed', {
        sessionId: entry.sessionId,
        sockPath: entry.sockPath,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    const settled = Promise.allSettled([cleanupEnv, cleanupSock]).then(() => undefined);
    onCleanup?.(settled);
    this.logger.info('pi session torn down', { sessionId: entry.sessionId, reason, detail });
    try {
      this.onSessionClosed?.(entry.sessionId, reason, detail);
    } catch {
    }
    return settled;
  }

  private recycleIdle(): void {
    const monoNow = process.hrtime.bigint();
    for (const entry of [...this.sessions.values()]) {
      if (entry.attachedSocket !== null) continue;
      const idleMs = Number((monoNow - entry.lastActivityMono) / 1_000_000n);
      if (idleMs <= this.idleTimeoutMs) continue;
      this.logger.info('recycling idle pi session', { sessionId: entry.sessionId, idleMs });
      void this.killChild(entry)
        .then((killed) => {
          if (!killed) {
            this.logger.debug('idle recycle aborted — session attached during kill, kept managed', {
              sessionId: entry.sessionId,
            });
            return;
          }
          return this.teardown(entry, 'idle_timeout', 'no client and silent beyond idle timeout');
        })
        .catch((err) => {
          this.logger.error('idle recycle kill failed — session kept (dying) to prevent double spawn', {
            sessionId: entry.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  }
}

const CREDENTIAL_SCRUB_RE = /(?<![A-Za-z0-9])(sk-(?:ant|or|proj|admin|svcacct)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|LTAI[A-Za-z0-9]{16,}|A(?:KIA|SIA)[A-Z0-9]{16}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|-----BEGIN OPENSSH PRIVATE KEY-----|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/g;

const SENSITIVE_KEY_RE =
  /(^|[\s,{[])("?)([A-Za-z0-9_-]*)(token|secret|api[_-]?key|authorization|password|credential|CINDY_PI_MCP_BRIDGE|CINDY_PI_REMOTE_MCP_SECRET)([A-Za-z0-9_-]*)(\s*["]?\s*[:=]\s*)([^,\s}\]]+)/gi;

export function scrubCredentialText(text: string): string {
  let out = text.replace(CREDENTIAL_SCRUB_RE, '[REDACTED]');
  out = out.replace(SENSITIVE_KEY_RE, (_m, pre: string, quote: string, _k1: string, _k2: string, _k3: string, sep: string) =>
    `${pre}${quote}[REDACTED]${sep}[REDACTED]`);
  return out;
}

function getControlledFsErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && FS_ERROR_CODE_RE.test(code)) {
      return code;
    }
  }
  return 'UNKNOWN';
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode != null || child.signalCode != null) return resolve(true);
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}
