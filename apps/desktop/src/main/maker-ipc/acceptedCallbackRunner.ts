import { createLogger } from '../logger.js';

const defaultLog = createLogger('maker-ipc');

export interface AcceptedCallbackLogger {
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

export class AcceptedCallbackDispatchCancelled extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcceptedCallbackDispatchCancelled';
  }
}

export class AcceptedInputRejected extends AcceptedCallbackDispatchCancelled {}

export async function runAcceptedCallback(
  callback: (() => void | Promise<void>) | undefined,
  sessionId: string,
  clientId: string,
  log: AcceptedCallbackLogger = defaultLog,
): Promise<void> {
  if (!callback) return;
  try {
    await callback();
  } catch (err) {
    if (err instanceof AcceptedCallbackDispatchCancelled) {
      log.warn('accepted callback cancelled this dispatch', {
        sessionId,
        clientId,
        err: err.message,
      });
      throw err;
    }
    log.warn('accepted callback failed', {
      sessionId,
      clientId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function runAcceptedRollback(
  callback: (() => void | Promise<void>) | undefined,
  sessionId: string,
  clientId: string,
  log: AcceptedCallbackLogger = defaultLog,
): Promise<void> {
  if (!callback) return;
  try {
    await callback();
  } catch (err) {
    log.warn('accepted rollback failed', {
      sessionId,
      clientId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
