import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  NOTICE_SHOW_AFTER_MS, defaultChainEnvironment, hasChainMarker, ignoreFailure,
  isStartupNoticeEnded, isTrustedChainDirectory, readStartupNoticeChain, type ChainEnvironment,
} from '../../../desktop/src/main/startupNoticeChain.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

export interface SpawnedNoticeIdentity {
  readonly pid: number;
  readonly spawnedAt: number;
}

export interface HostStartupNoticeHandle {
  pid(): number | undefined;
  lastSpawned?(): SpawnedNoticeIdentity | undefined;
  withInspectHold<T>(action: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
  killSync(): void;
}

export interface StartHostStartupNoticeOptions {
  region: string;
  platform?: NodeJS.Platform;
  electronBinary?: string | null;
  scriptPath?: string;
  environment?: ChainEnvironment;
  spawnChild?: (binary: string, args: string[]) => ChildProcess;
  closeTimeoutMs?: number;
  killTimeoutMs?: number;
}

const NOOP: HostStartupNoticeHandle = {
  pid: () => undefined, lastSpawned: () => undefined, withInspectHold: action => action(), close: async () => undefined, killSync: ignoreFailure,
};

const defaultSpawn = (binary: string, args: string[]) => spawn(binary, args, {
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH'].includes(name))),
});

export function startHostStartupNotice(options: StartHostStartupNoticeOptions): HostStartupNoticeHandle {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'win32') return NOOP;
  const layout = options.electronBinary === undefined || options.scriptPath === undefined ? hostRuntimeLayout() : undefined;
  const binary = options.electronBinary !== undefined ? options.electronBinary : layout?.electronBinary ?? null;
  if (!binary) return NOOP;
  const scriptPath = options.scriptPath ?? join(dirname(layout!.credentialScript), 'startup-notice.cjs');
  const env = options.environment ?? defaultChainEnvironment();
  const chain = readStartupNoticeChain(options.region, env);
  if (!chain) return NOOP;

  const spawnChild = options.spawnChild ?? defaultSpawn;
  const closeTimeoutMs = options.closeTimeoutMs ?? 2000;
  const killTimeoutMs = options.killTimeoutMs ?? 3000;
  let closed = false, inspectDepth = 0, pendingSpawn = false;
  let child: ChildProcess | undefined, exited: Promise<void> | undefined, closing: Promise<void> | undefined;
  let lastSpawned: SpawnedNoticeIdentity | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = (target: ChildProcess | undefined) => !!target && target.exitCode === null && target.signalCode === null;
  const stopTimer = () => { if (timer) { clearTimeout(timer); timer = undefined; } };

  const spawnNow = () => {
    if (closed || child) return;
    if (inspectDepth > 0) { pendingSpawn = true; return; }
    if (isStartupNoticeEnded(chain.directory, env, chain.startedAt, chain.update)) { closed = true; return; }
    const profileDir = join(chain.directory, `p-${process.pid}-${randomBytes(4).toString('hex')}`);
    try { writeFileSync(join(chain.directory, 'spawned'), ''); } catch { ignoreFailure(); }
    const spawnedAt = Date.now();
    let spawned: ChildProcess;
    try {
      spawned = spawnChild(binary, [
        scriptPath, '--disable-crash-reporter', '--disable-breakpad', '--disable-background-networking',
        `--cindy-notice-profile=${profileDir}`, `--cindy-notice-dir=${chain.directory}`,
        `--cindy-notice-host=${process.pid}`, `--cindy-notice-started=${chain.startedAt}`,
      ]);
    } catch { return; }
    if (spawned.pid) {
      lastSpawned = { pid: spawned.pid, spawnedAt };
      try { writeFileSync(join(chain.directory, 'notice'), String(spawned.pid)); } catch { ignoreFailure(); }
    }
    child = spawned;
    let settled = false;
    exited = new Promise<void>(resolve => {
      const done = () => {
        if (settled) return;
        settled = true;
        if (child === spawned) child = undefined;
        try {
          if (isTrustedChainDirectory(chain.directory, env.uid)) {
            rmSync(hasChainMarker(chain.directory, 'done') ? chain.directory : profileDir, { recursive: true, force: true });
          }
        } catch { ignoreFailure(); }
        resolve();
      };
      spawned.once('exit', done);
      spawned.once('error', done);
    });
  };

  const waitMs = Math.max(0, chain.startedAt + NOTICE_SHOW_AFTER_MS - env.now());
  if (waitMs === 0) spawnNow();
  else (timer = setTimeout(() => { timer = undefined; spawnNow(); }, waitMs)).unref();

  return {
    pid: () => (alive(child) && child!.pid ? child!.pid : undefined),
    lastSpawned: () => lastSpawned,
    async withInspectHold<T>(action: () => Promise<T>): Promise<T> {
      inspectDepth += 1;
      try { return await action(); }
      finally { inspectDepth -= 1; if (inspectDepth === 0 && pendingSpawn && !closed) { pendingSpawn = false; spawnNow(); } }
    },
    close() {
      if (closing) return closing;
      closed = true;
      pendingSpawn = false;
      stopTimer();
      const active = child, wait = exited;
      if (!active || !wait) return closing = Promise.resolve();
      return closing = (async () => {
        if (!alive(active)) { await wait; return; }
        let giveUp: ReturnType<typeof setTimeout> | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const bounded = new Promise<void>(resolve => {
          const scheduleGiveUp = () => { giveUp ??= setTimeout(resolve, killTimeoutMs); };
          let forced = false;
          try {
            if (active.connected) active.disconnect();
            else { active.kill('SIGKILL'); forced = true; }
          } catch { forced = true; }
          if (forced) scheduleGiveUp();
          else killTimer = setTimeout(() => {
            if (alive(active)) try { active.kill('SIGKILL'); } catch { ignoreFailure(); }
            scheduleGiveUp();
          }, closeTimeoutMs);
          void wait.then(resolve);
        });
        try { await bounded; }
        finally {
          if (killTimer) clearTimeout(killTimer);
          if (giveUp) clearTimeout(giveUp);
        }
      })();
    },
    killSync() {
      closed = true;
      pendingSpawn = false;
      stopTimer();
      if (alive(child)) try { child!.kill('SIGKILL'); } catch { ignoreFailure(); }
    },
  };
}
