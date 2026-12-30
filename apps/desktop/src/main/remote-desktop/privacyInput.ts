import { app } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { closeSync, constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { openMacAwaySignal, type MacAwaySignal } from '../macosDesktopBlur';
import { resolveDesktopInputBinary } from './inputHost';
import { isX11Desktop } from './linuxInput';
import { holdSystemLockShortcut } from './systemLockShortcut';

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
  watchLock?(handle: Buffer): boolean;
  verifyCoverage?(handles: readonly Buffer[]): Promise<boolean>;
  confirm(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
}

export async function watchPrivacyInput(
  localInput: () => void,
  failed: () => void,
  runtime?: {
    resolveBinary: () => Promise<string>;
    spawn: (binary: string) => ChildProcessWithoutNullStreams;
  },
  pointer: () => void = () => {},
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
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let stopped = false;
  let exited = false;
  let watching = false;
  let buffer = '';
  let pending: { expected: string; done(error?: Error): void } | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let coverageDeadline: ReturnType<typeof setTimeout> | undefined;
  const stop = (error = new Error('DESKTOP_PRIVACY_UNAVAILABLE')) => {
    if (stopped) return closed;
    stopped = true;
    clearInterval(heartbeat);
    clearTimeout(coverageDeadline);
    pending?.done(error);
    child.stdin.end();
    if (!exited) {
      const timer = setTimeout(() => child.kill(), 1000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
    return closed;
  };
  const fail = (error = new Error('DESKTOP_PRIVACY_UNAVAILABLE')) => {
    if (stopped) return;
    stop(error);
    if (watching) failed();
  };
  const wait = (expected: string, command?: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (stopped || pending) return reject(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
      const opening = process.platform === 'win32' && (!command || expected === 'covered');
      const timer = setTimeout(
        () => fail(opening ? new Error('DESKTOP_PRIVACY_TIMEOUT') : undefined),
        5000,
      );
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
  const renewCoverage = () => {
    clearTimeout(coverageDeadline);
    coverageDeadline = setTimeout(() => fail(), 2500);
    coverageDeadline.unref();
  };
  const verifyCoverage = async (handles: readonly Buffer[]) => {
    if (!handles.length || handles.length > 32 || coverageDeadline) return false;
    const ids = handles.map((handle) => {
      if (handle.length === 8) return handle.readBigUInt64LE();
      if (handle.length === 4) return BigInt(handle.readUInt32LE());
      return 0n;
    });
    if (ids.includes(0n) || new Set(ids).size !== ids.length) return false;
    await wait('covered', `cover ${process.pid} ${ids.join(',')}`);
    return !stopped;
  };
  const ready = wait('ready');
  child.stderr.resume();
  child.on('error', () => fail());
  child.on('exit', () => {
    exited = true;
    if (watching) fail();
  });
  child.on('close', () => fail());
  if (process.platform === 'win32') {
    child.stdout.on('end', () => fail());
    child.stdout.on('error', () => fail());
  }
  child.stdin.on('error', () => fail());
  child.stdout.on('data', (data: Buffer) => {
    if (stopped) return;
    buffer += data.toString();
    if (buffer.length > 1024) return fail();
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line === pending?.expected) {
        if (line === 'covered') renewCoverage();
        pending.done();
      } else if (line === 'guarded' && coverageDeadline) renewCoverage();
      else if (line === 'local-input') localInput();
      else if (line === 'pointer') pointer();
      else if (line === 'permission') return fail(new Error('DESKTOP_ACCESSIBILITY_REQUIRED'));
      else return fail();
    }
  });
  heartbeat = setInterval(() => {
    if (exited) return;
    if (child.stdin.writableLength > 1024) fail();
    else child.stdin.write('ping\n');
  }, 1000);
  try {
    await ready;
    if (stopped || exited) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    watching = true;
    return {
      ...(process.platform === 'win32' ? { verifyCoverage } : {}),
      confirm: () => wait('confirmed', 'confirm'),
      resume: () => wait('ready', 'resume'),
      stop: () => stop(),
    };
  } catch (error) {
    stop();
    throw error;
  }
}

export interface AwayGuardInputMonitor extends PrivacyInputMonitor {
  lock(): Promise<boolean>;
  lockOnExit(): void;
}

export async function watchAwayGuardInput(
  ended: (locked: boolean, failure?: string) => void,
  lockingBecause: (reason: string) => void = () => {},
  runtime: {
    resolveBinary(): Promise<string>;
    openSignal?(): MacAwaySignal | null;
    spawn(binary: string, writeFd?: number): ChildProcessWithoutNullStreams;
  } = {
    resolveBinary: resolveDesktopInputBinary,
    openSignal: openMacAwaySignal,
    spawn: (binary, writeFd) => writeFd === undefined
      ? spawn(binary, ['--away-guard'], { stdio: 'pipe', windowsHide: true })
      : spawn(binary, ['--away-guard', '--lock-signal'], {
          stdio: ['pipe', 'pipe', 'pipe', writeFd],
        }) as ChildProcessWithoutNullStreams,
  },
  pointer: () => void = () => {},
): Promise<AwayGuardInputMonitor> {
  const binary = await runtime.resolveBinary();
  const releaseLockShortcut = process.platform === 'darwin' ? holdSystemLockShortcut() : null;
  let child: ChildProcessWithoutNullStreams;
  let signal: MacAwaySignal | null | undefined;
  try {
    if (process.platform === 'darwin') signal = runtime.openSignal?.();
    child = runtime.spawn(binary, signal?.writeFd);
  } catch (error) {
    releaseLockShortcut?.();
    throw error;
  } finally {
    if (signal) closeSync(signal.writeFd);
  }
  let finished = false;
  const closed = new Promise<void>((resolve) => child.once('close', () => {
    finished = true;
    releaseLockShortcut?.();
    resolve();
  }));
  let locked = false;
  let failure: string | undefined;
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
      if (line === (process.platform === 'win32' ? 'away-ready' : 'ready')) {
        settleReady?.();
      } else if (/^reason [a-z-]{1,16}$/.test(line)) {
        lockingBecause(line.slice('reason '.length));
      } else if (line === 'pointer') {
        if (!locked) pointer();
      } else if (/^lock-failed( [a-z-]{1,16})?$/.test(line)) {
        failure = line.slice('lock-failed '.length) || 'unknown';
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
    }
  });
  void closed.then(() => {
    clearTimeout(readyTimer);
    clearInterval(heartbeat);
    settleReady?.(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
    report();
  });
  const finish = (command: 'lock' | 'release', timeoutMs: number): Promise<void> => {
    if (locked) return Promise.resolve();
    if (command === 'lock') lockRequested = true;
    write(command);
    let timer: ReturnType<typeof setTimeout>;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        if (process.platform === 'win32' && command === 'lock') resolve();
        else child.kill();
      }, timeoutMs);
      timer.unref();
    });
    return Promise.race([closed, lockConfirmed, timedOut]).finally(() => clearTimeout(timer));
  };
  try {
    await readyPromise;
    if (finished) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  } catch (error) {
    child.kill();
    await closed;
    releaseLockShortcut?.();
    throw error;
  }
  watching = true;
  return {
    ...(signal && { watchLock: signal.watchLock }),
    confirm: () => Promise.reject(new Error('DESKTOP_PRIVACY_UNAVAILABLE')),
    resume: () => Promise.reject(new Error('DESKTOP_PRIVACY_UNAVAILABLE')),
    stop: () => finish('release', 2000),
    lock: async () => {
      await finish('lock', 8000);
      return locked;
    },
    lockOnExit: () => {
      lockRequested = true;
      write('lock');
    },
  };
}
