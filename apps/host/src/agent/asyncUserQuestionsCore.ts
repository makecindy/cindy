import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { AskUserQuestionImageAttachment, InteractionDecision, InteractionRequest, SendOrigin, Session } from '@cindy/maker-core';
import type { XdtHelperMcpDeps } from '@cindy/mcps';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import { getDeviceLinkInvokeContext, readDeviceLinkModelSelectionOrigin } from '../../../desktop/src/main/device-link/invoke-context.js';
import {
  persistAskUserQuestionAttachments,
  validateAskUserQuestionAttachments,
  type AskUserQuestionImageIngestDeps,
} from '../../../desktop/src/main/maker-ipc/askUserQuestionAttachments.js';
import { stampSharedTaskInput } from '../../../desktop/src/main/maker-ipc/sharedTaskInput.js';
import {
  hasChannelQuestionRoute,
  isGuestChannelQuestionOrigin,
  isOwnerChannelQuestionAnswer,
  isOwnerDirectImOrigin,
  questionSourceTurn,
} from '../../../desktop/src/main/maker-ipc/telegramQuestionReply.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';

export interface HostAsyncQuestionInputItem {
  clientId: string;
  content: string;
  persistedContent: string;
  chatMessage: { content: string };
  files?: AskUserQuestionImageAttachment[];
  inheritTargetPlanMode?: true;
  channelQuestionOrigin?: SendOrigin;
  channelGuestInput?: true;
  sharedTask?: Parameters<typeof stampSharedTaskInput>[1];
}

export interface HostAsyncQuestionPendingEntry {
  sessionId: string;
  request: InteractionRequest;
}

export interface HostAsyncQuestionPorts {
  isCurrent(): boolean;
  isBoundaryPending(): boolean;
  isProfileHeld(): boolean;
  getSession(sessionId: string): Session | undefined;
  isExecutionPaused(sessionId: string): boolean;
  isPausedForUncertainDelivery?(sessionId: string): boolean;
  getProjection(sessionId: string): { queuePaused?: boolean };
  steer(
    sessionId: string,
    item: HostAsyncQuestionInputItem,
    control: {
      expectedTurn: { session: Session; turnGeneration: number };
      beforeMutation(): Promise<void>;
    },
  ): Promise<boolean>;
  enqueue(
    sessionId: string,
    item: HostAsyncQuestionInputItem,
  ): Promise<unknown>;
  resume(sessionId: string): Promise<unknown>;
  getPending(requestId: string): HostAsyncQuestionPendingEntry | undefined;
  settleInteraction(sessionId: string, requestId: string, decision: unknown, replyClientId?: string): boolean;
  reconcilePending(sessionId: string, requestId: string): boolean;
  reconcileHistory(sessionId: string, requestId: string): void;
  noteUserAnswer?(sessionId: string, clientId: string): void;
  attachments?: AskUserQuestionImageIngestDeps;
}

function hashQuestionAnswer(text: string, attachments?: readonly AskUserQuestionImageAttachment[]): string {
  const hash = createHash('sha256').update(text);
  if (attachments?.length) {
    hash.update('\0');
    hash.update(JSON.stringify(attachments.map((file) => [
      file.url ?? '',
      file.path,
      file.name,
      file.size,
      file.mimeType,
      file.annotated === true,
      file.base64 ? file.base64.length : 0,
    ])));
  }
  return hash.digest('hex');
}

function normalizeQuestionDecision(
  raw: Record<string, unknown>,
  attachments?: AskUserQuestionImageAttachment[],
): Record<string, unknown> | null {
  if (!raw.answers || typeof raw.answers !== 'object' || Array.isArray(raw.answers)
    || Object.values(raw.answers).some(answer => typeof answer !== 'string')) {
    return null;
  }
  if (raw.skippedKeys !== undefined && (!Array.isArray(raw.skippedKeys)
    || raw.skippedKeys.some(key => typeof key !== 'string'))) {
    return null;
  }
  const {
    answeredBy: _ignoredClientResponder,
    images: _ignoredImages,
    skippedKeys: rawSkipped,
    attachments: _rawAttachments,
    ...rest
  } = raw;
  const skippedKeys = Array.isArray(rawSkipped)
    ? [...new Set(rawSkipped.map(key => key.trim()).filter(Boolean))]
    : undefined;
  const emptyWithoutSkips = Object.keys(rest.answers as Record<string, string>).length === 0
    && !skippedKeys?.length
    && !attachments?.length;
  return {
    ...rest,
    kind: 'ask_user_question',
    ...(skippedKeys?.length ? { skippedKeys } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(emptyWithoutSkips ? { dismissed: true } : {}),
  };
}

export function createHostAsyncQuestionController(ports: HostAsyncQuestionPorts) {
  const replyClientIds = new Map<string, string>();
  const rendererAnswer = new AsyncLocalStorage<{ session: Session; requestId: string } | null>();

  const bindSession = (session: Session | null | undefined): void => {
    if (!session || typeof session.setAsyncQuestionAnswerDispatcher !== 'function') return;
    session.setAsyncQuestionAnswerDispatcher(async (text, signal, requestId, displayText, origin, attachments) => {
      const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
      const pausedBeforeAnswer = ports.getProjection(session.id).queuePaused === true;
      const assertCurrent = () => {
        if (signal.aborted || !ports.isCurrent() || ports.isBoundaryPending() || ports.isProfileHeld() || ports.getSession(session.id) !== session) {
          throw new Error('Question session changed');
        }
        if (ports.isExecutionPaused(session.id)) {
          throw new Error('Question session is paused');
        }
        if (sharedTask && (!sharedTask.isCurrent() || !sharedTask.authorize('input.send'))) {
          throw new Error('[PERMISSION_DENIED] SharedTask task access denied');
        }
      };
      assertCurrent();
      const digest = hashQuestionAnswer(text, attachments);
      const clientId = `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}${requestId}:${digest}`;
      const channelAnswer = !sharedTask && hasChannelQuestionRoute(origin);
      const guestChannel = channelAnswer && isGuestChannelQuestionOrigin(origin);
      const guestIm = !sharedTask && !channelAnswer && origin?.surface === 'im' && !isOwnerDirectImOrigin(origin);
      const answer = rendererAnswer.getStore();
      const rendererInput = answer?.session === session && answer.requestId === requestId;
      const ownDevice = rendererInput || readDeviceLinkModelSelectionOrigin() === 'owner';
      if (!sharedTask && (ownDevice || (channelAnswer ? isOwnerChannelQuestionAnswer(origin)
        : origin?.surface !== 'im' || isOwnerDirectImOrigin(origin)))) {
        ports.noteUserAnswer?.(session.id, clientId);
      }
      const item: HostAsyncQuestionInputItem = {
        clientId,
        content: text,
        persistedContent: displayText,
        chatMessage: { content: displayText },
        inheritTargetPlanMode: true,
        ...(attachments?.length ? { files: attachments } : {}),
        ...(channelAnswer ? { channelQuestionOrigin: origin } : {}),
        ...(guestChannel || guestIm ? { channelGuestInput: true } : {}),
        ...(sharedTask ? { sharedTask } : {}),
      };
      const currentTurnOrigin = typeof session.getCurrentTurnOrigin === 'function' ? session.getCurrentTurnOrigin() : undefined;
      const canSteer = !pausedBeforeAnswer
        && session.isTurnRunning()
        && (!channelAnswer || currentTurnOrigin === questionSourceTurn(origin))
        && (!guestIm || currentTurnOrigin === origin);
      if (canSteer) {
        const steered = await ports.steer(session.id, item, {
          expectedTurn: { session, turnGeneration: session.getTurnGeneration() },
          beforeMutation: async () => assertCurrent(),
        });
        if (steered) {
          replyClientIds.set(requestId, clientId);
          return;
        }
      }
      assertCurrent();
      await ports.enqueue(session.id, item);
      replyClientIds.set(requestId, clientId);
      if (pausedBeforeAnswer && ports.getProjection(session.id).queuePaused === true && !ports.isPausedForUncertainDelivery?.(session.id)) {
        await ports.resume(session.id);
      }
    });
  };

  const canAnswerSession = (sessionId: string): Session | null => {
    if (!ports.isCurrent() || ports.isBoundaryPending() || ports.isProfileHeld() || ports.isExecutionPaused(sessionId)) {
      return null;
    }
    return ports.getSession(sessionId) ?? null;
  };

  const respondIfAsyncQuestion = async (input: {
    sessionId: string | null;
    requestId: string;
    decision: unknown;
    trustedLocalRenderer: boolean;
    remote: boolean;
  }): Promise<{ accepted: boolean } | null> => {
    const pending = ports.getPending(input.requestId);
    if (
      !pending
      || (input.sessionId && pending.sessionId !== input.sessionId)
      || pending.request.kind !== 'ask_user_question'
      || pending.request.delivery !== 'async'
    ) {
      return null;
    }
    if (!input.decision || typeof input.decision !== 'object' || Array.isArray(input.decision)) {
      return { accepted: false };
    }
    const decisionRecord = input.decision as Record<string, unknown>;
    if (decisionRecord.kind !== undefined && decisionRecord.kind !== 'ask_user_question') {
      return { accepted: false };
    }
    if (decisionRecord.images !== undefined) {
      throwIpcError('INVALID_PARAMS', 'question decision images field is not allowed');
    }
    const validatedAttachments = decisionRecord.attachments !== undefined
      ? validateAskUserQuestionAttachments(decisionRecord.attachments)
      : undefined;
    if (validatedAttachments && validatedAttachments.length > 0) {
      if (input.remote || !input.trustedLocalRenderer || !ports.attachments) {
        throwIpcError('INVALID_PARAMS', 'question image attachments are only supported for local async questions');
      }
      const liveSession = ports.getSession(pending.sessionId);
      if (liveSession?.remoteHostId) {
        throwIpcError('INVALID_PARAMS', 'question image attachments are only supported for local tasks');
      }
    }
    if (decisionRecord.inProgress === true) {
      return { accepted: pending.request.isBlocking === false };
    }
    const preNormalized = normalizeQuestionDecision(decisionRecord, validatedAttachments);
    if (!preNormalized) return { accepted: false };
    const session = canAnswerSession(pending.sessionId);
    if (!session) return { accepted: false };

    let normalized = preNormalized;
    if (validatedAttachments && validatedAttachments.length > 0 && ports.attachments) {
      const persisted = await persistAskUserQuestionAttachments(validatedAttachments, ports.attachments);
      if (canAnswerSession(pending.sessionId) !== session || ports.getPending(input.requestId)?.request !== pending.request) {
        return { accepted: false };
      }
      normalized = normalizeQuestionDecision(decisionRecord, persisted) ?? preNormalized;
    }

    try {
      let submitted: boolean;
      try {
        submitted = await rendererAnswer.run(
          input.trustedLocalRenderer && !input.remote ? { session, requestId: input.requestId } : null,
          () => session.submitAsyncQuestionAnswer(input.requestId, normalized as unknown as InteractionDecision),
        );
      } catch (error) {
        if (isIpcError(error) && error.code === 'INVALID_PARAMS') throw error;
        return { accepted: false };
      }
      if (!submitted) return { accepted: false };
      const replyClientId = replyClientIds.get(input.requestId);
      if (ports.getPending(input.requestId)?.request === pending.request) {
        ports.settleInteraction(pending.sessionId, input.requestId, normalized, replyClientId);
      }
      return { accepted: true };
    } finally {
      replyClientIds.delete(input.requestId);
    }
  };

  const resolveCallerSession = (context: { sessionId?: string; sessionInstanceId?: string }): Session => {
    const session = context.sessionId ? ports.getSession(context.sessionId) : undefined;
    if (
      !session
      || !context.sessionId
      || session.instanceId !== context.sessionInstanceId
      || !ports.isCurrent()
      || ports.isBoundaryPending()
      || ports.isProfileHeld()
    ) {
      throw new Error('Question caller is no longer active');
    }
    return session;
  };

  const tools: Pick<XdtHelperMcpDeps, 'askUserQuestionAsync' | 'manageUserQuestions'> = {
    askUserQuestionAsync(context, questions) {
      return resolveCallerSession(context).askUserQuestionAsync(questions);
    },
    manageUserQuestions(context, input) {
      const session = resolveCallerSession(context);
      const result = session.manageAsyncUserQuestions(input);
      if (input.action === 'withdraw' && result.results) {
        for (const item of result.results) {
          if (item.status === 'not_pending') {
            ports.reconcilePending(session.id, item.request_id);
            ports.reconcileHistory(session.id, item.request_id);
          }
        }
      }
      return result;
    },
  };

  return {
    bindSession,
    respondIfAsyncQuestion,
    tools,
    clear() { replyClientIds.clear(); },
  };
}
