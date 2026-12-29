import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { remoteSessionStore } from './remoteSessionStore';

export function captureRemoteInputStop(
  input: Pick<MobileMakerTransport['input'], 'stop'>,
  deviceId: string,
  sessionId: string,
  queueOptions?: { keepQueue?: boolean; pauseQueue?: boolean },
) {
  const expectedClearBoundaryMs = remoteSessionStore.getInputClearBoundary(deviceId, sessionId);
  const options = {
    ...queueOptions,
    ...(expectedClearBoundaryMs !== undefined ? { expectedClearBoundaryMs } : {}),
  };
  return () => input.stop(sessionId, options);
}
