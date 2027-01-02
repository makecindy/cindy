import path from 'node:path';
import { resolveBotGroupMentions } from '@cindy/maker-shared/botGroupMentions';
import { splitRichAnswer } from '@cindy/maker-shared/rich-answer';
import {
  BOT_GROUP_ATTACHMENTS_MAX, botGroupProcessCard, buildBotGroupQuoteCard, isBotGroupNoReplyText,
  readBotGroupLiveTaskCard, readBotGroupProcessCard, readBotGroupQuote,
  type BotGroupLiveTaskView, type BotGroupLocalFailureDiagnostic, type BotGroupQuoteView, type BotGroupRuntimeFailureCode,
} from '../../shared/botGroupChat.js';
import type { BotGroupLaneTerminal } from './botGroupChatService.js';
import { GroupToolDenial } from './botGroupToolAuthorizationCore.js';
import { botGroupRuntimeFailureDetail, buildBotGroupLocalFailureDiagnostic } from './botGroupRuntimeFailure.js';
import type { ChatExecutionCorePorts, ChatExecutionRun as Running, ChatExecutionTextProgress, RoomExecution, ServerPlan } from './chatExecutionCore.js';
import type { Message } from './chatServerGroupCore.js';
import type { ChatPendingTaskCardRecord } from './chatServerWorkspaces.js';
import type { createGroupTaskCards } from './groupTaskCards.js';
import {
  CHAT_AUTH_RETRY_MS, ChatResponseError, chatErrorDiagnostic, contentShapes, detailsDiagnostic,
  isPermanentAttachmentUploadError, recoverableAuth, retryableResponse,
} from './chatServerErrors.js';
import { CHAT_MEDIA_MAX_BYTES, type ChatUploadAttachment } from './chatServerMediaCore.js';
import type { ChatContentBlock } from './chatServerMigration.js';
import { finalizeInlineAttachmentLinks, mergeChatReplyAttachments, stripReplyImageLinks, trimGroupReplyText } from './chatServerReplyAttachments.js';
import { unlinkLocalFileLinks } from '../im/shared/localFileLinks.js';

type SettlementPorts = Pick<ChatExecutionCorePorts, 'abortClaimedInput' | 'changed' | 'companion' | 'current' | 'disableTeammateMentions'
  | 'localBot' | 'media' | 'onStepSettled' | 'prepareReplyFiles' | 'prepareReplyImages' | 'quoteSnapshot' | 'request'
  | 'runtime' | 'selfDeviceId' | 'singleSpeaker' | 'snapshot' | 'statFile' | 'storedReply' | 'translate' | 'workspaces'>;

interface SettlementState {
  running: ReadonlyMap<string, Running>;
  textProgress: Map<string, ChatExecutionTextProgress>;
  laneContext: (sessionId: string) => { key: string; contextTokens: number } | null;
  failureCodes: Map<string, BotGroupRuntimeFailureCode>;
  recordLocalFailureDiagnostic: (key: string, diagnostic: BotGroupLocalFailureDiagnostic, unsupportedStartEffort?: Running['unsupportedStartEffort']) => void;
  updateExecution: (run: Running, action: string, extra?: Record<string, unknown>) => Promise<unknown>;
  validateExecutionAuthority: (run: Running) => Promise<void>;
  forgetRun: (run: Running) => void;
  taskCards: Pick<ReturnType<typeof createGroupTaskCards>, 'attach' | 'cardBlock' | 'pendingCards'>;
}

function parseSettledMessage(response: unknown, receipt: 'message' | 'execution'): { messageId: string; revision: number } | null {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return null;
  const row = response as Record<string, unknown>;
  const nested = row.message && typeof row.message === 'object' && !Array.isArray(row.message)
    ? row.message as Record<string, unknown> : null;
  const nestedExecution = row.execution && typeof row.execution === 'object' && !Array.isArray(row.execution)
    ? row.execution as Record<string, unknown> : null;
  const rawId = nested?.id ?? row.messageId ?? row.resultMessageId ?? row.result_message_id
    ?? row.outputMessageId ?? row.output_message_id ?? nestedExecution?.output_message_id ?? nestedExecution?.result_message_id
    ?? (receipt === 'message' || Array.isArray(row.content) ? row.id : undefined);
  if (typeof rawId !== 'string' || !rawId) return null;
  const rawRev = nested?.revision ?? row.revision;
  const revision = typeof rawRev === 'number' && Number.isInteger(rawRev) && rawRev > 0 ? rawRev : 1;
  return { messageId: rawId, revision };
}

class SettlementRefused extends Error {
  constructor(readonly refusal: unknown) { super('SETTLEMENT_REFUSED'); }
}

export function createChatExecutionSettlement(ports: SettlementPorts, state: SettlementState) {
  const { request: api, changed, current, localBot, media, quoteSnapshot, runtime: deps, snapshot, translate: t,
    workspaces, prepareReplyFiles: prepareChatReplyFiles, prepareReplyImages: prepareChatReplyImages } = ports;
  const { running, textProgress, laneContext, failureCodes, recordLocalFailureDiagnostic,
    updateExecution, validateExecutionAuthority, forgetRun, taskCards } = state;

  async function findSettledMessage(
    roomId: string,
    botId: string,
    executionId: string,
    threadRootId: string | null,
    taskIds: ReadonlySet<string>,
    contextSeq: string | undefined,
    receiptMessageId?: string,
  ): Promise<{ messageId: string; revision: number } | null> {
    const matchesTasks = (message: Message) => message && !message.deleted && message.authorId === botId
      && Array.isArray(message.content) && [...taskIds].every(taskId =>
        message.content.some(block => readBotGroupLiveTaskCard(block)?.taskId === taskId));
    if (receiptMessageId) {
      const message = await api<Message>(`/conversations/${roomId}/messages/${encodeURIComponent(receiptMessageId)}`).catch(error => {
        if (error instanceof ChatResponseError && [404, 410].includes(error.status)) return undefined;
        throw error;
      });
      if (message?.id === receiptMessageId && matchesTasks(message)) return parseSettledMessage(message, 'message');
    }
    const sequence = (value: string | undefined) => value && /^\d{1,30}$/.test(value) ? BigInt(value) : 0n;
    const floor = sequence(contextSeq);
    const limit = 20;
    const query = new URLSearchParams({ limit: String(limit), ...(threadRootId ? { threadRootId } : {}) });
    let before: bigint | undefined;
    let fallback: { message: Message; seq: bigint } | undefined;
    while (current()) {
      const messages = await api<Message[]>(`/conversations/${roomId}/messages?${query}`);
      if (!current() || !Array.isArray(messages)) return null;
      let oldest = before;
      for (const message of messages) {
        const seq = sequence(message?.seq);
        if (!seq || (before !== undefined && seq >= before)) continue;
        if (oldest === undefined || seq < oldest) oldest = seq;
        if (seq <= floor || !matchesTasks(message)) continue;
        if (message.content.some(block => readBotGroupProcessCard(block)?.executionId === executionId))
          return parseSettledMessage(message, 'message');
        if (!fallback || seq < fallback.seq) fallback = { message, seq };
      }
      if (messages.length < limit || oldest === undefined || oldest === before || oldest <= floor + 1n) break;
      before = oldest;
      query.set('before', String(before));
    }
    return fallback && current() ? parseSettledMessage(fallback.message, 'message') : null;
  }

  function stopRunSession(run: Running, explicit = false): Promise<void> {
    if (!run.sessionId || (run.inTask && !explicit)) return Promise.resolve();
    const stop = ports.abortClaimedInput
      ? ports.abortClaimedInput(run.sessionId, run.clientId)
      : run.inTask ? deps.abortLane(run.sessionId, run.clientId) : deps.abortLane(run.sessionId);
    return stop.catch(() => undefined);
  }
  async function cancelExecution(run: Running): Promise<void> {
    if (!current() || running.get(run.execution.id) !== run) return;
    if (!run.settlement?.cancelled) {
      const terminal = { sessionId: run.sessionId, activeInputClientId: run.clientId, outcome: 'done' as const, resultText: '' };
      run.lifecycle.beginSettlement(terminal, true);
      run.settlement = { terminal, cancelled: true, payload: {}, retryAt: 0 };
      run.releaseToolAuthority?.();
      await stopRunSession(run, true);
    }
    await deliverSettlement(run);
  }
  async function settleExecution(run: Running, terminal: BotGroupLaneTerminal, abort = false): Promise<void> {
    if (!current() || running.get(run.execution.id) !== run) return;
    const cancelled = terminal.interrupted === true;
    if (abort || cancelled || terminal.outcome === 'error') textProgress.delete(run.sessionId);
    if (!run.settlement) {
      run.lifecycle.beginSettlement(terminal, cancelled);
      run.durationMs = Math.max(0, Date.now() - run.started);
      run.settlement = { terminal: { ...terminal }, retryAt: 0, ...(cancelled ? { cancelled, payload: {} } : {}) };
      run.releaseToolAuthority?.();
      if (abort) await stopRunSession(run);
    }
    await deliverSettlement(run);
  }
  type Settlement = NonNullable<Running['settlement']>;
  async function settleRun(run: Running, action: string, pending: Settlement): Promise<unknown> {
    const payload = pending.payload!;
    const attempt = (): Promise<{ ok: true; response: unknown } | { ok: false; error: unknown }> =>
      updateExecution(run, action, payload).then(
        response => ({ ok: true as const, response }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    let result = await attempt();
    if (!result.ok && contentRefusal(action, result.error) && pending.autoQuote && Array.isArray(payload.content)
      && payload.content.includes(pending.autoQuote)) {
      if (run.replyQuote?.accepts) {
        deps.log?.warn('Group reply quote refused', {
          action, downgrade: 'drop-quote', ...chatErrorDiagnostic(result.error), blocks: contentShapes(payload.content),
        });
      } else {
        reportRefusal(run, action, result.error, payload.content, 1);
      }
      payload.content = payload.content.filter(block => block !== pending.autoQuote);
      result = await attempt();
    }
    if (!result.ok && action === 'complete' && 'mentions' in payload && invalidInput(result.error)) {
      deps.log?.warn('Group reply mentions refused', { groupId: run.execution.conversation_id,
        ...chatErrorDiagnostic(result.error), ...refusalDetails(result.error) });
      delete payload.mentions;
      result = await attempt();
      if (result.ok || (!invalidInput(result.error) && result.error instanceof ChatResponseError)) ports.disableTeammateMentions();
    }
    if (result.ok) return result.response;
    const refusal = result.error;
    // The server refused the terminal result itself. Two families share one end state:
    // - content refusal: retry once without the optional locator, then retire if still refused;
    // - every other definitive refusal (#7394: 409 STALE_EXECUTOR / lease expiry, withdrawn
    //   access, a gone room): nothing can change the outcome, so retire as a failure at once.
    // A definitive `fail`/`cancel` refusal is not re-routed here: the group simply never learns —
    // the same end state as before, and a newer executor's own result stays the only one shown.
    // A stop is not routed here either: `STOP_REQUESTED` keeps its own path (stop the input, retire
    // the lease with `cancel`), so a turn the owner stopped is never presented as a failure.
    if (definitiveRefusal(action, refusal)) { reportRefusal(run, action, refusal, payload.content, 1); throw new SettlementRefused(refusal); }
    if (!contentRefusal(action, refusal)) throw refusal;
    reportRefusal(run, action, refusal, payload.content, 1);
    if (!dropProcessLocator(payload)) throw new SettlementRefused(refusal);
    const retried = await attempt();
    if (retried.ok) return retried.response;
    if (!contentRefusal(action, retried.error)) {
      // The degraded attempt can be refused for the lease or access instead of the content: there is
      // nothing left to drop, so it retires as a failure exactly like the first attempt (#7394).
      if (definitiveRefusal(action, retried.error)) { reportRefusal(run, action, retried.error, payload.content, 2); throw new SettlementRefused(retried.error); }
      throw retried.error;
    }
    // Describe the request that was actually refused this time: the locator is gone by now, so the
    // second refusal must not be paired with the first attempt's block shapes.
    reportRefusal(run, action, retried.error, payload.content, 2);
    throw new SettlementRefused(retried.error);
  }
  function invalidInput(error: unknown): error is ChatResponseError {
    return error instanceof ChatResponseError && error.status === 400 && error.message === 'INVALID_INPUT';
  }
  function contentRefusal(action: string, error: unknown): error is ChatResponseError {
    return action === 'complete' && error instanceof ChatResponseError && !retryableResponse(error)
      && error.status >= 400 && error.status < 500 && error.status !== 408
      && ['INVALID_INPUT', 'INVALID_PARAMS', 'REQUEST_FAILED'].includes(error.message);
  }
  /**
   * Any definitive refusal of the terminal result that is not a content validation: the lease is
   * stale or expired (`STALE_EXECUTOR`/`STALE_EXECUTION`/`EXECUTION_EXPIRED`), access was
   * withdrawn, or the room is gone. The content ladder cannot save it, and leaving it silent drops
   * the turn in the group's eyes (#7394): retire it through the same `fail` ladder instead. Only a
   * `complete` result takes this path — `fail`/`cancel` refusals end the turn as they always have.
   *
   * A stop is not a refusal of the result: `STOP_REQUESTED` means the owner stopped the turn from
   * another device, so it keeps its own path (stop the input, retire the lease with `cancel`).
   */
  function definitiveRefusal(action: string, error: unknown): error is ChatResponseError {
    return action === 'complete' && error instanceof ChatResponseError && !retryableResponse(error)
      && error.status >= 400 && error.status < 500 && error.message !== 'STOP_REQUESTED'
      && !contentRefusal(action, error);
  }
  /** Drops the optional locator block the retry leaves out; `false` when there is nothing to drop. */

  function dropProcessLocator(payload: Record<string, unknown>): boolean {
    if (!Array.isArray(payload.content)) return false;
    const kept = (payload.content as unknown[]).filter(block =>
      (block as { namespace?: unknown } | null)?.namespace !== 'cindy.work-record');
    if (kept.length === payload.content.length) return false;
    payload.content = kept;
    return true;
  }
  function reportRefusal(run: Running, action: string, error: ChatResponseError, blocks: unknown, attempt: number) {
    deps.log?.warn(attempt === 1 ? 'Group settlement refused' : 'Group settlement refused again', {
      groupId: run.execution.conversation_id, action, attempt,
      ...(Array.isArray(blocks) ? { blocks: contentShapes(blocks) } : {}), ...chatErrorDiagnostic(error), ...refusalDetails(error) });
  }
  function refusalDetails(error: unknown) {
    const details = error instanceof ChatResponseError ? detailsDiagnostic(error.details) : undefined;
    return details === undefined ? {} : { details };
  }
  function retireRefusedSettlement(run: Running, pending: Settlement): boolean {
    if (pending.refused || pending.cancelled || pending.terminal.outcome === 'error') return false;
    pending.refused = true;
    const failureKey = `${run.execution.id}:${run.execution.epoch}`;
    failureCodes.set(failureKey, 'RUNTIME_ERROR');
    if (failureCodes.size > 1000) failureCodes.delete(failureCodes.keys().next().value!);
    recordLocalFailureDiagnostic(failureKey, buildBotGroupLocalFailureDiagnostic('Group reply was refused by Chat Server', 'delivery', run.sessionId));
    pending.payload = { detail: botGroupRuntimeFailureDetail('RUNTIME_ERROR') };
    pending.terminal = { ...pending.terminal, outcome: 'error' };
    pending.retryAt = 0;
    return true;
  }
  async function preparePublicTasks(run: Running, pending: Settlement): Promise<Running['attachedTasks']> {
    const items = (run.startedTasks ?? []).filter(item => item.visibility === 'public');
    const first = items[0];
    if (!first) return;
    const views: BotGroupLiveTaskView[] = [];
    for (const item of items) {
      const live = await deps.readGroupTaskStatus?.(item.taskId).catch(() => null);
      if (!current() || running.get(run.execution.id) !== run || run.settlement !== pending) return;
      views.push({
        taskId: item.taskId, deviceId: item.deviceId ?? ports.selfDeviceId ?? null, title: live?.title || item.title,
        state: live?.state ?? 'running', requesterName: item.requesterName, botName: item.botName,
        ...(live?.prUrl ? { prUrl: live.prUrl } : {}),
      });
    }
    const quote = await first.quote?.catch(() => undefined);
    if (!current() || running.get(run.execution.id) !== run || run.settlement !== pending) return;
    return { views, threadRootId: first.threadRootId, requesterId: first.requesterId, ...(quote ? { quote } : {}) };
  }

  async function postTaskCards(roomId: string, botId: string, executionId: string, epoch: number,
    threadRootId: string | null, views: BotGroupLiveTaskView[]) {
    return parseSettledMessage(await api(`/conversations/${roomId}/messages`, 'POST', {
      operationId: `failed-execution-tasks:${executionId}:${epoch}`,
      content: views.map(taskCards.cardBlock),
      mentions: [],
      ...(threadRootId ? { threadRootId } : {}),
    }, botId), 'message');
  }

  async function attachPublicTasks(run: Running, pending: Settlement, tasks: NonNullable<Running['attachedTasks']>) {
    const { views, threadRootId, requesterId, quote, completeReceipt } = tasks;
    const { conversation_id: roomId, bot_id: botId, id: executionId, epoch } = run.execution;
    const message = tasks.message ?? (completeReceipt
      ? parseSettledMessage(completeReceipt.response, 'execution')
        ?? await findSettledMessage(roomId, botId, executionId, threadRootId, new Set(views.map(view => view.taskId)), run.execution.context_seq)
      : await postTaskCards(roomId, botId, executionId, epoch, threadRootId, views));
    if (message) tasks.message = message;
    if (!message || !current() || running.get(run.execution.id) !== run || run.settlement !== pending) return;
    await taskCards.attach({ ...message, roomId, botId, threadRootId, openerTaskId: run.sessionId, requesterId, execution: { executionId, epoch },
      ...(quote ? { quote } : {}), tasks: views });
  }

  const warnRecovery = (error: unknown) =>
    deps.log?.warn('Pending group task cards could not be recovered', chatErrorDiagnostic(error));
  let recoveringCards = false;
  async function recoverTaskCards() {
    if (recoveringCards || !current()) return;
    recoveringCards = true;
    try {
      const byRoom = new Map<string, Map<string, Array<ChatPendingTaskCardRecord & {
        reply: NonNullable<ChatPendingTaskCardRecord['reply']>;
      }>>>();
      for (const card of Object.values(taskCards.pendingCards())) {
        const { reply } = card;
        if (!reply || running.has(reply.executionId)) continue;
        const inRoom = byRoom.get(reply.roomId) ?? new Map();
        const key = `${reply.executionId}:${reply.epoch}:${card.openerTaskId}`;
        const inExecution = inRoom.get(key) ?? [];
        inExecution.push({ ...card, reply });
        inRoom.set(key, inExecution);
        byRoom.set(reply.roomId, inRoom);
      }
      for (const [roomId, groups] of byRoom) {
        if (!current()) return;
        const rows = await api<RoomExecution[]>(`/conversations/${roomId}/executions`).catch(error => {
          warnRecovery(error);
          return [];
        });
        if (!Array.isArray(rows)) continue;
        for (const cards of groups.values()) {
          const { reply, openerTaskId } = cards[0]!;
          const { botId, executionId, epoch, threadRootId, requesterId } = reply;
          if (!current() || running.has(executionId)) continue;
          const row = rows.find(item => item.id === executionId && item.bot_id === botId && item.epoch >= epoch);
          if (!row || !['succeeded', 'failed', 'cancelled'].includes(row.status)) continue;
          try {
            const views = cards.map(({ reply: { taskId, deviceId, title, requesterName, botName, state } }) =>
              ({ taskId, deviceId, title, requesterName, botName, state }));
            const taskIds = new Set(views.map(view => view.taskId));
            const receiptMessageId = row.epoch === epoch ? parseSettledMessage(row, 'execution')?.messageId : undefined;
            const contextSeq = reply.contextSeq ?? (row.epoch === epoch ? row.context_seq : undefined);
            let message = await findSettledMessage(roomId, botId, executionId, threadRootId, taskIds, contextSeq, receiptMessageId);
            if (!current() || running.has(executionId)) continue;
            if (!message && (row.epoch > epoch || row.status !== 'succeeded'))
              message = await postTaskCards(roomId, botId, executionId, epoch, threadRootId, views);
            if (message && current() && !running.has(executionId))
              await taskCards.attach({ ...message, roomId, botId, threadRootId, requesterId, openerTaskId, execution: { executionId, epoch }, tasks: views });
          } catch (error) { warnRecovery(error); }
        }
      }
    } catch (error) {
      warnRecovery(error);
    } finally {
      recoveringCards = false;
    }
  }

  function deliverSettlement(run: Running): Promise<void> {
    if (run.delivery) return run.delivery;
    const pending = run.settlement;
    if (!pending || !current() || running.get(run.execution.id) !== run || Date.now() < pending.retryAt) return Promise.resolve();
    run.delivery = (async () => {
      let unpublishable: unknown;
      try {
        if (!pending.payload) {
          let terminal = pending.terminal;
          let text = pending.reply?.sourceText ?? terminal.resultText;
          if (!pending.reply && !text.trim() && terminal.resultMessageClientId) text = (await ports.storedReply(terminal.sessionId, terminal.resultMessageClientId)) ?? '';
          const skipped: string[] = [];
          const produced: ChatUploadAttachment[] = [];
          if (terminal.outcome !== 'error' && run.workspace && run.beforeFiles && deps.workDir) {
            const files = await deps.workDir.changedFiles(run.workspace.workDir, run.beforeFiles);
            for (const name of files) {
              const fullPath = path.resolve(run.workspace.workDir, name);
              if (!fullPath.startsWith(path.resolve(run.workspace.workDir) + path.sep)) continue;
              const stat = await ports.statFile(fullPath);
              if (!stat.isFile()) continue;
              const filename = path.basename(name);
              if (run.plan && run.plan.kind !== 'talk' && (stat.size === 0 || stat.size > CHAT_MEDIA_MAX_BYTES)) {
                const reason = stat.size === 0 ? t('bots.groupChat.assistant.skippedEmptyFile') : t('bots.groupChat.assistant.skippedOversizedFile');
                skipped.push(reason + ' `' + filename.replace(/[\r\n`]/g, '_') + '`');
                continue;
              }
              produced.push({ id: name, name: filename, category: 'file', mimeType: 'application/octet-stream', size: stat.size, path: fullPath, url: null });
            }
          }
          const assertCurrent = () => {
            if (!current() || running.get(run.execution.id) !== run) throw new Error('STALE_EXECUTOR');
          };
          let contentText = text;
          let files: ChatContentBlock[] = [];
          const ordinaryReply = !run.plan || run.plan.kind === 'talk';
          const allowFileUploads = run.execution.access_mode !== 'chat';
          const validateUpload = async () => {
            assertCurrent();
            if (allowFileUploads && (pending.fileReply?.attachments.length || pending.fileReply?.omittedFiles || pending.fileReply?.unavailableFiles
              || pending.reply?.attachments.some(attachment => attachment.mimeType === 'video/mp4'))) {
              try { await validateExecutionAuthority(run); }
              catch (error) {
                if (error instanceof GroupToolDenial) throw new ChatResponseError('PERMISSION_DENIED', 403);
                throw error;
              }
            }
            assertCurrent();
          };
          try {
            if (terminal.outcome !== 'error') {
              let unavailableMedia = false;
              if (ordinaryReply) {
                pending.fileReply ??= await prepareChatReplyFiles(text, run.sessionId, assertCurrent,
                  !terminal.resultText.trim() ? terminal.resultMessageClientId : undefined,
                  allowFileUploads, allowFileUploads ? run.workingDir : null,
                  allowFileUploads && terminal.resultMessageClientId
                    ? { input: run.clientId, reply: terminal.resultMessageClientId } : undefined);
                const hasReplyFiles = pending.fileReply.attachments.length > 0;
                if (!pending.reply && hasReplyFiles) await validateUpload();
                pending.reply ??= { sourceText: text, ...await prepareChatReplyImages(pending.fileReply.inlineLinkedText ?? pending.fileReply.text, run.sessionId, assertCurrent,
                  pending.fileReply.attachments, hasReplyFiles ? undefined : validateUpload, pending.fileReply.relativeImageUrls,
                  allowFileUploads, pending.fileReply.allowLocalImageImport !== false) };
                contentText = pending.reply.text;
                const mergedReply = mergeChatReplyAttachments(pending.reply.attachments, pending.fileReply.attachments);
                const remainingSlots = Math.max(0, BOT_GROUP_ATTACHMENTS_MAX - produced.length);
                if (mergedReply.length > remainingSlots) unavailableMedia = true;
                produced.push(...mergedReply.slice(0, remainingSlots));
                if (pending.reply.unavailableImages) unavailableMedia = true;
                if (pending.fileReply.omittedFiles) contentText = `${t('bots.groupChat.assistant.filesOutsideWorkingDir')}\n\n${contentText}`;
                if (run.modelNotice) contentText = `${run.modelNotice}\n\n${contentText}`;
              }
              if (ordinaryReply) await validateUpload();
              let omittedDuringUpload = false;
              const uploadedMediaIds = new Map<string, string>();
              files = await media.upload(run.execution.conversation_id, `step:${run.execution.id}:${run.execution.epoch}`,
                produced, run.execution.bot_id, ordinaryReply ? validateUpload : undefined,
                ordinaryReply ? () => { omittedDuringUpload = true; } : undefined,
                (attachment, block) => {
                  if (block.type !== 'media' || !block.mediaId || !attachment.inlineRefKeys?.length) return;
                  for (const refKey of attachment.inlineRefKeys) uploadedMediaIds.set(refKey, block.mediaId);
                });
              contentText = finalizeInlineAttachmentLinks(contentText, uploadedMediaIds);
              if (omittedDuringUpload) await validateUpload();
              if (allowFileUploads && (omittedDuringUpload || pending.fileReply?.unavailableFiles || unavailableMedia)) {
                contentText = `${t('bots.groupChat.assistant.filesUnavailable')}\n\n${contentText}`;
              }
              assertCurrent();
            }
          } catch (error) {
            if (!ordinaryReply || !isPermanentAttachmentUploadError(error)) throw error;
            assertCurrent();
            if (allowFileUploads) await validateUpload();
            deps.log?.warn('Group reply attachments omitted after permanent error', {
              groupId: run.execution.conversation_id,
              executionId: run.execution.id,
              ...chatErrorDiagnostic(error),
            });
            contentText = finalizeInlineAttachmentLinks(
              pending.reply?.text ?? stripReplyImageLinks(unlinkLocalFileLinks(pending.fileReply?.text ?? text)),
              new Map(),
            );
            if (pending.fileReply?.omittedFiles) contentText = `${t('bots.groupChat.assistant.filesOutsideWorkingDir')}\n\n${contentText}`;
            if (run.modelNotice) contentText = `${run.modelNotice}\n\n${contentText}`;
            if (allowFileUploads) contentText = `${t('bots.groupChat.assistant.filesUnavailable')}\n\n${contentText}`;
            files = [];
          }
          if (terminal.outcome === 'error') {
            const failureKey = `${run.execution.id}:${run.execution.epoch}`;
            failureCodes.set(failureKey, terminal.failureCode ?? 'RUNTIME_ERROR');
            if (failureCodes.size > 1000) failureCodes.delete(failureCodes.keys().next().value!);
            if (terminal.failureDiagnostic) {
              recordLocalFailureDiagnostic(failureKey, {
                ...terminal.failureDiagnostic,
                ...(terminal.failureDiagnostic.sessionId ? {} : run.sessionId ? { sessionId: run.sessionId } : {}),
              }, run.unsupportedStartEffort);
            }
          }
          const startedTasks = run.startedTasks ?? [];
          const privateTaskRefs = startedTasks
            .filter(item => item.visibility === 'owner-only')
            .map(item => ({ taskId: item.taskId, ...(item.deviceId ? { deviceId: item.deviceId } : {}) }));
          run.attachedTasks ??= await preparePublicTasks(run, pending);
          const publicTaskViews = run.attachedTasks?.views ?? [];
          const noReplyText = isBotGroupNoReplyText(text);
          const hasPublicContent = !noReplyText || skipped.length > 0 || files.length > 0 || publicTaskViews.length > 0;
          const visibleText = skipped.length ? [skipped.join('\n'), ...(noReplyText ? [] : [contentText])].join('\n\n') : contentText;
          const textBlocks = noReplyText && !files.length && !skipped.length ? [] : [{ type: 'text', text: trimGroupReplyText(visibleText, 16000) || '已完成' }];
          const taskBlocks = publicTaskViews.map(view => taskCards.cardBlock(view));
          const processBlock = botGroupProcessCard({
            groupId: run.execution.conversation_id,
            executionId: run.execution.id,
            sessionId: run.sessionId,
            clientId: run.clientId,
            durationMs: run.durationMs,
            ...(ports.selfDeviceId ? { deviceId: ports.selfDeviceId } : {}),
            ...(privateTaskRefs.length ? { startedTasks: privateTaskRefs } : {}),
          });
          pending.payload = terminal.outcome === 'error' ? { detail: botGroupRuntimeFailureDetail(terminal.failureCode ?? 'RUNTIME_ERROR') }
            : { ...(!hasPublicContent ? {} : {
              ...(() => {
                const roster = run.mentionable;
                const named = !noReplyText && roster ? resolveBotGroupMentions(contentText, { members: roster.members, allLabels: [] })
                  .botIds.filter(target => roster.teammateIds.has(target)) : [];
                return named.length ? { mentions: named } : {};
              })(),
              content: [...textBlocks, ...files, ...taskBlocks, processBlock] }),
              ...(ports.singleSpeaker || run.execution.mask_owner_id ? {} : { continueDiscussion: !run.plan && !noReplyText }) };
          const blocks = pending.payload.content;
          if (!pending.cancelled && run.replyQuote && Array.isArray(blocks) && !readBotGroupQuote(blocks)) {
            const { messageId, members, ownerMembers, multiple, accepts } = run.replyQuote;
            const quote = await quoteSnapshot(run.execution.conversation_id, messageId, Promise.resolve(members),
              false, undefined, accepts, ownerMembers ? Promise.resolve(ownerMembers) : undefined).catch(() => undefined);
            if (quote) {
              if (multiple) {
                const body = blocks.find(block => block.type === 'text');
                if (body) {
                  const replyText = contentText || body.text;
                  const quotedText = splitRichAnswer(replyText)[0]?.kind === 'rich' ? '\n' + replyText : replyText;
                  body.text = trimGroupReplyText(t('bots.groupChat.assistant.replyingTo').replace(/{{(name|text)}}/g,
                    (_, field: string) => field === 'name' ? quote.authorName : quotedText), 16000);
                }
              }
              const card = buildBotGroupQuoteCard(quote);
              if (Buffer.byteLength(JSON.stringify([card, ...blocks])) <= 64 * 1024) {
                pending.autoQuote = card;
                blocks.unshift(card);
              }
            }
          }
        }
        if (!current() || running.get(run.execution.id) !== run || run.settlement !== pending) return;
        const action = pending.cancelled ? 'cancel' : pending.terminal.outcome === 'error' ? 'fail' : 'complete';
        if (!pending.settled) {
          const response = await settleRun(run, action, pending);
          pending.settled = { response };
          if (action === 'complete' && pending.payload && !('content' in pending.payload) && run.noReplyReason) {
            deps.log?.info?.('Group execution completed without a reply', {
              stage: 'settlement', reason: run.noReplyReason,
            });
          }
          if (action === 'complete' && run.attachedTasks) run.attachedTasks.completeReceipt = pending.settled;
        }
        if (!current() || running.get(run.execution.id) !== run || run.settlement !== pending) return;
        if (action === 'cancel') run.attachedTasks ??= await preparePublicTasks(run, pending);
        if (!current() || running.get(run.execution.id) !== run || run.settlement !== pending) return;
        if (run.attachedTasks) await attachPublicTasks(run, pending, run.attachedTasks);
        if (!current() || running.get(run.execution.id) !== run || run.settlement !== pending) return;
        run.lifecycle.markSettled();
        if (action === 'complete' && run.assistant && run.sessionId) {
          void Promise.resolve(deps.onGroupAssistantReplyDelivered?.(run.sessionId)).catch(() => undefined);
        }
        if (pending.cancelled || pending.terminal.outcome === 'error') textProgress.delete(run.sessionId);
        else if (run.textProgress) {
          const runtime = laneContext(run.sessionId);
          if (runtime && runtime.contextTokens > 0) textProgress.set(run.sessionId, {
            ...run.textProgress, runtime, executionId: run.execution.id,
          });
          else textProgress.delete(run.sessionId);
        }
        const rejectedBatch = action === 'fail' && pending.terminal.undispatched && pending.terminal.imageBudgetRejected
          ? run.historyImageBatch : undefined;
        if (rejectedBatch || (action === 'complete' && run.attachmentAfter !== undefined)) {
          try {
            const settings = workspaces().read(run.execution.conversation_id) ?? { projectDir: null, plans: {} };
            const previous = settings.attachmentAfter?.[run.sessionId] ?? '0';
            const rejected = settings.rejectedHistory?.[run.sessionId] ?? {};
            if (rejectedBatch) {
              for (const mediaId of rejectedBatch.media) {
                const seen = rejected[mediaId];
                if (seen === undefined || BigInt(seen) > BigInt(rejectedBatch.sourceSeq)) rejected[mediaId] = rejectedBatch.sourceSeq;
              }
              settings.rejectedHistory = { ...settings.rejectedHistory, [run.sessionId]: rejected };
              workspaces().save(run.execution.conversation_id, settings);
            } else if (run.attachmentAfter !== undefined && BigInt(run.attachmentAfter) > BigInt(previous)) {
              settings.attachmentAfter = { ...settings.attachmentAfter, [run.sessionId]: run.attachmentAfter };
              if (settings.rejectedHistory) {
                for (const [id, seq] of Object.entries(rejected)) {
                  if (BigInt(seq) <= BigInt(run.attachmentAfter)) delete rejected[id];
                }
                if (!Object.keys(rejected).length) delete settings.rejectedHistory[run.sessionId];
              }
              workspaces().save(run.execution.conversation_id, settings);
            }
          } catch (error) {
            deps.log?.warn('Chat attachment progress was not saved', { error: error instanceof Error ? error.name : 'Error' });
          }
        }
        if (run.execution.mask_kind === 'digest' && !pending.cancelled && pending.terminal.outcome !== 'error') {
          const bot = localBot(run.execution.bot_id);
          if (bot && ports.companion) await ports.companion.receivePrivateReport(bot.id);
        }
        if (!pending.cancelled && run.plan && ports.onStepSettled) {
          const s = await snapshot(run.execution.conversation_id);
          const step = run.plan.steps[run.execution.plan_step!];
          const latest = (await api<ServerPlan[]>(`/conversations/${s.room.id}/plans?ids=${run.plan.id}`)).find(p => p.id === run.plan!.id);
          if (latest?.status !== 'running' && !s.reads?.some(read => read.thread_key === 'main' && read.muted)) {
            const settledBotId = localBot(run.execution.bot_id)?.id;
            ports.onStepSettled?.({ groupId: s.room.id, groupName: s.room.name,
              memberBotIds: s.members.flatMap(m => localBot(m.id)?.id ?? []), planId: run.plan.id, position: step.position,
              ...(settledBotId ? { botId: settledBotId } : {}),
              botName: step.botName, task: step.task, outcome: pending.terminal.outcome === 'error' ? 'failed' : 'done', planDone: latest?.status === 'done' });
          }
        }
      } catch (error) {
        if (error instanceof ChatResponseError && error.message === 'STOP_REQUESTED' && !pending.cancelled) {
          run.lifecycle.beginSettlement(pending.terminal, true);
          run.settlement = { terminal: pending.terminal, cancelled: true, payload: {}, retryAt: 0 };
          run.releaseToolAuthority?.();
          await stopRunSession(run, true);
          return;
        }
        const recoveringAuth = error instanceof ChatResponseError && recoverableAuth(error);
        if (error instanceof SettlementRefused) {
          if (retireRefusedSettlement(run, pending)) return;
          deps.log?.warn('Group settlement could not be retired', { groupId: run.execution.conversation_id,
            ...chatErrorDiagnostic(error.refusal), ...refusalDetails(error.refusal) });
        } else if (!(error instanceof ChatResponseError) || retryableResponse(error)) {
          const rateLimited = chatErrorDiagnostic(error).status === 429;
          const retryAt = rateLimited && error instanceof Error && 'retryAt' in error && typeof error.retryAt === 'number' ? error.retryAt : 0;
          const delayed = recoveringAuth || rateLimited;
          pending.keepLease = delayed;
          pending.retryAt = delayed
            ? Math.max(Date.now() + CHAT_AUTH_RETRY_MS, retryAt)
            : Date.now() + 15000;
          return;
        }
        unpublishable = error;
      } finally { run.delivery = undefined; }
      if (running.get(run.execution.id) === run && run.settlement === pending) {
        if (unpublishable !== undefined) {
          deps.log?.warn('Group turn ended without publishing a result', {
            groupId: run.execution.conversation_id, executionId: run.execution.id, outcome: pending.terminal.outcome,
            ...chatErrorDiagnostic(unpublishable),
          });
        }
        run.releaseToolAuthority?.();
        forgetRun(run);
        changed(run.execution.conversation_id);
      }
    })();
    return run.delivery;
  }

  return { cancelExecution, deliverSettlement, recoverTaskCards, settleExecution, stopRunSession };
}
