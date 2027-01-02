import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { TurnStopTrigger } from '@cindy/maker-shared/turn-end';
import { remoteSessionStore } from './remoteSessionStore';

export function captureRemoteInputStop(
  input: Pick<MobileMakerTransport['input'], 'stop'>,
  deviceId: string,
  sessionId: string,
  queueOptions?: { keepQueue?: boolean; pauseQueue?: boolean; stopTrigger?: TurnStopTrigger },
) {
  const expectedClearBoundaryMs = remoteSessionStore.getInputClearBoundary(deviceId, sessionId);
  const options = {
    ...queueOptions,
    ...(expectedClearBoundaryMs !== undefined ? { expectedClearBoundaryMs } : {}),
  };
  return () => input.stop(sessionId, options);
}
