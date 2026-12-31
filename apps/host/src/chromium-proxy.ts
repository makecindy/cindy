import { spawn as nodeSpawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { createMakerLogger } from '../../desktop/src/main/maker-host/logger-adapter.ts';
import { hostRuntimeLayout, resolveSourceElectronBinary } from './runtime-layout.mjs';

const log = createMakerLogger('outbound-proxy');

export const ANSWER_WAIT_MS = 1800;
export const START_TIMEOUT_MS = 15_000;
export const WARMUP_WAIT_MS = 8_000;
export const PING_TIMEOUT_MS = 3000;
export const STOP_TIMEOUT_MS = 3000;
export const FIRST_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 60_000;
const MAX_LINE = 8192;

export type ChromiumProxyHelperState = 'not-started' | 'starting' | 'ready' | 'backoff' | 'unavailable' | 'stopped';

export class ChromiumProxyUnavailableError extends Error {
  constructor(reason: string) {
    super(`the Chromium proxy helper is unavailable (${reason})`);
    this.name = 'ChromiumProxyUnavailableError';
  }
}

export interface ChromiumProxyHelper {
  warmUp(): Promise<void>;
  resolveProxy(url: string): Promise<string>;
  state(): ChromiumProxyHelperState;
  close(): Promise<void>;
}

export interface ChromiumProxyHelperOptions {
  profileDir: string;
  assets?: () => { binary: string; script: string } | null;
  spawnImpl?: typeof nodeSpawn;
  now?: () => number;
  platform?: NodeJS.Platform;
  logger?: Pick<typeof log, 'warn'>;
}

const CONTROLLED_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const CONTROLLED_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function controlledErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && CONTROLLED_CODE_RE.test(code)) return code;
    const errno = (error as { errno?: unknown }).errno;
    if (typeof errno === 'string' && CONTROLLED_CODE_RE.test(errno)) return errno;
    if (typeof errno === 'number' && Number.isFinite(errno)) return `ERRNO_${Math.trunc(errno)}`;
  }
  if (error instanceof Error && CONTROLLED_NAME_RE.test(error.name)) return error.name;
  return 'UNKNOWN';
}

export function helperUrl(url: string): string {
  const parsed = new URL(url);
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.href;
}

const SYSTEM_ENV = new Set([
  'HOME', 'PATH', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA',
  'SYSTEMDRIVE', 'HOMEDRIVE', 'HOMEPATH',
]);
export function helperEnv(profile: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (SYSTEM_ENV.has(key.toUpperCase())) env[key] = value;
  }
  env.CINDY_PROXY_WORKER_PROFILE = profile;
  return env;
}

function defaultAssets(): { binary: string; script: string } | null {
  const layout = hostRuntimeLayout();
  if (layout.packaged) {
    return layout.electronBinary && layout.proxyWorker ? { binary: layout.electronBinary, script: layout.proxyWorker } : null;
  }
  const binary = resolveSourceElectronBinary();
  return binary ? { binary, script: fileURLToPath(new URL('./chromium-proxy-worker.cjs', import.meta.url)) } : null;
}

export function chromiumProxyWorkerStdio(platform: NodeJS.Platform, stderr: 'ignore' | 'pipe' = 'ignore'): StdioOptions {
  return platform === 'win32' ? ['ignore', 'ignore', stderr, 'ipc'] : ['pipe', 'pipe', stderr];
}

type WriteResult = (error: Error | null | undefined) => void;
type ReadLine = (line: string) => void;
type StreamError = (error: Error) => void;

export function createChromiumProxyWorkerTransport(child: ChildProcess, platform: NodeJS.Platform) {
  if (platform === 'win32') {
    return {
      canWrite: () => child.connected,
      write: (line: string, done: WriteResult) => { child.send(line, done); },
      listen(onLine: ReadLine, _onStreamError?: StreamError, onDisconnect?: () => void) {
        child.on('message', (line) => { if (typeof line === 'string') onLine(line); });
        if (onDisconnect) child.once('disconnect', onDisconnect);
      },
      unref: () => child.channel?.unref(),
      close: () => { if (child.connected) child.disconnect(); },
    };
  }
  return {
    canWrite: () => Boolean(child.stdin?.writable && !child.stdin.destroyed),
    write: (line: string, done: WriteResult) => { child.stdin?.write(`${line}\n`, done); },
    listen(onLine: ReadLine, onStreamError?: StreamError) {
      child.stdin?.on('error', onStreamError ?? (() => {}));
      const lines = createInterface({ input: child.stdout! });
      lines.on('line', onLine);
      if (onStreamError) lines.on('error', onStreamError);
    },
    unref() {
      (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
      (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
    },
    close: () => { child.stdin?.end(); },
  };
}

interface Pending { resolve: (value: string) => void; reject: (error: Error) => void }

interface Worker {
  child: ChildProcess;
  transport: ReturnType<typeof createChromiumProxyWorkerTransport>;
  ready: Promise<void>;
  isReady: () => boolean;
  request: (message: Record<string, unknown>, timeoutMs: number, unrefTimer?: boolean) => Promise<string>;
  abortPending: (reason: string) => void;
  exited: Promise<void>;
}

export function createChromiumProxyHelper(options: ChromiumProxyHelperOptions): ChromiumProxyHelper {
  const spawnImpl = options.spawnImpl ?? nodeSpawn;
  const now = options.now ?? Date.now;
  const assets = options.assets ?? defaultAssets;
  const platform = options.platform ?? process.platform;
  const logger = options.logger ?? log;
  let worker: Worker | null = null;
  const stopping = new Map<Worker, Promise<void>>();
  const pinging = new WeakSet<Worker>();
  const teardownErrors = new WeakMap<Worker, { phase: string; code: string }>();
  let state: ChromiumProxyHelperState = 'not-started';
  let retryAt = 0;
  let backoff = FIRST_BACKOFF_MS;
  let closed = false;
  let warned = false;

  function warnOnce(reason: string, detail?: { phase: string; code: string }): void {
    if (warned) return;
    warned = true;
    logger.warn(
      'Chromium proxy helper unavailable — using the fallback for system proxy settings',
      detail ? { reason, phase: detail.phase, code: detail.code } : { reason },
    );
  }

  function noteTeardownError(target: Worker, phase: string, error: unknown): void {
    if (teardownErrors.has(target)) return;
    const detail = { phase, code: controlledErrorCode(error) };
    teardownErrors.set(target, detail);
    logger.warn('Chromium proxy helper teardown error', detail);
  }

  function stopWorker(target: Worker, reason = 'stopped'): Promise<void> {
    target.abortPending(reason);
    if (worker === target) worker = null;
    const active = stopping.get(target);
    if (active) return active;
    try {
      target.transport.close();
    } catch (error) {
      noteTeardownError(target, 'transport-close', error);
    }
    const terminate = setTimeout(() => {
      try { target.child.kill('SIGTERM'); } catch (error) { noteTeardownError(target, 'kill-sigterm', error); }
    }, 500);
    const kill = setTimeout(() => {
      try { target.child.kill('SIGKILL'); } catch (error) { noteTeardownError(target, 'kill-sigkill', error); }
    }, 1500);
    terminate.unref?.();
    kill.unref?.();
    let deadline: NodeJS.Timeout | undefined;
    const stopped = Promise.race([target.exited, new Promise<void>(resolve => {
      deadline = setTimeout(() => {
        const recorded = teardownErrors.get(target);
        logger.warn(
          'Chromium proxy helper did not exit before the shutdown deadline',
          recorded ? { phase: recorded.phase, code: recorded.code } : undefined,
        );
        resolve();
      }, STOP_TIMEOUT_MS);
      deadline.unref?.();
    })]).finally(() => {
      clearTimeout(terminate);
      clearTimeout(kill);
      clearTimeout(deadline);
      try { target.transport.unref(); } catch (error) { noteTeardownError(target, 'transport-unref', error); }
      try { target.child.unref?.(); } catch (error) { noteTeardownError(target, 'child-unref', error); }
      stopping.delete(target);
    });
    stopping.set(target, stopped);
    return stopped;
  }

  function deferRestart(reason: string, nextState: 'backoff' | 'unavailable' = 'backoff'): void {
    state = nextState;
    retryAt = now() + backoff;
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    warnOnce(reason);
  }

  function fail(target: Worker, reason: string): void {
    if (worker !== target) return;
    void stopWorker(target, reason);
    if (!closed) deferRestart(reason);
  }

  function start(): Worker | null {
    const found = assets();
    if (!found) {
      deferRestart('no Electron runtime', 'unavailable');
      return null;
    }
    const profile = path.join(options.profileDir, 'proxy-helper');
    let child: ChildProcess;
    try {
      mkdirSync(profile, { recursive: true, mode: 0o700 });
      child = spawnImpl(found.binary, [found.script], {
        env: helperEnv(profile), stdio: chromiumProxyWorkerStdio(platform), windowsHide: true,
      });
    } catch {
      deferRestart('start failed');
      return null;
    }
    child.unref?.();
    const transport = createChromiumProxyWorkerTransport(child, platform);
    transport.unref();
    let ready = false;
    let sequence = 0;
    const pending = new Map<number, Pending>();
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    readyPromise.catch(() => {});
    let resolveExited!: () => void;
    const exited = new Promise<void>(resolve => { resolveExited = resolve; });
    const abortPending = (reason: string) => {
      const error = new ChromiumProxyUnavailableError(reason);
      rejectReady(error);
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
    };
    const self: Worker = {
      child,
      transport,
      ready: readyPromise,
      isReady: () => ready,
      abortPending,
      exited,
      request(message, timeoutMs, unrefTimer = false) {
        if (!transport.canWrite()) {
          if (worker === self && !closed) {
            warnOnce('write failed', { phase: 'write-preflight', code: 'CHANNEL_DISCONNECTED' });
          }
          return Promise.reject(new ChromiumProxyUnavailableError('write failed'));
        }
        const id = ++sequence;
        return new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => { pending.delete(id); reject(new ChromiumProxyUnavailableError('no answer in time')); }, timeoutMs);
          if (unrefTimer) timer.unref?.();
          const failWrite = (error: unknown, phase: 'write-sync' | 'write-callback') => {
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            if (worker === self && !closed) {
              warnOnce('write failed', { phase, code: controlledErrorCode(error) });
            } else {
              noteTeardownError(self, phase, error);
            }
            entry.reject(new ChromiumProxyUnavailableError('write failed'));
          };
          pending.set(id, {
            resolve: (value) => { clearTimeout(timer); resolve(value); },
            reject: (error) => { clearTimeout(timer); reject(error); },
          });
          try {
            transport.write(JSON.stringify({ id, ...message }), (error) => {
              if (error) failWrite(error, 'write-callback');
            });
          } catch (error) {
            failWrite(error, 'write-sync');
          }
        });
      },
    };
    const gone = () => {
      abortPending('the helper exited');
      fail(self, 'the helper exited');
    };
    child.once('exit', () => {
      resolveExited();
      gone();
    });
    child.on('error', (error) => {
      if (child.pid == null) resolveExited();
      if (worker === self && !closed) {
        warnOnce('the helper exited', { phase: 'child-error', code: controlledErrorCode(error) });
      } else {
        noteTeardownError(self, 'child-error', error);
      }
      gone();
    });
    transport.listen((line) => {
      if (line.length > MAX_LINE) return;
      let value: { ready?: unknown; pid?: unknown; id?: unknown; result?: unknown; error?: unknown };
      try { value = JSON.parse(line); } catch { return; }
      if (worker !== self || !value || typeof value !== 'object') return;
      if (value.ready === true && value.pid === child.pid) {
        ready = true;
        state = 'ready';
        backoff = FIRST_BACKOFF_MS;
        warned = false;
        resolveReady();
        return;
      }
      const entry = typeof value.id === 'number' ? pending.get(value.id) : undefined;
      if (!entry) return;
      pending.delete(value.id as number);
      if (typeof value.result === 'string') entry.resolve(value.result);
      else entry.reject(new ChromiumProxyUnavailableError(typeof value.error === 'string' ? value.error : 'no result'));
    }, undefined, gone);
    const startTimer = setTimeout(() => { if (!ready) fail(self, 'not ready in time'); }, START_TIMEOUT_MS);
    startTimer.unref?.();
    void readyPromise.then(() => clearTimeout(startTimer), () => clearTimeout(startTimer));
    state = 'starting';
    return self;
  }

  function checkAlive(target: Worker): void {
    if (closed || worker !== target || pinging.has(target)) return;
    pinging.add(target);
    target.request({ method: 'ping' }, PING_TIMEOUT_MS, true).then(
      () => { pinging.delete(target); },
      () => {
        pinging.delete(target);
        fail(target, 'no answer to a ping');
      },
    );
  }

  return {
    async warmUp() {
      if (closed || state !== 'not-started') return;
      const target = worker = start();
      if (!target) return;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([target.ready, new Promise<void>(resolve => {
          timer = setTimeout(() => {
            warnOnce('not ready during startup');
            resolve();
          }, WARMUP_WAIT_MS);
        })]);
      } catch {
      } finally {
        clearTimeout(timer);
      }
    },
    async resolveProxy(url) {
      const deadline = now() + ANSWER_WAIT_MS;
      if (closed) throw new ChromiumProxyUnavailableError('stopped');
      if (!worker) {
        if (state === 'unavailable' && now() < retryAt) throw new ChromiumProxyUnavailableError('no Electron runtime');
        if (state === 'backoff' && now() < retryAt) throw new ChromiumProxyUnavailableError('restarting');
        worker = start();
        if (!worker) throw new ChromiumProxyUnavailableError((state as ChromiumProxyHelperState) === 'unavailable' ? 'no Electron runtime' : 'start failed');
      }
      const target = worker;
      if (!target.isReady()) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([target.ready, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new ChromiumProxyUnavailableError('not ready yet')), Math.max(0, deadline - now()));
          })]);
        } finally { clearTimeout(timer); }
      }
      if (closed) throw new ChromiumProxyUnavailableError('stopped');
      if (worker !== target) throw new ChromiumProxyUnavailableError('restarting');
      const remainingMs = deadline - now();
      if (remainingMs <= 0) throw new ChromiumProxyUnavailableError('not ready yet');
      try {
        return await target.request({ method: 'resolve', url: helperUrl(url) }, remainingMs);
      } catch (error) {
        if (error instanceof ChromiumProxyUnavailableError) {
          if (error.message.includes('no answer in time')) checkAlive(target);
          else if (error.message.includes('write failed')) fail(target, 'write failed');
        }
        throw error;
      }
    },
    state: () => state,
    async close() {
      closed = true;
      state = 'stopped';
      if (worker) {
        void stopWorker(worker, 'stopped');
      }
      const stops: Promise<void>[] = [];
      for (const [target, stop] of stopping) {
        target.child.ref?.();
        stops.push(stop);
      }
      await Promise.all(stops);
    },
  };
}
