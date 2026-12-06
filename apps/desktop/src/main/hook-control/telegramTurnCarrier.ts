/**
 * hook-control/telegramTurnCarrier.ts
 * ---------------------------------------------------------------------------
 * 官方 Telegram 一轮的**消息载体**: 进度消息(`telegram-progress-ops-v1`)与成功
 * 终稿(`telegram-final-ops-v1`)由本端渲染、经 msg.op 驱动, 服务端只执行(lane 授权、
 * 全局限速、调 Bot API、登记 route)。
 *
 * **不另写一套逻辑**: 生命周期(惰性占位、1.5s 尾沿节流、首帧 send 后续 edit、单帧
 * 上限、NO_REPLY 不落地、失败等下一窗口)与终稿收口(Rich → HTML → 纯文本、分段、
 * 落地后删过程载体)直接复用个人 bot 的同一个 handle(@cindy/im
 * `startTelegramTurnCarrier`); 渲染用同一个 `markdownToTelegramHtml`; HTML 被拒回落、
 * not modified、429 退避用同一组 `outboundPolicy` 判据。本模块只把
 * `TelegramStreamingDeps` 落到 msg.op 上:
 *   - 过程帧 send / edit / delete → `purpose: 'turn-progress'`(首帧 silent, 与服务端
 *     旧进度消息一致);
 *   - 终稿段 / Rich 终稿 → `purpose: 'turn-final'` + `finalPart`; 私聊首段挂完成特效。
 *     带附件的轮次不由本端发布(见 isClientFinalEligible)。
 * 投递位置(topic、回复引用、owner 私聊改投)仍由服务端按这一轮的策略决定。
 *
 * 幂等: 过程帧首个 send 的 opId 只在拿到定案回执后换号, 回执未知时**原样**重发
 * (服务端按 opId + 内容指纹去重), 对账成功后补一次 edit 到最新帧。终稿段回执未知时
 * 同 opId 同正文有界重发对账(MSG_OP_UNKNOWN_REPLAYS), 仍没有完整确认就以
 * `clientFinal.complete=false` 交回服务端, 服务端删掉已落地的客户端终稿段并照旧自己
 * 发布(见协议 HOOK_FEATURE_TELEGRAM_FINAL_OPS)。
 */

import {
  makeMessageOp,
  MESSAGE_OP_ERROR_PROGRESS_UNAVAILABLE,
  type MessageOpAction,
  type MessageOpPurpose,
  type MessageOpResultPayload,
  type TaskAttachment,
} from '@cindy/slack-hook-protocol';
import type { StreamingProcessRecord } from '@cindy/im';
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

/** 私聊成功终稿首段的完成特效(Telegram message_effect_id), 与服务端现行取值一致。 */
export const TELEGRAM_DM_COMPLETION_EFFECT_ID = '5107584321108051014';

const NO_REPLY = 'NO_REPLY';
// 包含等待在途进度、终稿分段及清理。超时交回已有服务端出箱，不截短 retry_after
// 后继续发请求；否则小时级限流会一直挡住 turn.end 和同一任务的下一轮。
// 限流给出的等待本身就越过这个期限时不等满，立即交回（见 handBackIfOutlastsDeadline）。
const CLIENT_FINAL_TIMEOUT_MS = 120_000;

/** Telegram 完整应答后的 4xx(渠道错误码; 服务端自判的 RATE_LIMITED 也映射为 429)。 */
function isTelegramClientError(err: unknown): boolean {
  if (!(err instanceof TelegramMsgOpError)) return false;
  const code = err.errorCode;
  return typeof code === 'number' && code >= 400 && code < 500;
}

export interface ClientFinalInput {
  status: 'ok' | 'error' | 'cancelled';
  finalText: string;
  attachments?: readonly TaskAttachment[];
  /** 这一轮的过程记录; 支持折叠的渠道(飞书)把它收在终稿上方, Telegram 不用。 */
  process?: StreamingProcessRecord;
}

/**
 * 这一轮的终稿能不能由本端发布。只覆盖普通成功、不带附件的轮次; 失败 / 取消 / 空正文 /
 * NO_REPLY(ambient 判定在服务端)/ 带附件都交回服务端按 turn.end 照旧处理。
 *
 * 带附件不由本端发布: 持久出箱只存终态文本(附件字节不进 JSON 持久化), 本端逐段上传
 * 附件期间退出 / 崩溃时, 重启重放的兜底帧没有附件, 服务端接管后附件就丢了。整轮随
 * turn.end 交给服务端, 附件与旧路径一样由服务端承载。
 */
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
  /** 私聊 lane(终稿首段挂完成特效，且绝不拼接群聊归属署名)。 */
  directMessage: boolean;
  /** 群聊共享 Bot 的绑定用户可读显示名（私聊忽略；拿不到或为裸 ID 时安全降级不署名）。 */
  ownerName?: string | null;
  /** 当前桌面界面语言（用于署名中英文文案，缺省按中文）。 */
  locale?: string;
  /** 该连接**当前**的发送函数; 断线时 undefined。每次出站现取, 不缓存旧 socket。 */
  getSend: () => MsgOpSendFn | undefined;
  router: MsgOpResultRouter;
  log: { info(msg: string): void; warn(msg: string): void };
  resultTimeoutMs?: number;
}

export interface OfficialTelegramTurnCarrier {
  /** 交一帧最新快照(markdown), 按个人 bot 同一节流出站。 */
  update(markdown: string): void;
  /**
   * 不由本端发布终稿时的收口: 立即冲刷最新帧后永久停止。冲刷在同步阶段就把 msg.op
   * 交给连接(管道空闲时), 所以它在 wire 上排在随后的 turn.end 之前; 管道正忙则这一帧
   * 放弃 —— 终稿随后由服务端发布, 不为一帧过程态推迟 turn.end。
   */
  finish(): void;
  /**
   * 由本端发布成功终稿(调用方先确认 isClientFinalEligible 与能力协商)。
   * 返回 true = 全部终稿段都拿到成功回执(turn.end 带 clientFinal.complete=true);
   * false = 没有完整确认, 交回服务端。之后载体永久停止。
   */
  publishFinal(input: ClientFinalInput): Promise<boolean>;
  /** 撤销 / 断线隔离 / 换账号: 永久停止, 不冲刷。幂等。 */
  close(): void;
}

/** 一轮的官方消息载体: msg.op 版 TelegramStreamingDeps + 个人 bot 同一个 handle。 */
export function createOfficialTelegramTurnCarrier(
  deps: OfficialTelegramTurnCarrierDeps,
): OfficialTelegramTurnCarrier {
  const { connectionId, requestId, externalKey, router, log } = deps;
  let closed = false;
  /**
   * 服务端说这一轮的**进度**不归本端(私聊草稿模式由服务端按 turn.progress 出草稿)。
   * 只停进度 op; 终稿仍可由本端发布(那时没有过程载体, finalize 直接新发)。
   */
  let progressStopped = false;
  /** 这一轮整体不归本端(已收口 / 不属于该设备 / 契约错误 / 回执违约) —— 不再出站。 */
  let turnStopped = false;
  let progressSendSeq = 0;
  let progressEditSeq = 0;
  let progressDeleteSeq = 0;
  /** 每个终稿段的 opId 序号: 只在拿到明确失败(含 429 / HTML 400 回落)后换号。 */
  const finalAttempt = new Map<number, number>();
  const abort = new AbortController();
  const sleep = abortableSleep(abort.signal);
  const isLive = (): boolean => !closed && !turnStopped;
  const isProgressLive = (): boolean => isLive() && !progressStopped;
  /** 终稿交接期限(epoch ms); 只在 publishFinal 期间非 null。 */
  let finalDeadlineAt: number | null = null;
  /** 正在限流退避的 op 各自的醒来时刻(epoch ms)。 */
  const backoffWakeAt = new Set<number>();
  /**
   * 退避要等到交接期限之后才醒 = 本端这一轮注定发不出终稿。立刻关闭载体交回服务端
   * (既有 turn.end 出箱), 不把期限等满: 等的那段时间里聊天里什么都没有, 同任务的
   * 下一轮也一直排着。关闭即唤醒其余退避, 醒来后 isLive 复核为否, 不再发任何 op。
   */
  const handBackIfOutlastsDeadline = (wakeAt: number): boolean => {
    if (finalDeadlineAt === null || closed || wakeAt < finalDeadlineAt) return false;
    log.warn(
      `telegram client final for ${requestId} rate limited past the handoff deadline (retry in ${wakeAt - Date.now()}ms); handing back to the server now`,
    );
    close();
    return true;
  };
  /** 限流退避的等待: 记下醒来时刻, 终稿交接开始后据此判断是否值得等。 */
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

  /**
   * 回执未知的过程帧首个 send。服务端按 opId + 内容指纹去重, 所以下一次 send 必须
   * **原样**重发它(同 opId 同正文)对账, 不能沿用 opId 换正文(IDEMPOTENCY_CONFLICT),
   * 也不能换 opId(可能多建一条)。
   */
  let unresolvedProgressSend: { opId: string; action: MessageOpAction } | null = null;
  /** 最近一次过程帧 send 是在原样重发更早的帧(显示的不是本次要发的内容)。 */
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
      // 只记诊断字段，不写正文或服务端原始错误（可能包含用户内容）。
      log.warn(
        `telegram msg.op rejected: requestId=${requestId} purpose=${purpose} action=${action.kind} code=${result.errorCode ?? 'none'} channelCode=${result.channelErrorCode ?? 'none'} retryAfterMs=${result.retryAfterMs ?? 'none'}`,
      );
    }
    return result;
  }

  /** 定案的失败回执: 停手码让本轮停止出站, 其余映射成同形错误抛给 outboundPolicy。 */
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
    // 回执未知: send 保持 unresolvedProgressSend, 下一窗口原样重发对账。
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

  /**
   * 终稿段: 回执未知时先同 opId 同正文有界重发对账(服务端有应答就回显原结果, 不会多出一份
   * 答案), 仍未知才交回服务端; 明确失败换号以便回落重发。
   */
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
    // 违约回执: 没有 messageId 就无法 edit / 删除, 再发只会多建消息。本轮停手。
    turnStopped = true;
    log.warn(`telegram ${what} for ${requestId} succeeded without a messageId; stopping`);
    throw new TelegramMsgOpError(`telegram ${what} returned no messageId`);
  };

  const effectFor = (part: number): { effectId?: string } =>
    part === 0 && deps.directMessage ? { effectId: TELEGRAM_DM_COMPLETION_EFFECT_ID } : {};

  const retry = <T>(call: () => Promise<T>, live: () => boolean = isLive): Promise<T> =>
    callWithTelegramRateLimitRetry(call, { sleep: backoffSleep, isLive: live });

  // 共享官方 Bot 群聊署名：仅群聊且拿到可读所属用户名时生效，私聊一律不加。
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
      // 对账拿回的是更早那一帧: 尽力补一次 edit 到本帧, 失败交给下一窗口。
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
      // 末片已在 chunk() 末尾带上 Markdown 斜体署名；若 HTML 400 回落纯文本，去掉外层 `*`。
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
      // Rich 是终稿的新消息; Telegram 完整应答后的任一 4xx(含退避重试后仍 429)= 这条
      // Rich 没有落地, 交给 finalize 回落 HTML —— 与个人 bot sendRichFinal 同一判据。
      // 拿不到应答 / 服务端自判拒绝码(无渠道错误码)必须抛出, 不能伪装成可安全降级。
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
    // 官方终稿的受管图片已由 runner 收成附件、正文里的引用已剥掉: 这里不会有图片
    // 引用; 带附件的轮次整轮交回服务端, 不走本端发布。
    // 长消息分片时只在最后一条分片末尾加一次署名，不每片重复。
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
    update(markdown) {
      if (!isProgressLive()) return;
      carrier.replace(markdown);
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
      // 在途进度已经在等一段越过期限的退避: 终稿排在它后面, 同样不必等满。
      if ([...backoffWakeAt].some(handBackIfOutlastsDeadline)) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          // 先关闭旧载体并唤醒退避，迟到回执不得在服务端接管后再发消息。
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
