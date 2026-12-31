import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdtempSync, readlinkSync, realpathSync, rmSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { windowsProfileWindow } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import { cutoverScope } from '../../../desktop/src/main/host-cutover-launch.js';
import { isHeldProfileSingleton, observeProfileSingleton } from './profile-coexistence.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

function singletonLockIdentity(profile: string, pid: number) {
  if (process.platform === 'win32') return String(windowsProfileWindow(profile, pid));
  if (process.platform !== 'darwin') throw new AdmissionError('HANDOVER_UNVERIFIED');
  const lock = join(profile, 'SingletonLock');
  const first = lstatSync(lock, { bigint: true });
  if (!first.isSymbolicLink() || !first.ino || !readlinkSync(lock).endsWith('-' + pid))
    throw new AdmissionError('WRITER_STILL_RUNNING');
  return [first.dev, first.ino, first.birthtimeNs].join('/');
}

export function captureSingletonLock(profile: string, pid: number) {
  const lock = singletonLockIdentity(profile, pid);
  return () => lock === singletonLockIdentity(profile, pid);
}

export interface StartupBarrier {
  readonly signal: AbortSignal;
  readonly singletonPid?: number;
  assertCurrent(): void;
  release(): Promise<void>;
}

function launchSingleton(profile: string, parkedUserData?: string) {
  const layout = hostRuntimeLayout();
  if (!layout.electronBinary) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const script = join(dirname(layout.credentialScript), 'profile-singleton.cjs');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'CINDY_SINGLETON_USER_DATA_PARK', 'CINDY_SINGLETON_PIN_BINARY'].includes(name)));
  if (parkedUserData) env.CINDY_SINGLETON_USER_DATA_PARK = parkedUserData;
  if (process.platform === 'win32' && layout.directoryPinBinary) {
    env.CINDY_SINGLETON_PIN_BINARY = layout.directoryPinBinary;
  }
  return spawn(layout.electronBinary, [script, profile], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, env,
  });
}

export interface StartupBarrierOverrides {
  platform?: NodeJS.Platform;
  acquireWindowsMutex?: typeof acquireWindowsPackagedInstanceBarrier;
  createParkedUserDataDir?: () => string;
}

export async function acquireDesktopStartupBarrier(
  profile: string,
  launch?: (directory: string) => ChildProcess,
  overrides?: StartupBarrierOverrides,
): Promise<StartupBarrier> {
  const platform = overrides?.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'win32') throw new AdmissionError('HANDOVER_UNVERIFIED');
  const scope = cutoverScope(profile);
  const windowsScope = { userDataDir: realpathSync.native(profile), programName: BRAND_IDENTITY.executableName };
  const acquireWindowsMutex = overrides?.acquireWindowsMutex ?? acquireWindowsPackagedInstanceBarrier;
  const createParkedUserDataDir = overrides?.createParkedUserDataDir ?? (() => mkdtempSync(join(tmpdir(), 'cindy-singleton-park-')));
  const startupMutex = platform === 'win32' ? await acquireWindowsMutex(windowsScope) : undefined;
  let parkedUserData: string | undefined;
  const cleanupParkedUserData = () => {
    if (!parkedUserData) return;
    try { rmSync(parkedUserData, { recursive: true, force: true }); } catch {}
  };
  let child: ChildProcess;
  try {
    if (platform === 'win32' && (!launch || overrides?.createParkedUserDataDir)) {
      parkedUserData = createParkedUserDataDir();
    }
    child = launch ? launch(profile) : launchSingleton(profile, parkedUserData);
  } catch (error) {
    cleanupParkedUserData();
    await startupMutex?.release();
    throw error;
  }
  const lifetime = new AbortController();
  const lost = () => lifetime.abort(new AdmissionError('HANDOVER_UNVERIFIED'));
  child.once('disconnect', lost);
  child.once('exit', lost);
  child.on('error', lost);
  const exited = new Promise<void>(resolve => child.once(child.pid ? 'exit' : 'close', () => resolve()));
  void exited.finally(cleanupParkedUserData);
  const exitsWithin = (ms: number) => new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    void exited.then(() => { clearTimeout(timer); resolve(true); });
  });
  const release = async (patience = 10_000) => {
    try {
      if (child.pid && child.connected) child.disconnect();
      if (await exitsWithin(patience)) return;
      child.kill('SIGKILL');
      await exitsWithin(3000);
    } finally {
      cleanupParkedUserData();
    }
  };
  let mutexReleased = false;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 60_000);
  try {
    const result = await Promise.race([
      once(child, 'message', { signal: controller.signal }).then(([message]) => message),
      exited.then(() => null),
    ]);
    if (result === 'in-use') throw new AdmissionError('WRITER_STILL_RUNNING');
    if (result !== 'acquired' || !child.pid || !child.connected) throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (platform === 'win32') {
      if (!startupMutex?.isHeld()) throw new AdmissionError('HANDOVER_UNVERIFIED');
      await startupMutex.release();
      mutexReleased = true;
      let verified = false;
      const probe = await acquireWindowsMutex({
        ...windowsScope,
        verifyClientOwner: async pid => (verified = pid === child.pid && child.connected),
      });
      try {
        if (!verified || !probe.isHeld()) throw new AdmissionError('HANDOVER_UNVERIFIED');
      } finally { await probe.release(); }
    }
    if (scope !== cutoverScope(profile)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    lifetime.signal.throwIfAborted();
    observeProfileSingleton(profile, child, lifetime.signal, captureSingletonLock(profile, child.pid));
    const recheck = () => {
      if (!isHeldProfileSingleton(child.pid!, profile)) lost();
    };
    if (platform === 'darwin') {
      const monitor = watch(profile, { persistent: false, signal: lifetime.signal }, (event, name) => {
        if (name === null || name === 'SingletonLock' || event === 'rename') recheck();
      });
      monitor.on('error', lost);
    }
    const physicalCheck = setInterval(recheck, 250).unref();
    lifetime.signal.addEventListener('abort', () => clearInterval(physicalCheck), { once: true });
    const assertCurrent = () => {
      recheck();
      lifetime.signal.throwIfAborted();
    };
    assertCurrent();
    return { singletonPid: child.pid, signal: lifetime.signal, assertCurrent, release: () => release() };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await release(3000);
    throw error;
  } finally {
    if (!mutexReleased) await startupMutex?.release();
    clearTimeout(deadline);
    controller.abort();
  }
}
