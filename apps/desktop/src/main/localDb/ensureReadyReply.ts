import { isSqliteCorruption } from './client/sqliteCorruption.js';
import { performance } from 'node:perf_hooks';

import { issueLocalDbFatalDetails } from './fatalDetailsClipboard.js';
import {
  GUEST_ADOPTION_DECISION_REQUIRED,
  GUEST_ADOPTION_FAILED,
  type GuestAdoptionOffer,
} from '../../shared/guestAdoption.js';

export type EnsureReadyReply =
  | { ready: true }
  | { ready: false; error: { code: string; message: string } }
  | { ready: false; guestAdoption: GuestAdoptionOffer };

function isGuestAdoptionReply(result: EnsureReadyReply): boolean {
  return (
    !result.ready &&
    ('guestAdoption' in result ||
      result.error.code === GUEST_ADOPTION_FAILED ||
      result.error.code === GUEST_ADOPTION_DECISION_REQUIRED)
  );
}

interface EnsureReadyReplyDeps {
  run: (userId: string) => Promise<EnsureReadyReply>;
  record: (result: EnsureReadyReply) => void;
  log: { info: (line: string) => void; warn: (line: string) => void; error: (line: string) => void };
}

export async function replyToEnsureReady(userId: unknown, deps: EnsureReadyReplyDeps): Promise<EnsureReadyReply> {
  const { run, record, log } = deps;
  const startedAt = performance.now();
  const finish = (result: EnsureReadyReply): EnsureReadyReply => {
    record(result);
    if (!isGuestAdoptionReply(result)) issueLocalDbFatalDetails(result);
    return result;
  };
  log.info(JSON.stringify({
    event: 'localDb.ipc.ensure-ready.recv',
    userId: typeof userId === 'string' ? userId : `<${typeof userId}>`,
  }));
  if (typeof userId !== 'string' || !userId) {
    log.warn(JSON.stringify({ event: 'localDb.ipc.ensure-ready.reject', reason: 'invalid userId' }));
    return finish({ ready: false, error: { code: 'DB_INIT_FAILED', message: 'invalid userId' } });
  }
  let result: EnsureReadyReply;
  try {
    result = await run(userId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(JSON.stringify({ event: 'localDb.ipc.ensure-ready.failed', userId, error: message }));
    result = { ready: false, error: { code: isSqliteCorruption(err) ? 'DB_RUNTIME_CORRUPT' : 'DB_INIT_FAILED', message } };
  }
  finish(result);
  log.info(JSON.stringify({
    event: 'localDb.ipc.ensure-ready.done',
    userId,
    ready: result.ready,
    elapsedMs: Math.round(performance.now() - startedAt),
    ...(result.ready ? {} : 'guestAdoption' in result ? { guestAdoption: 'decision-required' } : { error: result.error }),
  }));
  return result;
}
