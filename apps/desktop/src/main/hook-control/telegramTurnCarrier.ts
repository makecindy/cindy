import {
  makeMessageOp,
  MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE,
  type MessageOpAction,
  type MessageOpPurpose,
  type MessageOpResultPayload,
  type TaskAttachment,
} from '@cindy/slack-hook-protocol';
import type { StreamingProcessRecord, StreamingReplaceOptions } from '@cindy/im';
import {
  appendTelegramGroupMarkdownSignature,
  appendTelegramGroupPlainSignature,
  callWithTelegramRateLimitRetry,
  chunkTelegramSource,
  editTelegramHtmlWithFallback,
  formatSharedBotMarkdownSignature,
  formatSharedBotPlainSignature,
  markdownToTelegramHtml,
  sanitizeSharedBotOwnerName,
  sendTelegramHtmlWithFallback,
  startTelegramTurnCarrier,
  type TelegramStreamingDeps,
} from '@cindy/im';

import {
  abortableSleep,
  isMsgOpOutcomeUnknown,
  MSG_OP_UNKNOWN_REPLAYS,
  isMsgOpStopCode,
  msgOpErrorFromResult,
  TELEGRAM_OP_MARKER,
  TelegramMsgOpError,
  type MsgOpResultRouter,
  type MsgOpSendFn,
} from './telegramMsgOp.js';

export const TELEGRAM_DM_COMPLETION_EFFECT_ID = '5107584321108051014';

const NO_REPLY = 'NO_REPLY';
const CLIENT_FINAL_TIMEOUT_MS = 120_000;

function isTelegramClientError(err: unknown): boolean {
  if (!(err instanceof TelegramMsgOpError)) return false;
  const code = err.errorCode;
  return typeof code === 'number' && code >= 400 && code < 500;
}

export interface ClientFinalInput {
  status: 'ok' | 'error' | 'cancelled';
  finalText: string;
  attachments?: readonly TaskAttachment[];
  process?: StreamingProcessRecord;
}

export function isClientFinalEligible(input: ClientFinalInput): boolean {
  if (input.status !== 'ok') return false;
  if ((input.attachments?.length ?? 0) > 0) return false;
  const text = input.finalText.trim();
  return text !== '' && text !== NO_REPLY;
}

export interface OfficialTelegramTurnCarrierDeps {
  connectionId: string;
  requestId: string;
  externalKey: string;
  directMessage: boolean;
  ownerName?: string | null;
  locale?: string;
  getSend: () => MsgOpSendFn | undefined;
  router: MsgOpResultRouter;
  log: { info(msg: string): void; warn(msg: string): void };
  resultTimeoutMs?: number;
}

export interface OfficialTelegramTurnCarrier {
  update(markdown: string, options?: StreamingReplaceOptions): void;
  finish(): void;
  publishFinal(input: ClientFinalInput): Promise<boolean>;
  close(): void;
}

export function createOfficialTelegramTurnCarrier(
  deps: OfficialTelegramTurnCarrierDeps,
): OfficialTelegramTurnCarrier {
  const { connectionId, requestId, externalKey, router, log } = deps;
  let closed = false;
  let progressStopped = false;
  let turnStopped = false;
  let progressSendSeq = 0;
  let progressEditSeq = 0;
  let progressDeleteSeq = 0;
  const finalAttempt = new Map<number, number>();
  const abort = new AbortController();
  const sleep = abortableSleep(abort.signal);
  const isLive = (): boolean => !closed && !turnStopped;
  const isProgressLive = (): boolean => isLive() && !progressStopped;
  let finalDeadlineAt: number | null = null;
  const backoffWakeAt = new Set<number>();
  const handBackIfOutlastsDeadline = (wakeAt: number): boolean => {
    if (finalDeadlineAt === null || closed || wakeAt < finalDeadlineAt) return false;
    log.warn(
      `telegram client final for ${requestId} rate limited past the handoff deadline (retry in ${wakeAt - Date.now()}ms); handing back to the server now`,
    );
    close();
    return true;
  };
  const backoffSleep = async (ms: number): Promise<void> => {
    const wakeAt = Date.now() + ms;
    if (handBackIfOutlastsDeadline(wakeAt)) return;
    backoffWakeAt.add(wakeAt);
    try {
      await sleep(ms);
    } finally {
      backoffWakeAt.delete(wakeAt);
    }
  };

  let unresolvedProgressSend: { opId: string; action: MessageOpAction } | null = null;
  let lastProgressSendReplayed = false;

  async function request(
    opId: string,
    purpose: MessageOpPurpose,
    action: MessageOpAction,
    finalPart?: number,
  ): Promise<MessageOpResultPayload | null> {
    if (purpose === 'turn-progress' ? !isProgressLive() : !isLive()) {
      throw new TelegramMsgOpError('telegram turn carrier is closed');
    }
    const send = deps.getSend();
    if (!send) throw new TelegramMsgOpError('telegram turn carrier is offline');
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
        `telegram msg.op rejected: requestId=${requestId} purpose=${purpose} action=${action.kind} code=${result.errorCode ?? 'none'} channelCode=${result.channelErrorCode ?? 'none'} retryAfterMs=${result.retryAfterMs ?? 'none'}`,
      );
    }
    return result;
  }

  function failed(result: MessageOpResultPayload): TelegramMsgOpError {
    if (result.errorCode === MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE) {
      progressStopped = true;
      log.info(
        `telegram progress ops unavailable for ${requestId}; leaving progress to the server`,
      );
    } else if (isMsgOpStopCode(result)) {
      turnStopped = true;
      log.info(
        `telegram turn ops stopped for ${requestId} (${result.errorCode}); leaving the rest to the server`,
      );
    }
    return msgOpErrorFromResult(result);
  }

  async function progressOp(requested: MessageOpAction): Promise<MessageOpResultPayload> {
    let opId: string;
    let action = requested;
    if (requested.kind === 'send') {
      if (unresolvedProgressSend !== null) {
        ({ opId, action } = unresolvedProgressSend);
        lastProgressSendReplayed = action.kind === 'send' && action.text !== requested.text;
      } else {
        opId = `${requestId}${TELEGRAM_OP_MARKER.progress}send:${progressSendSeq}`;
        unresolvedProgressSend = { opId, action };
        lastProgressSendReplayed = false;
      }
    } else if (requested.kind === 'edit') {
      opId = `${requestId}${TELEGRAM_OP_MARKER.progress}edit:${++progressEditSeq}`;
    } else {
      opId = `${requestId}${TELEGRAM_OP_MARKER.progress}delete:${++progressDeleteSeq}`;
    }
    const result = await request(opId, 'turn-progress', action);
    if (isMsgOpOutcomeUnknown(result)) {
      throw new TelegramMsgOpError(`telegram msg.op ${opId} outcome unknown`);
    }
    const settled = result!;
    if (action.kind === 'send') {
      unresolvedProgressSend = null;
      if (!settled.ok) progressSendSeq += 1;
    }
    if (settled.ok) return settled;
    throw failed(settled);
  }

  async function finalOp(part: number, action: MessageOpAction): Promise<MessageOpResultPayload> {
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
      throw new TelegramMsgOpError(`telegram msg.op ${opId} outcome unknown`);
    }
    const settled = result!;
    if (settled.ok) return settled;
    finalAttempt.set(part, attempt + 1);
    throw failed(settled);
  }

  const messageIdOf = (result: MessageOpResultPayload, what: string): string => {
    const id = result.messageId ?? result.messageIds?.[0] ?? null;
    if (id !== null) return id;
    turnStopped = true;
    log.warn(`telegram ${what} for ${requestId} succeeded without a messageId; stopping`);
    throw new TelegramMsgOpError(`telegram ${what} returned no messageId`);
  };

  const effectFor = (part: number): { effectId?: string } =>
    part === 0 && deps.directMessage ? { effectId: TELEGRAM_DM_COMPLETION_EFFECT_ID } : {};

  const retry = <T>(call: () => Promise<T>, live: () => boolean = isLive): Promise<T> =>
    callWithTelegramRateLimitRetry(call, { sleep: backoffSleep, isLive: live });

  const groupOwner = deps.directMessage ? null : sanitizeSharedBotOwnerName(deps.ownerName);
  const expectedMdSig = groupOwner ? formatSharedBotMarkdownSignature(groupOwner, deps.locale) : null;
  const expectedPlainSig = groupOwner ? formatSharedBotPlainSignature(groupOwner, deps.locale) : null;
  const signMarkdown = (markdown: string): string =>
    groupOwner ? appendTelegramGroupMarkdownSignature(markdown, groupOwner, deps.locale) : markdown;
  const signPlain = (text: string): string =>
    groupOwner ? appendTelegramGroupPlainSignature(text, groupOwner, deps.locale) : text;

  const streamingDeps: TelegramStreamingDeps = {
    async send(markdown) {
      const signedMarkdown = signMarkdown(markdown);
      const { html } = markdownToTelegramHtml(signedMarkdown);
      const plainFallback = signPlain(markdown);
      const result = await sendTelegramHtmlWithFallback(html, plainFallback, (text, parseHtml) =>
        retry(
          () =>
            progressOp({ kind: 'send', text, tier: parseHtml ? 'html' : 'plain', silent: true }),
          isProgressLive,
        ),
      );
      const messageId = messageIdOf(result, 'progress send');
      if (lastProgressSendReplayed) {
        lastProgressSendReplayed = false;
        await streamingDeps.edit(messageId, markdown).catch(() => undefined);
      }
      return messageId;
    },
    async edit(messageId, markdown) {
      const { html } = markdownToTelegramHtml(signMarkdown(markdown));
      await editTelegramHtmlWithFallback(html, async (text, parseHtml) => {
        await retry(
          () => progressOp({ kind: 'edit', messageId, text, tier: parseHtml ? 'html' : 'plain' }),
          isProgressLive,
        );
      });
    },
    async deleteMessage(messageId) {
      await progressOp({ kind: 'delete', messageId });
    },
    async sendFinalChunk(markdown, part) {
      const { html } = markdownToTelegramHtml(markdown);
      const plainFallback =
        expectedMdSig && expectedPlainSig && markdown.endsWith(expectedMdSig)
          ? `${markdown.slice(0, -expectedMdSig.length)}${expectedPlainSig}`
          : markdown;
      const result = await sendTelegramHtmlWithFallback(html, plainFallback, (text, parseHtml) =>
        retry(() =>
          finalOp(part, {
            kind: 'send',
            text,
            tier: parseHtml ? 'html' : 'plain',
            ...effectFor(part),
          }),
        ),
      );
      return messageIdOf(result, 'final send');
    },
    async sendFinal(markdown) {
      const signedMarkdown = signMarkdown(markdown);
      try {
        const result = await retry(() =>
          finalOp(0, { kind: 'send', text: signedMarkdown, tier: 'rich', ...effectFor(0) }),
        );
        return messageIdOf(result, 'rich final');
      } catch (err) {
        if (isTelegramClientError(err)) return null;
        throw err;
      }
    },
    chunk: (text) => {
      const chunks = chunkTelegramSource(text);
      if (!groupOwner || chunks.length === 0) return chunks;
      const lastIndex = chunks.length - 1;
      chunks[lastIndex] = signMarkdown(chunks[lastIndex]!);
      return chunks;
    },
    extractImageUrls: () => [],
    uploadImages: async () => {
      throw new Error('official telegram finals with attachments are published by the server');
    },
  };
  const carrier = startTelegramTurnCarrier(streamingDeps);

  function close(): void {
    if (closed) return;
    closed = true;
    abort.abort();
    carrier.close();
  }

  return {
    update(markdown, options) {
      if (!isProgressLive()) return;
      carrier.replace(markdown, options);
    },
    finish() {
      if (closed) return;
      if (isProgressLive()) void carrier.flush();
      close();
    },
    async publishFinal(input) {
      if (closed || turnStopped || !isClientFinalEligible(input)) {
        close();
        return false;
      }
      finalDeadlineAt = Date.now() + CLIENT_FINAL_TIMEOUT_MS;
      if ([...backoffWakeAt].some(handBackIfOutlastsDeadline)) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          close();
          log.warn(
            `telegram client final for ${requestId} timed out after ${CLIENT_FINAL_TIMEOUT_MS}ms; handing back to the server`,
          );
          resolve(false);
        }, CLIENT_FINAL_TIMEOUT_MS);
        timer.unref?.();
      });
      try {
        return await Promise.race([
          carrier.finalize(input.finalText).then(() => isLive()),
          deadline,
        ]);
      } catch (err) {
        log.warn(
          `telegram client final for ${requestId} not confirmed; handing back to the server: ${err instanceof Error ? err.message : String(err)}`,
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
