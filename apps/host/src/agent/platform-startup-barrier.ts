import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

export interface StartupBarrier {
  readonly singletonPid?: number;
  assertCurrent(): void;
  release(): Promise<void>;
}

export async function acquireDesktopStartupBarrier(profile: string): Promise<StartupBarrier> {
  if (process.platform !== 'darwin' && process.platform !== 'win32') throw new AdmissionError('HANDOVER_UNVERIFIED');
  const layout = hostRuntimeLayout();
  if (!layout.electronBinary) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const windowsScope = { userDataDir: realpathSync.native(profile), programName: BRAND_IDENTITY.executableName };
  const startupMutex = process.platform === 'win32' ? await acquireWindowsPackagedInstanceBarrier(windowsScope) : undefined;
  const script = join(dirname(layout.credentialScript), 'profile-singleton.cjs');
  let child: ChildProcess;
  try {
    child = spawn(layout.electronBinary, [script, profile], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH'].includes(name))),
    });
  } catch (error) {
    await startupMutex?.release();
    throw error;
  }
  const exited = once(child, 'exit');
  void exited.catch(() => {});
  const release = async () => {
    if (child.connected) child.disconnect();
    try { await exited; } catch { }
  };
  let mutexReleased = false;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 10_000);
  try {
    const result = await Promise.race([
      once(child, 'message', { signal: controller.signal }).then(([message]) => message),
      exited.then(() => null),
    ]);
    if (result === 'in-use') throw new AdmissionError('WRITER_STILL_RUNNING');
    if (result !== 'acquired' || !child.pid || !child.connected) throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (process.platform === 'win32') {
      if (!startupMutex?.isHeld()) throw new AdmissionError('HANDOVER_UNVERIFIED');
      await startupMutex.release();
      mutexReleased = true;
      let verified = false;
      const probe = await acquireWindowsPackagedInstanceBarrier({
        ...windowsScope,
        verifyClientOwner: async pid => (verified = pid === child.pid && child.connected),
      });
      try {
        if (!verified || !probe.isHeld()) throw new AdmissionError('HANDOVER_UNVERIFIED');
      } finally { await probe.release(); }
    }
    return {
      singletonPid: child.pid,
      assertCurrent() {
        if (!child.connected || child.exitCode !== null || child.signalCode !== null) throw new AdmissionError('HANDOVER_UNVERIFIED');
      },
      release,
    };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await release();
    throw error;
  } finally {
    if (!mutexReleased) await startupMutex?.release();
    clearTimeout(deadline);
    controller.abort();
  }
}
