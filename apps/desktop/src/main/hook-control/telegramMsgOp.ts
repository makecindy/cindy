import {
  MESSAGE_OP_ERROR_BINDING_REVOKED,
  MESSAGE_OP_ERROR_MESSAGE_NOT_OWNED,
  MESSAGE_OP_ERROR_OUTCOME_UNKNOWN,
  MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE,
  MESSAGE_OP_ERROR_RATE_LIMITED,
  MESSAGE_OP_ERROR_TURN_UNAVAILABLE,
  MESSAGE_OP_ERROR_UNSUPPORTED_PARAMETERS,
  type HookMessage,
  type MessageOpResultPayload,
} from '@cindy/slack-hook-protocol';

export const TELEGRAM_MSG_OP_RESULT_TIMEOUT_MS = 30_000;

export const TELEGRAM_OP_MARKER = {
  progress: ':progress:',
  final: ':final:',
  card: ':card:',
  notice: ':notice:',
} as const;

export function isTelegramTurnOpId(opId: string): boolean {
  return Object.values(TELEGRAM_OP_MARKER).some((marker) => opId.includes(marker));
}

export type MsgOpSendFn = (m: HookMessage) => boolean;

export interface MsgOpResultRouter {
  request(
    connectionId: string,
    send: MsgOpSendFn,
    message: HookMessage,
    opId: string,
    timeoutMs?: number,
  ): Promise<MessageOpResultPayload | null>;
  settle(payload: MessageOpResultPayload): boolean;
  failConnection(connectionId: string): void;
  failAll(): void;
}

export function createMsgOpResultRouter(): MsgOpResultRouter {
  const waiters = new Map<
    string,
    { connectionId: string; settle: (r: MessageOpResultPayload | null) => void }
  >();
  return {
    request(connectionId, send, message, opId, timeoutMs = TELEGRAM_MSG_OP_RESULT_TIMEOUT_MS) {
      return new Promise((resolve) => {
        waiters.get(opId)?.settle(null);
        const timer = setTimeout(() => settle(null), timeoutMs);
        timer.unref?.();
        const settle = (result: MessageOpResultPayload | null): void => {
          clearTimeout(timer);
          if (waiters.get(opId)?.settle === settle) waiters.delete(opId);
          resolve(result);
        };
        waiters.set(opId, { connectionId, settle });
        let transmitted = false;
        try {
          transmitted = send(message);
        } catch {
          transmitted = false;
        }
        if (!transmitted) settle(null);
      });
    },
    settle(payload) {
      const waiter = waiters.get(payload.opId);
      if (!waiter) return false;
      waiter.settle(payload);
      return true;
    },
    failConnection(connectionId) {
      for (const waiter of [...waiters.values()]) {
        if (waiter.connectionId === connectionId) waiter.settle(null);
      }
    },
    failAll() {
      for (const waiter of [...waiters.values()]) waiter.settle(null);
    },
  };
}

export class TelegramMsgOpError extends Error {
  readonly name = 'TelegramMsgOpError';
  constructor(
    message: string,
    readonly errorCode?: number,
    readonly retryAfterSec?: number,
    readonly serverCode?: string,
  ) {
    super(message);
  }
}

export const MSG_OP_UNKNOWN_REPLAYS = 2;

export function isMsgOpOutcomeUnknown(result: MessageOpResultPayload | null): boolean {
  return result === null || result.errorCode === MESSAGE_OP_ERROR_OUTCOME_UNKNOWN;
}

const STOP_CODES: ReadonlySet<string> = new Set([
  MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE,
  MESSAGE_OP_ERROR_TURN_UNAVAILABLE,
  MESSAGE_OP_ERROR_UNSUPPORTED_PARAMETERS,
  MESSAGE_OP_ERROR_MESSAGE_NOT_OWNED,
  MESSAGE_OP_ERROR_BINDING_REVOKED,
]);

export function isMsgOpStopCode(result: MessageOpResultPayload): boolean {
  return typeof result.errorCode === 'string' && STOP_CODES.has(result.errorCode);
}

export function msgOpErrorFromResult(result: MessageOpResultPayload): TelegramMsgOpError {
  const rateLimited =
    result.errorCode === MESSAGE_OP_ERROR_RATE_LIMITED || typeof result.retryAfterMs === 'number';
  const errorCode =
    typeof result.channelErrorCode === 'number'
      ? result.channelErrorCode
      : rateLimited
        ? 429
        : undefined;
  const retryAfterSec =
    typeof result.retryAfterMs === 'number' ? result.retryAfterMs / 1000 : undefined;
  return new TelegramMsgOpError(
    `telegram msg.op ${result.opId} failed: ${errorCode ?? ''} ${result.error ?? result.errorCode ?? 'unknown'}`.trim(),
    errorCode,
    retryAfterSec,
    result.errorCode ?? undefined,
  );
}

export function abortableSleep(signal: AbortSignal): (ms: number) => Promise<void> {
  return (ms) =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      timer.unref?.();
      function done(): void {
        signal.removeEventListener('abort', done);
        clearTimeout(timer);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
}
