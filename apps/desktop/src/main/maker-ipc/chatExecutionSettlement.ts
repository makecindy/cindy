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
  CHAT_AUTH_RETRY_MS, ChatResponseError, chatErrorDiagnostic, contentShapes, detailsDiagnostic,
  isPermanentAttachmentUploadError, recoverableAuth, retryableResponse,
} from './chatServerErrors.js';
import type { ChatUploadAttachment } from './chatServerMediaCore.js';
import type { ChatContentBlock } from './chatServerMigration.js';
import { mergeChatReplyAttachments, stripReplyComponentMediaSources, trimGroupReplyText } from './chatServerReplyAttachments.js';
import { unlinkLocalFileLinks } from '../im/shared/localFileLinks.js';
import { localTaskImagePath, rewriteTaskImageReferences, taskImageReferences } from '../cindy-media/taskImageMarkdown.js';

const fallbackImageLabel = (image: { alt: string }) => image.alt.replace(/[\\`*_{}[\]<>#!|]/g, '\\$&');

function stripFallbackLocalMedia(text: string): string {
  const unlinked = unlinkLocalFileLinks(text);
  const refs = new Map<string, string>();
  for (const ref of taskImageReferences(unlinked)) {
    if (localTaskImagePath(ref.url) || /^(cindy-media|xdt-image):\/\//.test(ref.url)
      || (!/^[a-z][a-z0-9+.-]*:/i.test(ref.url) && !/^(\/\/|[#?])/.test(ref.url))) {
      refs.set(ref.url, ref.url);
    }
  }
  return stripReplyComponentMediaSources(rewriteTaskImageReferences(unlinked, refs, fallbackImageLabel));
}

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

class SettlementRefused extends Error {
  constructor(readonly refusal: unknown) { super('SETTLEMENT_REFUSED'); }
}

export function createChatExecutionSettlement(ports: SettlementPorts, state: SettlementState) {
  const { request: api, changed, current, localBot, media, quoteSnapshot, runtime: deps, snapshot, translate: t,
    workspaces, prepareReplyFiles: prepareChatReplyFiles, prepareReplyImages: prepareChatReplyImages } = ports;
  const { running, textProgress, laneContext, failureCodes, recordLocalFailureDiagnostic,
    updateExecution, validateExecutionAuthority, forgetRun } = state;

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
    if (abort || terminal.outcome === 'error') textProgress.delete(run.sessionId);
    if (!run.settlement) {
      run.lifecycle.beginSettlement(terminal);
      run.durationMs = Math.max(0, Date.now() - run.started);
      run.settlement = { terminal: { ...terminal }, retryAt: 0 };
      run.releaseToolAuthority?.();
      if (abort) await stopRunSession(run);
    }
    await deliverSettlement(run);
  }
  type Settlement = NonNullable<Running['settlement']>;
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
    if (!contentRefusal(action, refusal)) throw refusal;
    reportRefusal(run, action, refusal, payload.content, 1);
    if (!dropProcessLocator(payload)) throw new SettlementRefused(refusal);
    const retried = await attempt();
    if (!retried) return;
    if (!contentRefusal(action, retried)) throw retried;
    reportRefusal(run, action, retried, payload.content, 2);
    throw new SettlementRefused(retried);
  }
  function invalidInput(error: unknown): error is ChatResponseError {
    return error instanceof ChatResponseError && error.status === 400 && error.message === 'INVALID_INPUT';
  }
  function contentRefusal(action: string, error: unknown): error is ChatResponseError {
    return action === 'complete' && error instanceof ChatResponseError && !retryableResponse(error)
      && error.status >= 400 && error.status < 500 && error.status !== 408
      && ['INVALID_INPUT', 'INVALID_PARAMS', 'REQUEST_FAILED'].includes(error.message);
  }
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
                  allowFileUploads, allowFileUploads ? run.workingDir : null);
                const hasReplyFiles = pending.fileReply.attachments.length > 0;
                if (!pending.reply && hasReplyFiles) await validateUpload();
                pending.reply ??= { sourceText: text, ...await prepareChatReplyImages(pending.fileReply.text, run.sessionId, assertCurrent,
                  pending.fileReply.attachments, hasReplyFiles ? undefined : validateUpload, pending.fileReply.relativeImageUrls, allowFileUploads) };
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
              files = await media.upload(run.execution.conversation_id, `step:${run.execution.id}:${run.execution.epoch}`,
                produced, run.execution.bot_id, ordinaryReply ? validateUpload : undefined,
                ordinaryReply ? () => { omittedDuringUpload = true; } : undefined);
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
            contentText = pending.reply?.text ?? stripFallbackLocalMedia(pending.fileReply?.text ?? text);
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
              });
            }
          }
          pending.payload = terminal.outcome === 'error' ? { detail: botGroupRuntimeFailureDetail(terminal.failureCode ?? 'RUNTIME_ERROR') }
            : { ...(isBotGroupNoReplyText(text) && !files.length ? {} : {
              ...(() => {
                const named = run.mentionable?.length ? resolveBotGroupMentions(contentText, { members: run.mentionable, allLabels: [] }).botIds.filter(target => target !== run.execution.bot_id) : [];
                return named.length ? { mentions: named } : {};
              })(),
              content: [{ type: 'text', text: trimGroupReplyText(contentText, 16000) || '已完成' }, ...files, botGroupProcessCard({ groupId: run.execution.conversation_id, executionId: run.execution.id, sessionId: run.sessionId, clientId: run.clientId, durationMs: run.durationMs, ...(ports.selfDeviceId ? { deviceId: ports.selfDeviceId } : {}) })] }),
              ...(ports.singleSpeaker || run.execution.mask_owner_id ? {} : { continueDiscussion: !run.plan && !isBotGroupNoReplyText(text) }) };
          const blocks = pending.payload.content;
          if (!pending.cancelled && run.replyQuote && Array.isArray(blocks) && !readBotGroupQuote(blocks)) {
            const { messageId, members, multiple } = run.replyQuote;
            const quote = await quoteSnapshot(run.execution.conversation_id, messageId, Promise.resolve(members), false).catch(() => undefined);
            if (quote) {
              if (multiple) {
                const body = blocks.find(block => block.type === 'text');
                if (body) body.text = trimGroupReplyText(t('bots.groupChat.assistant.replyingTo').replace(/{{(name|text)}}/g,
                  (_, field: string) => field === 'name' ? quote.authorName : body.text), 16000);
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
          if (latest?.status !== 'running' && !s.reads?.some(read => read.thread_key === 'main' && read.muted)) ports.onStepSettled?.({ groupId: s.room.id, groupName: s.room.name,
            memberBotIds: s.members.flatMap(m => localBot(m.id)?.id ?? []), planId: run.plan.id, position: step.position,
            botName: step.botName, task: step.task, outcome: pending.terminal.outcome === 'error' ? 'failed' : 'done', planDone: latest?.status === 'done' });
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

  return { cancelExecution, deliverSettlement, settleExecution, stopRunSession };
}
