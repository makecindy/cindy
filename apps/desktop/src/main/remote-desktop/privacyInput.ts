import { app } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveDesktopInputBinary } from './inputHost';
import { isX11Desktop } from './linuxInput';

const exec = promisify(execFile);
const LINUX_X11_PRIVACY_SCRIPT = 'linux-x11-privacy-input.py';
const LINUX_X11_MAX_MASK_WINDOWS = 16;
let x11PrivacyInputReady: Promise<boolean> | null = null;

export function formatLinuxX11MaskWindowArgs(maskWindowIds: readonly number[]): string[] {
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const id of maskWindowIds) {
    if (!Number.isInteger(id) || id <= 0 || id > 0xffff_ffff || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
    if (unique.length >= LINUX_X11_MAX_MASK_WINDOWS) break;
  }
  return unique.length > 0 ? ['--mask-windows', unique.join(',')] : [];
}

export function resolveLinuxX11PrivacyInputScript(options?: {
  isPackaged?: boolean;
  resourcesPath?: string;
  appPath?: string;
}): string {
  const packaged = options?.isPackaged ?? app.isPackaged;
  return packaged
    ? path.join(options?.resourcesPath ?? process.resourcesPath, 'tools', 'remote-desktop', LINUX_X11_PRIVACY_SCRIPT)
    : path.join(options?.appPath ?? app.getAppPath(), 'native', 'remote-desktop', LINUX_X11_PRIVACY_SCRIPT);
}

/** Probe native X11 XInput2 physical-input isolation readiness. Positive probes
 * are cached for the session; failed probes retry on subsequent checks. */
export function readLinuxX11PrivacyInputSupport(
  probe?: (script: string) => Promise<string>,
): Promise<boolean> {
  if (!isX11Desktop()) return Promise.resolve(false);
  const runProbe = async (): Promise<boolean> => {
    try {
      const script = resolveLinuxX11PrivacyInputScript();
      if (probe) return (await probe(script)).trim() === 'ready';
      await access('/usr/bin/python3', constants.X_OK);
      await access(script, constants.R_OK);
      const { stdout } = await exec('/usr/bin/python3', ['-I', '-u', script, '--check'], {
        timeout: 3000,
        maxBuffer: 1024,
        env: process.env,
      });
      return stdout.trim() === 'ready';
    } catch {
      return false;
    }
  };
  if (probe) return runProbe();
  x11PrivacyInputReady ??= runProbe().then((ready) => {
    if (!ready) x11PrivacyInputReady = null;
    return ready;
  });
  return x11PrivacyInputReady;
}

export interface PrivacyInputMonitor {
  confirm(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
}

/** The existing signed helper runs in a separate, mask-owned observation mode.
 * Only fixed status words cross stdout; no key, text or pointer data leaves it.
 * Native hooks consume the initiating physical input, then fence injected input
 * before the local dialog opens. EOF/watchdog always unhooks.
 */
export async function watchPrivacyInput(
  localInput: () => void,
  failed: () => void,
  runtime?: {
    resolveBinary: () => Promise<string>;
    spawn: (binary: string) => ChildProcessWithoutNullStreams;
  },
  /** Physical pointer movement (never a lock trigger): the screen's notice brightens. */
  pointer: () => void = () => {},
  /** Native X11 window IDs of the privacy masks (kept above popups via SubstructureNotify). */
  maskWindowIds: readonly number[] = [],
): Promise<PrivacyInputMonitor> {
  const effectiveRuntime = runtime ?? {
    resolveBinary: async () => {
      if (process.platform === 'linux' && isX11Desktop()) {
        const script = resolveLinuxX11PrivacyInputScript();
        await access('/usr/bin/python3', constants.X_OK);
        await access(script, constants.R_OK);
        return script;
      }
      return resolveDesktopInputBinary();
    },
    spawn: (binary: string): ChildProcessWithoutNullStreams =>
      process.platform === 'linux' && isX11Desktop()
        ? spawn(
            '/usr/bin/python3',
            ['-I', '-u', binary, '--privacy-input', ...formatLinuxX11MaskWindowArgs(maskWindowIds)],
            {
              stdio: 'pipe',
              env: process.env,
            },
          )
        : spawn(binary, ['--privacy-input'], { stdio: 'pipe', windowsHide: true }),
  };
  const child = effectiveRuntime.spawn(await effectiveRuntime.resolveBinary());
  // Process close proves the OS has removed its hooks, unlike merely sending EOF.
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let stopped = false;
  let buffer = '';
  let pending: { expected: string; done(error?: Error): void } | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (stopped) return closed;
    stopped = true;
    clearInterval(heartbeat);
    pending?.done(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 1000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
    return closed;
  };
  const fail = () => {
    if (stopped) return;
    stop();
    failed();
  };
  const wait = (expected: string, command?: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (stopped || pending) return reject(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
      const timer = setTimeout(fail, 5000);
      pending = {
        expected,
        done(error) {
          clearTimeout(timer);
          pending = undefined;
          error ? reject(error) : resolve();
        },
      };
      if (command) child.stdin.write(`${command}\n`);
    });
  const ready = wait('ready');
  child.stderr.resume();
  child.on('error', fail);
  child.on('exit', fail);
  child.stdin.on('error', fail);
  child.stdout.on('data', (data: Buffer) => {
    if (stopped) return;
    buffer += data.toString();
    if (buffer.length > 1024) return fail();
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line === pending?.expected) pending.done();
      else if (line === 'local-input') localInput();
      else if (line === 'pointer') pointer();
      else return fail();
    }
  });
  heartbeat = setInterval(() => {
    if (child.stdin.writableLength > 1024) fail();
    else child.stdin.write('ping\n');
  }, 1000);
  try {
    await ready;
    return {
      confirm: () => wait('confirmed', 'confirm'),
      resume: () => wait('ready', 'resume'),
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}

export interface AwayGuardInputMonitor extends PrivacyInputMonitor {
  /** Ask the helper to lock now. Resolves true only once the OS reported the lock. */
  lock(): Promise<boolean>;
  /** Best-effort synchronous lock request for app shutdown; the helper also locks on EOF. */
  lockOnExit(): void;
}

/** `--away-guard`: the helper itself turns physical input or a dead Main into the system
 * lock; a slow Main does not lock. `stop()` releases it without a lock (the screen is
 * already locked, or remote desktop takes over the display). `ended` runs once: on the
 * confirmed lock, or when the helper is gone. The helper stops reading input as soon
 * as the lock is up and then exits.
 */
export async function watchAwayGuardInput(
  /**
   * `failure` is the helper's fixed word when it reported an unconfirmed lock, or
   * `unconfirmed` when it was asked to lock and went away without confirming it. No
   * failure and no lock: it went away without being asked (crashed, killed).
   */
  ended: (locked: boolean, failure?: string) => void,
  /** Fixed word naming what made the helper lock (key, click, heartbeat, …), for logs. */
  lockingBecause: (reason: string) => void = () => {},
  runtime = {
    resolveBinary: resolveDesktopInputBinary,
    spawn: (binary: string): ChildProcessWithoutNullStreams =>
      spawn(binary, ['--away-guard'], { stdio: 'pipe', windowsHide: true }),
  },
  /** Physical pointer movement (never a lock trigger): the screen's notice brightens. */
  pointer: () => void = () => {},
): Promise<AwayGuardInputMonitor> {
  const child = runtime.spawn(await runtime.resolveBinary());
  let finished = false;
  const closed = new Promise<void>((resolve) => child.once('close', () => {
    finished = true;
    resolve();
  }));
  let locked = false;
  let failure: string | undefined;
  /** Main asked for the lock; gone without confirming it, that lock failed. */
  let lockRequested = false;
  let watching = false;
  let reported = false;
  let lockedNow: (() => void) | undefined;
  const lockConfirmed = new Promise<void>((resolve) => {
    lockedNow = resolve;
  });
  const report = () => {
    if (reported || !watching) return;
    reported = true;
    clearInterval(heartbeat);
    if (!locked && (failure || lockRequested)) ended(false, failure ?? 'unconfirmed');
    else ended(locked);
  };
  let buffer = '';
  let settleReady: ((error?: Error) => void) | undefined;
  const readyPromise = new Promise<void>((resolve, reject) => {
    settleReady = (error) => {
      settleReady = undefined;
      if (error) reject(error);
      else resolve();
    };
  });
  const readyTimer = setTimeout(
    () => settleReady?.(new Error('DESKTOP_PRIVACY_UNAVAILABLE')),
    5000,
  );
  const write = (command: string) => {
    if (child.stdin.writable) child.stdin.write(`${command}\n`);
  };
  const heartbeat = setInterval(() => write('ping'), 1000);
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.on('error', () => settleReady?.(new Error('DESKTOP_PRIVACY_UNAVAILABLE')));
  child.stdout.on('data', (data: Buffer) => {
    buffer += data.toString();
    if (buffer.length > 1024) buffer = '';
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      // Old Windows helpers treat unknown switches as ordinary input mode and
      // also print ready; require a mode-specific acknowledgement before masking.
      if (line === (process.platform === 'win32' ? 'away-ready' : 'ready')) {
        settleReady?.();
      } else if (/^reason [a-z-]{1,16}$/.test(line)) {
        lockingBecause(line.slice('reason '.length));
      } else if (line === 'pointer') {
        if (!locked) pointer();
      } else if (/^lock-failed( [a-z-]{1,16})?$/.test(line)) {
        failure = line.slice('lock-failed '.length) || 'unknown';
        // macOS exits after failure; Windows retains its physical-input fence.
        if (process.platform !== 'win32') finished = true;
      } else if (line === 'locked') {
        finished = true;
        locked = true;
        lockedNow?.();
        report();
      } else if (line === 'permission') {
        finished = true;
        settleReady?.(new Error('DESKTOP_ACCESSIBILITY_REQUIRED'));
      } else if (line === 'error' || line === 'released') {
        finished = true;
      }
      // Windows lock-failed retains the helper and its input hooks; the bounded
      // lock() call reports failure without removing them.
    }
  });
  void closed.then(() => {
    clearTimeout(readyTimer);
    clearInterval(heartbeat);
    settleReady?.(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
    report();
  });
  const finish = (command: 'lock' | 'release', timeoutMs: number): Promise<void> => {
    // Once locked, the helper has stopped reading input and is exiting by itself.
    if (locked) return Promise.resolve();
    if (command === 'lock') lockRequested = true;
    write(command);
    let timer: ReturnType<typeof setTimeout>;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        // Windows keeps its physical-input hooks when locking fails. Killing it
        // here would undo that protection while the desktop remains unlocked.
        if (process.platform === 'win32' && command === 'lock') resolve();
        else child.kill();
      }, timeoutMs);
      timer.unref();
    });
    return Promise.race([closed, lockConfirmed, timedOut]).finally(() => clearTimeout(timer));
  };
  try {
    await readyPromise;
    // Main can resume after the helper has already locked/exited. Do not publish
    // that dead input shield or call ended before the caller has its monitor.
    if (finished) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  }
  watching = true;
  return {
    confirm: () => Promise.reject(new Error('DESKTOP_PRIVACY_UNAVAILABLE')),
    resume: () => Promise.reject(new Error('DESKTOP_PRIVACY_UNAVAILABLE')),
    stop: () => finish('release', 2000),
    lock: async () => {
      // A timeout returns failure; Windows keeps its hooks until confirmed lock.
      // macOS tries the system lock, then the shortcut: about 5 s at worst.
      await finish('lock', 8000);
      return locked;
    },
    lockOnExit: () => {
      lockRequested = true;
      write('lock');
    },
  };
}
