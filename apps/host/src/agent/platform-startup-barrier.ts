import { spawn } from 'node:child_process';
import { once } from 'node:events';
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
  if (process.platform === 'win32') {
    const lease = await acquireWindowsPackagedInstanceBarrier({ userDataDir: profile, programName: BRAND_IDENTITY.executableName });
    return {
      assertCurrent() { if (!lease.isHeld()) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
      release: lease.release,
    };
  }
  if (process.platform !== 'darwin') throw new AdmissionError('HANDOVER_UNVERIFIED');
  const layout = hostRuntimeLayout();
  if (!layout.electronBinary) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const script = join(dirname(layout.credentialScript), 'profile-singleton.cjs');
  const child = spawn(layout.electronBinary, [script, profile], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH'].includes(name))),
  });
  const exited = once(child, 'close');
  void exited.catch(() => {});
  const release = async () => {
    if (child.connected) child.disconnect();
    try { await exited; } catch { }
  };
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 10_000);
  try {
    const result = await Promise.race([
      once(child, 'message', { signal: controller.signal }).then(([message]) => message),
      exited.then(() => null),
    ]);
    if (result === 'in-use') throw new AdmissionError('WRITER_STILL_RUNNING');
    if (result !== 'acquired' || !child.pid || !child.connected) throw new AdmissionError('HANDOVER_UNVERIFIED');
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
    clearTimeout(deadline);
    controller.abort();
  }
}
