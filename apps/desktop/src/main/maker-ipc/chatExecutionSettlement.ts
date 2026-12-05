import path from 'node:path';
import { resolveBotGroupMentions } from '@cindy/maker-shared/botGroupMentions';
import {
  BOT_GROUP_ATTACHMENTS_MAX, botGroupProcessCard, buildBotGroupQuoteCard, isBotGroupNoReplyText, readBotGroupQuote,
  type BotGroupLocalFailureDiagnostic, type BotGroupRuntimeFailureCode,
} from '../../shared/botGroupChat.js';
import type { BotGroupLaneTerminal } from './botGroupChatService.js';
import { GroupToolDenial } from './botGroupToolAuthorizationCore.js';
import { botGroupRuntimeFailureDetail, buildBotGroupLocalFailureDiagnostic } from './botGroupRuntimeFailure.js';
import type { ChatExecutionCorePorts, ChatExecutionRun as Running, ChatExecutionTextProgress, ServerPlan } from './chatExecutionCore.js';
import {
  CHAT_AUTH_RETRY_MS, ChatResponseError, chatErrorDiagnostic, chatGroupFailure, contentShapes, detailsDiagnostic,
  fileRefusedHere, recoverableAuth, retryableResponse,
} from './chatServerErrors.js';
import type { ChatUploadAttachment } from './chatServerMediaCore.js';
import type { ChatContentBlock } from './chatServerMigration.js';
import { mergeChatReplyAttachments } from './chatServerReplyAttachments.js';

type SettlementPorts = Pick<ChatExecutionCorePorts, 'abortClaimedInput' | 'changed' | 'companion' | 'current' | 'disableTeammateMentions'
  | 'localBot' | 'media' | 'onStepSettled' | 'prepareReplyFiles' | 'prepareReplyImages' | 'quoteSnapshot' | 'request'
  | 'runtime' | 'selfDeviceId' | 'singleSpeaker' | 'snapshot' | 'statFile' | 'storedReply' | 'translate' | 'workspaces'>;

interface SettlementState {
  running: ReadonlyMap<string, Running>;
  textProgress: Map<string, ChatExecutionTextProgress>;
  laneContext: (sessionId: string) => { key: string; contextTokens: number } | null;
  failureCodes: Map<string, BotGroupRuntimeFailureCode>;
  recordLocalFailureDiagnostic: (key: string, diagnostic: BotGroupLocalFailureDiagnostic) => void;
  updateExecution: (run: Running, action: string, extra?: Record<string, unknown>) => Promise<unknown>;
  validateExecutionAuthority: (run: Running) => Promise<void>;
  forgetRun: (run: Running) => void;
}

/**
 * The group's terminal result was definitely refused for its content — not for auth, permissions
 * or the lease. The reply cannot be published, so the turn has to end as a failure instead.
 */
class SettlementRefused extends Error {
  constructor(readonly refusal: unknown) { super('SETTLEMENT_REFUSED'); }
}

/** Prepares, classifies and delivers a result using the original execution's receipt. */
export function createChatExecutionSettlement(ports: SettlementPorts, state: SettlementState) {
  const { request: api, changed, current, localBot, media, quoteSnapshot, runtime: deps, snapshot, translate: t,
    workspaces, prepareReplyFiles: prepareChatReplyFiles, prepareReplyImages: prepareChatReplyImages } = ports;
  const { running, textProgress, laneContext, failureCodes, recordLocalFailureDiagnostic,
    updateExecution, validateExecutionAuthority, forgetRun } = state;

  /**
   * Task inputs are stopped only for an explicit stop or confirmed loss of room access,
   * scoped to this execution's input identity. Other lease failures/disposal leave tasks alone.
   */
  function stopRunSession(run: Running, explicit = false): Promise<void> {
    if (!run.sessionId || (run.inTask && !explicit)) return Promise.resolve();
    const stop = ports.abortClaimedInput
      ? ports.abortClaimedInput(run.sessionId, run.clientId)
      : run.inTask ? deps.abortLane(run.sessionId, run.clientId) : deps.abortLane(run.sessionId);
    return stop.catch(() => undefined);
  }
  /** Keep Desktop stop and receipt delivery ordered by the pending settlement. */
  async function cancelExecution(run: Running): Promise<void> {
    if (!current() || running.get(run.execution.id) !== run) return;
    if (!run.settlement?.cancelled) {
      const terminal = { sessionId: run.sessionId, activeInputClientId: run.clientId, outcome: 'done' as const, resultText: '' };
      // A stop can arrive after the server received the reply, while the
      // follow-up plan read still holds this run. The stop still needs a receipt.
      run.lifecycle.beginSettlement(terminal, true);
      run.settlement = { terminal, cancelled: true, payload: {}, retryAt: 0 };
      run.releaseToolAuthority?.();
      await stopRunSession(run, true);
    }
    // Keep the lane resolvable while the existing cancel receipt is being delivered.
    // A transport failure retries this receipt, never the model or a completion reply.
    await deliverSettlement(run);
  }
  async function settleExecution(run: Running, terminal: BotGroupLaneTerminal, abort = false): Promise<void> {
    if (!current() || running.get(run.execution.id) !== run) return;
    if (abort || terminal.outcome === 'error') textProgress.delete(run.sessionId);
    if (!run.settlement) {
      run.lifecycle.beginSettlement(terminal);
      run.durationMs = Math.max(0, Date.now() - run.started);
      run.settlement = { terminal: { ...terminal }, retryAt: 0 };
      run.releaseToolAuthority?.();
      // Retries and late SDK events must not abort the lane again or change its result.
      if (abort) await stopRunSession(run);
    }
    await deliverSettlement(run);
  }
  type Settlement = NonNullable<Running['settlement']>;
  /**
   * The terminal result goes out once, with one explainable degradation: a completion the server
   * definitely refuses for its content is retried without the optional `cindy.work-record`
   * locator, so a reply the companion already wrote still reaches the group instead of being lost
   * (#8598). Same operation, same text and files — the card contract itself is never rewritten to
   * slip past validation, and the refusal plus what was left out stay in the log.
   *
   * Only the settlement request is judged here: a later `plans`/`snapshot` read that fails must not
   * be mistaken for a refused reply and turn a published answer into a failure.
   *
   * An automatic quote is optional. Try without it before interpreting INVALID_INPUT as a
   * mentions refusal, so a rejected quote does not interrupt a teammate hand-off.
   *
   * A server without teammate mentions (a replica not yet updated during a deploy, or
   * a rollback) refuses the unknown `mentions` field at validation, where nothing is stored: the
   * same operation is sent once more without it, so the reply is posted and wakes nobody. Once the
   * server accepts a body without `mentions`, replies stop naming teammates until `/me` is read again.
   */
  async function settleRun(run: Running, action: string, pending: Settlement) {
    const payload = pending.payload!;
    const attempt = () => updateExecution(run, action, payload).then(() => null, (error: unknown) => error);
    let refusal = await attempt();
    if (contentRefusal(action, refusal) && pending.autoQuote && Array.isArray(payload.content)
      && payload.content.includes(pending.autoQuote)) {
      reportRefusal(run, action, refusal, payload.content, 1);
      payload.content = payload.content.filter(block => block !== pending.autoQuote);
      refusal = await attempt();
    }
    if (action === 'complete' && 'mentions' in payload && invalidInput(refusal)) {
      deps.log?.warn('Group reply mentions refused', { groupId: run.execution.conversation_id,
        ...chatErrorDiagnostic(refusal), ...refusalDetails(refusal) });
      delete payload.mentions;
      refusal = await attempt();
      if (!invalidInput(refusal) && (!refusal || refusal instanceof ChatResponseError)) ports.disableTeammateMentions();
    }
    if (!refusal) return;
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
    if (!retried) return;
    if (!contentRefusal(action, retried)) {
      // The degraded attempt can be refused for the lease or access instead of the content: there is
      // nothing left to drop, so it retires as a failure exactly like the first attempt (#7394).
      if (definitiveRefusal(action, retried)) { reportRefusal(run, action, retried, payload.content, 2); throw new SettlementRefused(retried); }
      throw retried;
    }
    // Describe the request that was actually refused this time: the locator is gone by now, so the
    // second refusal must not be paired with the first attempt's block shapes.
    reportRefusal(run, action, retried, payload.content, 2);
    throw new SettlementRefused(retried);
  }
  /** The server's request validation refused the body (its schema errors are 400 `INVALID_INPUT`). */
  function invalidInput(error: unknown): error is ChatResponseError {
    return error instanceof ChatResponseError && error.status === 400 && error.message === 'INVALID_INPUT';
  }
  /** A 4xx the server means as "this content will never be accepted": not auth, permissions or the lease. */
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
  /** What was refused, without any message text: action, block shapes and the server's own field. */
  function reportRefusal(run: Running, action: string, error: ChatResponseError, blocks: unknown, attempt: number) {
    deps.log?.warn(attempt === 1 ? 'Group settlement refused' : 'Group settlement refused again', {
      groupId: run.execution.conversation_id, action, attempt,
      ...(Array.isArray(blocks) ? { blocks: contentShapes(blocks) } : {}), ...chatErrorDiagnostic(error), ...refusalDetails(error) });
  }
  function refusalDetails(error: unknown) {
    const details = error instanceof ChatResponseError ? detailsDiagnostic(error.details) : undefined;
    return details === undefined ? {} : { details };
  }
  /**
   * The reply cannot be published at all. Retire the turn as a failure through the same delivery
   * ladder rather than leaving it to a lease nobody releases: a refused settlement keeps the run,
   * so a transient failure of this receipt keeps retrying with the existing backoff and lease
   * renewal, and the group gets the failure it already knows how to present (#8598).
   */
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
  function deliverSettlement(run: Running): Promise<void> {
    if (run.delivery) return run.delivery;
    const pending = run.settlement;
    if (!pending || !current() || running.get(run.execution.id) !== run || Date.now() < pending.retryAt) return Promise.resolve();
    run.delivery = (async () => {
      // Set when the server refused the result and every notice built from it: nothing can reach
      // the group any more, so this turn leaves a local trace instead (issue #9909).
      let unpublishable: unknown;
      try {
        if (!pending.payload) {
          let terminal = pending.terminal;
          let text = pending.reply?.sourceText ?? terminal.resultText;
          if (!pending.reply && !text.trim() && terminal.resultMessageClientId) text = (await ports.storedReply(terminal.sessionId, terminal.resultMessageClientId)) ?? '';
          const produced: ChatUploadAttachment[] = [];
          if (terminal.outcome !== 'error' && run.workspace && run.beforeFiles && deps.workDir) {
            const files = await deps.workDir.changedFiles(run.workspace.workDir, run.beforeFiles);
            for (const name of files) {
              const fullPath = path.resolve(run.workspace.workDir, name);
              if (!fullPath.startsWith(path.resolve(run.workspace.workDir) + path.sep)) continue;
              const stat = await ports.statFile(fullPath);
              if (stat.isFile()) produced.push({ id: name, name: path.basename(name), category: 'file', mimeType: 'application/octet-stream', size: stat.size, path: fullPath, url: null });
            }
          }
          const assertCurrent = () => {
            if (!current() || running.get(run.execution.id) !== run) throw new Error('STALE_EXECUTOR');
          };
          let contentText = text;
          let files: ChatContentBlock[] = [];
          const ordinaryReply = !run.plan || run.plan.kind === 'talk';
          const validateUpload = async () => {
            assertCurrent();
            if (pending.fileReply?.attachments.length || pending.fileReply?.omittedFiles || pending.fileReply?.unavailableFiles
              || pending.reply?.attachments.some(attachment => attachment.mimeType === 'video/mp4')) {
              try { await validateExecutionAuthority(run); }
              catch (error) {
                // Definitive revocation ends delivery; transport failures retain
                // the same result for retry without running the Agent again.
                if (error instanceof GroupToolDenial) throw new ChatResponseError('PERMISSION_DENIED', 403);
                throw error;
              }
            }
            assertCurrent();
          };
          try {
            if (terminal.outcome !== 'error') {
              if (ordinaryReply) {
                pending.fileReply ??= await prepareChatReplyFiles(text, run.sessionId, () => {
                  assertCurrent();
                  if (run.execution.access_mode === 'chat') throw new Error('ATTACHMENT_UNAVAILABLE');
                }, !terminal.resultText.trim() ? terminal.resultMessageClientId : undefined, !run.execution.mask_owner_id);
                // Authorize media preparation before it reads any local bytes. A text-only
                // result needs just the delivery check below, even if all links were omitted.
                const hasReplyFiles = pending.fileReply.attachments.length > 0;
                if (!pending.reply && hasReplyFiles) await validateUpload();
                pending.reply ??= { sourceText: text, ...await prepareChatReplyImages(pending.fileReply.text, run.sessionId, assertCurrent,
                  pending.fileReply.attachments, hasReplyFiles ? undefined : validateUpload) };
                contentText = pending.reply.text;
                // Keep the notice inside the existing text budget, including on
                // retries. It describes omitted references, not a failed turn.
                if (pending.fileReply.omittedFiles) contentText = `${t('bots.groupChat.assistant.filesOutsideWorkingDir')}\n\n${contentText}`;
                if (run.modelNotice) contentText = `${run.modelNotice}\n\n${contentText}`;
                produced.push(...mergeChatReplyAttachments(pending.reply.attachments, pending.fileReply.attachments));
                if (produced.length > BOT_GROUP_ATTACHMENTS_MAX) throw new Error('ATTACHMENT_UNAVAILABLE');
              }
              if (ordinaryReply) await validateUpload();
              let omittedDuringUpload = false;
              files = await media.upload(run.execution.conversation_id, `step:${run.execution.id}:${run.execution.epoch}`,
                produced, run.execution.bot_id, ordinaryReply ? validateUpload : undefined,
                ordinaryReply ? () => { omittedDuringUpload = true; } : undefined);
              if (omittedDuringUpload) await validateUpload();
              if (omittedDuringUpload || pending.fileReply?.unavailableFiles) {
                contentText = `${t('bots.groupChat.assistant.filesUnavailable')}\n\n${contentText}`;
              }
              assertCurrent();
            }
          } catch (error) {
            const { code, status } = chatErrorDiagnostic(error);
            const permanentMediaResponse = error instanceof ChatResponseError && !retryableResponse(error)
              && !['AUTH_REQUIRED', 'PERMISSION_DENIED', 'NOT_FOUND', 'GROUP_DISSOLVED', 'GROUP_ARCHIVED'].includes(chatGroupFailure(error).errorCode)
              && !['STALE_EXECUTOR', 'STALE_EXECUTION', 'EXECUTION_EXPIRED'].includes(code);
            const permanentUpload = code === 'MEDIA_UPLOAD_FAILED' && status !== undefined
              && status >= 400 && status < 500 && ![408, 429].includes(status);
            if (!ordinaryReply || !(fileRefusedHere(error) || permanentMediaResponse || permanentUpload
              || ['INVALID_MEDIA_URL', 'ERR_INVALID_URL'].includes(code))) throw error;
            terminal = pending.terminal = {
              ...terminal,
              outcome: 'error',
              failureCode: 'RUNTIME_ERROR',
              failureDiagnostic: buildBotGroupLocalFailureDiagnostic(error, 'delivery', run.sessionId),
            };
          }
          if (terminal.outcome === 'error') {
            const failureKey = `${run.execution.id}:${run.execution.epoch}`;
            failureCodes.set(failureKey, terminal.failureCode ?? 'RUNTIME_ERROR');
            if (failureCodes.size > 1000) failureCodes.delete(failureCodes.keys().next().value!);
            if (terminal.failureDiagnostic) {
              recordLocalFailureDiagnostic(failureKey, {
                ...terminal.failureDiagnostic,
                ...(terminal.failureDiagnostic.sessionId ? {} : run.sessionId ? { sessionId: run.sessionId } : {}),
              });
            }
          }
          pending.payload = terminal.outcome === 'error' ? { detail: botGroupRuntimeFailureDetail(terminal.failureCode ?? 'RUNTIME_ERROR') }
            : { ...(isBotGroupNoReplyText(text) && !files.length ? {} : {
              ...(() => {
                const named = run.mentionable?.length ? resolveBotGroupMentions(contentText, { members: run.mentionable, allLabels: [] }).botIds.filter(target => target !== run.execution.bot_id) : [];
                return named.length ? { mentions: named } : {};
              })(),
              content: [{ type: 'text', text: contentText.slice(0, 16000) || '已完成' }, ...files, botGroupProcessCard({ groupId: run.execution.conversation_id, executionId: run.execution.id, sessionId: run.sessionId, clientId: run.clientId, durationMs: run.durationMs, ...(ports.selfDeviceId ? { deviceId: ports.selfDeviceId } : {}) })] }),
              // A single-speaker server never chains rounds, so there is nothing to continue.
              ...(ports.singleSpeaker || run.execution.mask_owner_id ? {} : { continueDiscussion: !run.plan && !isBotGroupNoReplyText(text) }) };
          const blocks = pending.payload.content;
          if (!pending.cancelled && run.replyQuote && Array.isArray(blocks) && !readBotGroupQuote(blocks)) {
            const { messageId, members, multiple } = run.replyQuote;
            const quote = await quoteSnapshot(run.execution.conversation_id, messageId, Promise.resolve(members), false).catch(() => undefined);
            if (quote) {
              if (multiple) {
                const body = blocks.find(block => block.type === 'text');
                if (body) body.text = t('bots.groupChat.assistant.replyingTo').replace(/{{(name|text)}}/g,
                  (_, field: string) => field === 'name' ? quote.authorName : body.text).slice(0, 16000);
              }
              const card = buildBotGroupQuoteCard(quote);
              // Chat Server limits serialized content (including card fallback) to 64 KiB.
              if (Buffer.byteLength(JSON.stringify([card, ...blocks])) <= 64 * 1024) {
                pending.autoQuote = card;
                blocks.unshift(card);
              }
            }
          }
        }
        if (!current() || running.get(run.execution.id) !== run || run.settlement !== pending) return;
        const action = pending.cancelled ? 'cancel' : pending.terminal.outcome === 'error' ? 'fail' : 'complete';
        await settleRun(run, action, pending);
        if (!current() || running.get(run.execution.id) !== run || run.settlement !== pending) return;
        run.lifecycle.markSettled();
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
          // Remember the attachment window examined by this settled lane. This is local progress,
          // not server authority, and cannot cross an authorization or Thread lane.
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
            // A progress-write failure may resend files, never fail/replay an already posted reply.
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
          if (latest?.status !== 'running' && !s.reads?.some(read => read.thread_key === 'main' && read.muted)) ports.onStepSettled?.({ groupId: s.room.id, groupName: s.room.name,
            memberBotIds: s.members.flatMap(m => localBot(m.id)?.id ?? []), planId: run.plan.id, position: step.position,
            botName: step.botName, task: step.task, outcome: pending.terminal.outcome === 'error' ? 'failed' : 'done', planDone: latest?.status === 'done' });
        }
      } catch (error) {
        if (error instanceof ChatResponseError && error.message === 'STOP_REQUESTED' && !pending.cancelled) {
          // A remote stop can race the final reply. Retire the lease with cancel,
          // without publishing that reply or waiting for the server's lease expiry.
          run.lifecycle.beginSettlement(pending.terminal, true);
          run.settlement = { terminal: pending.terminal, cancelled: true, payload: {}, retryAt: 0 };
          run.releaseToolAuthority?.();
          await stopRunSession(run, true);
          return;
        }
        // Keep the result during transport/temporary service failures. A definitive
        // rejection (including revoked/expired leases) must never rerun the Agent
        // or post the private result under a new execution identity.
        const recoveringAuth = error instanceof ChatResponseError && recoverableAuth(error);
        // The reply itself was refused: publish the failure instead, and keep the run so a
        // transient failure of that receipt is retried rather than forgotten (#8598).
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
        // Only a turn whose result could not be published at all is worth this line: `settleRun`
        // returning normally means the group (or its failure notice) received it.
        if (unpublishable !== undefined) {
          deps.log?.warn('Group turn ended without publishing a result', {
            groupId: run.execution.conversation_id, executionId: run.execution.id, outcome: pending.terminal.outcome,
            ...chatErrorDiagnostic(unpublishable),
          });
        }
        run.releaseToolAuthority?.();
        forgetRun(run);
        // Refresh both delivered results and local failures without waiting for an echo.
        changed(run.execution.conversation_id);
      }
    })();
    return run.delivery;
  }

  return { cancelExecution, deliverSettlement, settleExecution, stopRunSession };
}
