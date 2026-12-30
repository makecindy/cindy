import { createHash, randomUUID } from 'node:crypto';
import type { Session } from '@cindy/maker-core';
import { createLogger } from '../logger';

const log = createLogger('explicit-stop');
const OBSERVATION_MS = 30_000;
type LiveSession = Pick<Session, 'abort' | 'getStatus' | 'getTurnGeneration' | 'hasStartedClosing'
  | 'isTurnRunning' | 'getTurnControlSnapshot'>;
type StopStage = 'received' | 'lookup-found' | 'lookup-missing' | 'lookup-unavailable'
  | 'abort-issued' | 'abort-returned' | 'abort-rejected' | 'abort-unconfirmed'
  | 'observation-unavailable' | 'closed' | 'close-unconfirmed' | 'turn-idle' | 'turn-replaced' | 'turn-unconfirmed';

export type StopDiagnostic = (stage: StopStage, generation?: number) => void;

export function receiveExplicitStop(sessionId: string, remote: boolean, opts: unknown): StopDiagnostic {
  const supplied = opts && typeof opts === 'object' && 'stopRequestId' in opts ? opts.stopRequestId : null;
  const request = typeof supplied === 'string' && /^[0-9a-f]{8}$/i.test(supplied)
    ? supplied : randomUUID().slice(0, 8);
  const session = createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
  const source = remote ? 'device-link' : 'desktop';
  const record: StopDiagnostic = (stage, generation) => {
    log.info('explicit stop ' + JSON.stringify({ request, session, source, stage, generation }));
  };
  record('received');
  return record;
}

export async function observeExplicitAbort(session: LiveSession, record: StopDiagnostic): Promise<void> {
  const generation = session.getTurnGeneration();
  let pending = true;
  record('abort-issued', generation);
  const timer = setTimeout(() => {
    if (pending) record('abort-unconfirmed', generation);
    try {
      if (session.getTurnGeneration() !== generation) record('turn-replaced', generation);
      else if (session.getStatus() === 'closed') record('closed', generation);
      else if (session.hasStartedClosing()) record('close-unconfirmed', generation);
      else if (session.isTurnRunning() || session.getTurnControlSnapshot().active) record('turn-unconfirmed', generation);
      else record('turn-idle', generation);
    } catch {
      record('observation-unavailable', generation);
    }
  }, OBSERVATION_MS);
  timer.unref();
  try {
    await session.abort();
    record('abort-returned', generation);
  } catch (error) {
    record('abort-rejected', generation);
    throw error;
  } finally {
    pending = false;
  }
}

export async function confirmSessionStop(
  session: Pick<Session, 'wasStopRejected'>,
  abort: () => Promise<void>,
): Promise<void> {
  await abort();
  if (session.wasStopRejected()) throw new Error('Stop request was rejected');
  await new Promise<void>(resolve => setImmediate(resolve));
}
