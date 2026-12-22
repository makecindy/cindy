import {
  makeMessageOp,
  MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE,
  MESSAGE_OP_ERROR_RATE_LIMITED,
  type MessageOpAction,
  type MessageOpPurpose,
  type MessageOpResultPayload,
} from '@cindy/slack-hook-protocol';
import {
  formatSharedBotPlainSignature,
  startFeishuTurnCarrier,
  type FeishuStreamingDeps,
} from '@cindy/im';

import {
  abortableSleep,
  isMsgOpOutcomeUnknown,
  isMsgOpStopCode,
  MSG_OP_UNKNOWN_REPLAYS,
  TELEGRAM_OP_MARKER,
  type MsgOpResultRouter,
  type MsgOpSendFn,
} from './telegramMsgOp.js';
import {
  isClientFinalEligible,
  type ClientFinalInput,
  type OfficialTelegramTurnCarrier,
} from './telegramTurnCarrier.js';

const CLIENT_FINAL_TIMEOUT_MS = 120_000;
const FINAL_RATE_LIMIT_RETRIES = 3;
const FINAL_RATE_LIMIT_MAX_WAIT_MS = 10_000;

class FeishuMsgOpError extends Error {
  readonly name = 'FeishuMsgOpError';
}

export interface OfficialFeishuTurnCarrierDeps {
  connectionId: string;
  requestId: string;
  externalKey: string;
  directMessage?: boolean;
  ownerName?: string | null;
  locale?: string;
  getSend: () => MsgOpSendFn | undefined;
  router: MsgOpResultRouter;
  log: { info(msg: string): void; warn(msg: string): void };
  resultTimeoutMs?: number;
}

export function createOfficialFeishuTurnCarrier(
  deps: OfficialFeishuTurnCarrierDeps,
): OfficialTelegramTurnCarrier {
  const { connectionId, requestId, externalKey, router, log } = deps;
  let closed = false;
  let progressStopped = false;
  let turnStopped = false;
  let progressSendSeq = 0;
  let progressEditSeq = 0;
  let unresolvedProgressSend: { opId: string; action: MessageOpAction } | null = null;
  const finalAttempt = new Map<number, number>();
  const abort = new AbortController();
  const sleep = abortableSleep(abort.signal);
  const isLive = (): boolean => !closed && !turnStopped;
  const isProgressLive = (): boolean => isLive() && !progressStopped;

  async function request(
    opId: string,
    purpose: MessageOpPurpose,
    action: MessageOpAction,
    finalPart?: number,
  ): Promise<MessageOpResultPayload | null> {
    if (purpose === 'turn-progress' ? !isProgressLive() : !isLive()) {
      throw new FeishuMsgOpError('feishu turn carrier is closed');
    }
    const send = deps.getSend();
    if (!send) throw new FeishuMsgOpError('feishu turn carrier is offline');
    const result = await router.request(
      connectionId,
      send,
      makeMessageOp({
        opId,
        requestId,
        scope: { externalKey },
        purpose,
        ...(finalPart !== undefined ? { finalPart } : {}),
        action,
      }),
      opId,
      deps.resultTimeoutMs,
    );
    if (result && !result.ok) {
      log.warn(
        `feishu msg.op rejected: requestId=${requestId} purpose=${purpose} action=${action.kind} code=${result.errorCode ?? 'none'} channelCode=${result.channelErrorCode ?? 'none'} retryAfterMs=${result.retryAfterMs ?? 'none'}`,
      );
    }
    return result;
  }

  function failed(result: MessageOpResultPayload): FeishuMsgOpError {
    if (result.errorCode === MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE) {
      progressStopped = true;
      log.info(`feishu progress ops unavailable for ${requestId}; leaving progress to the server`);
    } else if (isMsgOpStopCode(result)) {
      turnStopped = true;
      log.info(
        `feishu turn ops stopped for ${requestId} (${result.errorCode}); leaving the rest to the server`,
      );
    }
    return new FeishuMsgOpError(
      `feishu msg.op ${result.opId} failed: ${result.errorCode ?? result.channelErrorCode ?? 'unknown'}`,
    );
  }

  const messageIdOf = (result: MessageOpResultPayload, what: string): string => {
    const id = result.messageId ?? null;
    if (id !== null) return id;
    turnStopped = true;
    log.warn(`feishu ${what} for ${requestId} succeeded without a messageId; stopping`);
    throw new FeishuMsgOpError(`feishu ${what} returned no messageId`);
  };

  async function progressOp(requested: MessageOpAction): Promise<MessageOpResultPayload> {
    let opId: string;
    let action = requested;
    if (requested.kind === 'send') {
      if (unresolvedProgressSend !== null) {
        ({ opId, action } = unresolvedProgressSend);
      } else {
        opId = `${requestId}${TELEGRAM_OP_MARKER.progress}send:${progressSendSeq}`;
        unresolvedProgressSend = { opId, action };
      }
    } else {
      opId = `${requestId}${TELEGRAM_OP_MARKER.progress}edit:${++progressEditSeq}`;
    }
    const result = await request(opId, 'turn-progress', action);
    if (isMsgOpOutcomeUnknown(result)) {
      throw new FeishuMsgOpError(`feishu msg.op ${opId} outcome unknown`);
    }
    const settled = result!;
    if (action.kind === 'send') {
      unresolvedProgressSend = null;
      if (!settled.ok) progressSendSeq += 1;
    }
    if (settled.ok) return settled;
    throw failed(settled);
  }

  async function finalOp(part: number, card: unknown): Promise<MessageOpResultPayload> {
    const action: MessageOpAction = { kind: 'send', text: JSON.stringify(card) };
    for (let rateLimited = 0; ; rateLimited += 1) {
      const attempt = finalAttempt.get(part) ?? 0;
      const opId = `${requestId}${TELEGRAM_OP_MARKER.final}${part}:${attempt}`;
      let result = await request(opId, 'turn-final', action, part);
      for (
        let replay = 0;
        isMsgOpOutcomeUnknown(result) && replay < MSG_OP_UNKNOWN_REPLAYS && isLive();
        replay += 1
      ) {
        result = await request(opId, 'turn-final', action, part);
      }
      if (isMsgOpOutcomeUnknown(result)) {
        throw new FeishuMsgOpError(`feishu msg.op ${opId} outcome unknown`);
      }
      const settled = result!;
      if (settled.ok) return settled;
      finalAttempt.set(part, attempt + 1);
      const wait = settled.retryAfterMs;
      if (
        settled.errorCode !== MESSAGE_OP_ERROR_RATE_LIMITED ||
        typeof wait !== 'number' ||
        wait > FINAL_RATE_LIMIT_MAX_WAIT_MS ||
        rateLimited >= FINAL_RATE_LIMIT_RETRIES
      ) {
        throw failed(settled);
      }
      await sleep(wait);
      if (!isLive()) throw new FeishuMsgOpError('feishu turn carrier is closed');
    }
  }

  const footerNote =
    deps.directMessage === false
      ? formatSharedBotPlainSignature(deps.ownerName, deps.locale) ?? undefined
      : undefined;

  const streamingDeps: FeishuStreamingDeps = {
    isCurrent: isLive,
    ...(footerNote ? { footerNote } : {}),
    async createCard(card) {
      const text = JSON.stringify(card);
      const pending = unresolvedProgressSend?.action;
      const replayedOlderFrame = pending?.kind === 'send' && pending.text !== text;
      const result = await progressOp({ kind: 'send', text });
      const messageId = messageIdOf(result, 'progress card');
      if (replayedOlderFrame) {
        await progressOp({ kind: 'edit', messageId, text }).catch(() => undefined);
      }
      return messageId;
    },
    async updateCard(messageId, card) {
      await progressOp({ kind: 'edit', messageId, text: JSON.stringify(card) });
    },
    async putFinalHead(_messageId, card) {
      return messageIdOf(await finalOp(0, card), 'final card');
    },
    async sendFinalPart(index, card) {
      await finalOp(index, card);
    },
    recallEmpty: async () => undefined,
    sendNotice: async () => undefined,
    log: {
      debug: () => undefined,
      warn: (message) => log.warn(message),
      error: (message) => log.warn(message),
    },
  };
  const carrier = startFeishuTurnCarrier(streamingDeps);

  const close = (): void => {
    if (closed) return;
    closed = true;
    abort.abort();
    carrier.close();
  };

  return {
    update(markdown, options) {
      if (!isProgressLive()) return;
      carrier.replace(markdown, options);
    },
    finish: close,
    async publishFinal(input: ClientFinalInput) {
      const hasProcessPlan = Boolean(input.process?.plan && input.process.plan.items.length > 0);
      if (closed || turnStopped || (!isClientFinalEligible(input) && !hasProcessPlan)) {
        close();
        return false;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          close();
          log.warn(
            `feishu client final for ${requestId} timed out after ${CLIENT_FINAL_TIMEOUT_MS}ms; handing back to the server`,
          );
          resolve(false);
        }, CLIENT_FINAL_TIMEOUT_MS);
        timer.unref?.();
      });
      try {
        return await Promise.race([
          carrier
            .finalize(input.finalText, input.process ? { process: input.process } : undefined)
            .then((delivered) => delivered && isLive()),
          deadline,
        ]);
      } catch (err) {
        log.warn(
          `feishu client final for ${requestId} not confirmed; handing back to the server: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      } finally {
        clearTimeout(timer);
        close();
      }
    },
    close,
  };
}
