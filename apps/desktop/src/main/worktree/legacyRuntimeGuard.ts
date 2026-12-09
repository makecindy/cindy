import { app } from 'electron';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';

import { acquireWindowsPackagedInstanceBarrier } from '../windowsPackagedInstanceBarrier';

export async function withLegacyWorktreeRuntimeGuard<T>(task: (isHeld: () => boolean) => Promise<T>): Promise<T> {
  if (process.platform !== 'win32' || app.isPackaged !== false) return task(() => true);
  const lease = await acquireWindowsPackagedInstanceBarrier({
    userDataDir: app.getPath('userData'), programName: BRAND_IDENTITY.executableName,
  });
  try { return await task(() => lease.isHeld()); } finally { await lease.release(); }
}
