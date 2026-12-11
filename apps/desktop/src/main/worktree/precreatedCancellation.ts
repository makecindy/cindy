import { createPrecreatedCancellation } from './precreatedCancellationCore.js';
import { app } from 'electron';
import { getActiveDataOwnerPushStamp } from '../appSessionState.js';

const desktopCancellation = createPrecreatedCancellation({
  app: { getPath: (name) => app.getPath(name) },
  readOwnerId: () => getActiveDataOwnerPushStamp().dataOwnerId,
});
type Instance = typeof desktopCancellation;

export function withPrecreatedSessionOperationLock<T>(
  sessionId: string,
  task: () => Promise<T>,
  assertWriteAllowed?: () => void,
): Promise<T> {
  return desktopCancellation.withPrecreatedSessionOperationLock(sessionId, task, assertWriteAllowed);
}

export function assertPrecreatedSessionNotCancelled(...args: Parameters<Instance['assertPrecreatedSessionNotCancelled']>): ReturnType<Instance['assertPrecreatedSessionNotCancelled']> {
  return desktopCancellation.assertPrecreatedSessionNotCancelled(...args);
}

export function sealPrecreatedSessionCancellation(...args: Parameters<Instance['sealPrecreatedSessionCancellation']>): ReturnType<Instance['sealPrecreatedSessionCancellation']> {
  return desktopCancellation.sealPrecreatedSessionCancellation(...args);
}
