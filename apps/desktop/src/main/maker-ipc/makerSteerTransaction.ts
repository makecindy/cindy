import { FORWARDED_REQUEST_RECEIPT, type AgentRequestReceipt } from '../../shared/forwardedRequest.js';
import { MCP_APP_MESSAGE_GUARD, type McpAppMessageGuard } from '../mcp-apps/message.js';
import { AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, MAIN_OWNED_SEND_CONTEXT, ASYNC_QUESTION_ANSWER, SUPERSEDE_ASYNC_QUESTIONS, defusePluginEngineWireEnvelope } from '@cindy/maker-core';
import {
  AUTO_REVIEW_COMPOSER_QUOTES,
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  delegatedReceiptRejected,
  restoreAutoReviewSteerIntent,
  type AutoReviewHistory,
} from './autoReviewUserIntent.js';
import { withAutoReviewUserReferences, type AutoReviewQuotedMessage } from '@cindy/maker-shared/auto-review-intent';
import { TurnDispatchRejectedError, type MainOwnedSendContext } from '@cindy/maker-core';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isUndispatchedRemoteInput } from '../remote-agent/controller/runClient.js';
import { isSteerDeliveryUncertainError, STEER_HANDOFF_PHASE, type SteerHandoffPhaseTracker } from './steerDeliveryCore.js';
import { noteInteractionRouteSteer } from './interactionRouter.js';
import { noteAppSteer } from './channelTurnSignal.js';
import { isOwnerOwnMessage } from '../input-handoff/ownerMessage.js';
import { prependPrivateChatContext } from './privateChatContext.js';
import { prependNoteToWireUserMessage, type HandoffWireMessage } from './agentHandoff.js';
import { REPLY_QUOTE_SOURCE_CONTENT } from './chatReplyQuoteNote.js';
import { isMobileControllerInvoke } from '../device-link/invoke-context.js';
import { blockSharedGuestMemoryForTurn, isSharedGuestMemoryConfirmedForTurn } from '../maker-host/sharedGuestMemoryGuard.js';
import { markSharedGuestSteer } from '../maker-host/sharedGuestTurnRegistry.js';
import { resolveExecutionActorFromTurnContext } from '../policy/executionPolicyBridgeCore.js';
import { buildClientEnvironmentNote, isDeviceInputSource, DEVICE_INPUT_ORIGIN, type DeviceInputOrigin, shouldPrependMobileClientPromptNote } from './mobileClientPromptNote.js';
import { buildWireMessageSourceNote, readWireSourceDevice } from './messageSourceNote.js';
import { QUEUED_EXECUTION_SOURCE, type QueuedExecutionSource } from './queuedInputOrigin.js';
import { SIDE_CHAT_CONTEXT } from './sideChatContext.js';
import { buildVoiceDictationInputNote } from '@cindy/maker-shared/message-source';
import { buildUiLanguageErrorNote, turnClassicalStyleFromSendOpts, turnUiLanguageFromSendOpts } from './uiLanguageErrorNote.js';

import type { Session } from '@cindy/maker-core';
import type {
  AgentSendToSessionHint,
  AgentSessionReadHint,
} from '@cindy/maker-shared/agent-input-projection';
import {
  attachSessionReferenceReadNoteToWireMessage,
  type MakerSendTransactionDeps,
} from './makerSendTransaction.js';
import type { createWireNoteMemory } from './wireNoteMemory.js';
import type { DeferRelayCleanup } from './normalizeAttachments.js';

type IpcUserMessage = string | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> };

export interface MakerSteerTransactionDeps {
  maker: {
    getSession(id: string): Session | null | undefined;
    getSessionMeta(id: string): Promise<{ title?: string; parentSessionId?: string | null } | null | undefined>;
  };
  assertInputAllowed(id: string): Promise<void>;
  assertInputCurrent(id: string, options: unknown): void;
  prepareUserMessageForAgent(
    id: string, message: unknown, mode: 'steer', deferRelayCleanup: DeferRelayCleanup,
  ): Promise<IpcUserMessage>;
  readReplyQuoteNote: typeof import('./chatReplyQuoteNote.js').readReplyQuoteNote;
  readAutoReviewHistory: NonNullable<MakerSendTransactionDeps['readAutoReviewHistory']>;
  readSessionSource(id: string): Promise<string | null>;
  getHostSourceDevice: () => ReturnType<NonNullable<MakerSendTransactionDeps['readHostDeviceIdentity']>> | undefined;
  getResolvedMainLocale: MakerSendTransactionDeps['getResolvedMainLocale'];
  getMainClassicalStyle: MakerSendTransactionDeps['getMainClassicalStyle'];
  wireNoteMemory: Pick<ReturnType<typeof createWireNoteMemory>, 'reserve'>;
  inputHandoffSteerNote(id: string, message: unknown): string | null;
  inputHandoffNoteDelivered(id: string): void;
  mcpAppModelContext: MakerSendTransactionDeps['readMcpAppModelContext'];
  publishUiSessionIntervention(id: string): void;
  log: Pick<ReturnType<typeof import('../logger.js').createLogger>, 'info' | 'warn' | 'debug'>;
}

export function createMakerSteerTransaction(deps: MakerSteerTransactionDeps) {
  const { maker, assertInputAllowed, assertInputCurrent, prepareUserMessageForAgent,
    readReplyQuoteNote, readAutoReviewHistory, readSessionSource, getHostSourceDevice,
    getResolvedMainLocale, getMainClassicalStyle, wireNoteMemory, inputHandoffSteerNote,
    inputHandoffNoteDelivered, mcpAppModelContext,
    publishUiSessionIntervention, log } = deps;
  const steerToAgentAccepted = async (
    sessionId: unknown,
    message: unknown,
    sendOpts?: unknown,
  ): Promise<void> => {
    const handoffPhase = (sendOpts as { [STEER_HANDOFF_PHASE]?: SteerHandoffPhaseTracker } | undefined)?.[STEER_HANDOFF_PHASE];
    if (handoffPhase) handoffPhase.transactionEntered = true;
    if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
    await assertInputAllowed(sessionId);
    const so = (sendOpts ?? {}) as {
      readonly [STEER_HANDOFF_PHASE]?: SteerHandoffPhaseTracker;
      messageUuid?: string;
      userName?: string;
      toolsDisabled?: boolean;
      signal?: AbortSignal;
      beforeProviderStart?: () => Promise<void>;
      fromMobileClient?: boolean;
      [DEVICE_INPUT_ORIGIN]?: DeviceInputOrigin;
      uiLanguage?: string;
      classicalStyle?: string;
      voiceDictation?: unknown;
      onVoiceDictationNoteApplied?: unknown;
      sourceDevice?: unknown;
      sourceOrigin?: unknown;
      [FORWARDED_REQUEST_RECEIPT]?: AgentRequestReceipt;
      sourcePlugin?: unknown;
      sharedTaskAuthor?: unknown;
      feishuGuestScope?: unknown;
      peerInbox?: unknown;
      channelGuestInput?: true;
      readonly [QUEUED_EXECUTION_SOURCE]?: QueuedExecutionSource;
      expectedClearBoundaryMs?: number | null;
      expectedInputGeneration?: number;
      expectedTurnSession?: object;
      expectedTurnGeneration?: number;
      readonly [MAIN_OWNED_SEND_CONTEXT]?: MainOwnedSendContext;
      readonly [ASYNC_QUESTION_ANSWER]?: true;
      readonly [SUPERSEDE_ASYNC_QUESTIONS]?: true;
      readonly [AUTO_REVIEW_SOURCE_CONTENT]?: string;
      readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
      readonly [AUTO_REVIEW_USER_INTENT]?: string;
      readonly [AUTO_REVIEW_COMPOSER_QUOTES]?: readonly AutoReviewQuotedMessage[];
      readonly [MCP_APP_MESSAGE_GUARD]?: McpAppMessageGuard;
      readonly [REPLY_QUOTE_SOURCE_CONTENT]?: string;
    };
    const readCurrentSteerSession = () => {
      const current = maker.getSession(sessionId);
      if (!current) {
        log.warn('steer: session not running', { sessionId });
        throwIpcError('NO_ACTIVE_TURN', `Session ${sessionId} is not running`);
      }
      if (
        (so.expectedTurnSession !== undefined && current !== so.expectedTurnSession) ||
        (so.expectedTurnGeneration !== undefined &&
          current.getTurnGeneration() !== so.expectedTurnGeneration)
      ) {
        throw new Error(`[STALE_TURN] Session ${sessionId} changed turns before steer delivery`);
      }
      return current;
    };
    let sess = readCurrentSteerSession();
    log.info('steer: invoked', {
      sessionId,
      agentKind: sess.agentKind,
      sameTurnSteerSupported: sess.capabilities.sameTurnSteer.supported,
      activeBeforeNormalize: sess.isTurnRunning(),
    });
    if (!sess.capabilities.sameTurnSteer.supported) {
      throwIpcError(
        'UNSUPPORTED_CAPABILITY',
        `Agent ${sess.agentKind} does not support same-turn steer`,
      );
    }
    if (!sess.isTurnRunning()) {
      throwIpcError('NO_ACTIVE_TURN', `Session ${sessionId} has no active turn`);
    }

    const relayCleanups: Array<() => Promise<void>> = [];
    const deferRelayCleanup: DeferRelayCleanup = cleanup => { relayCleanups.push(cleanup); };
    let normalized: IpcUserMessage;
    try {
      normalized = await prepareUserMessageForAgent(sessionId, message, 'steer', deferRelayCleanup);
    } catch (err) {
      const messageText = err instanceof Error ? err.message : String(err);
      log.warn('steer: normalize message failed', {
        sessionId,
        agentKind: sess.agentKind,
        error: messageText,
      });
      throwIpcError('INTERNAL', messageText, { cause: err });
    }
    log.debug('steer: normalized message', {
      sessionId,
      agentKind: sess.agentKind,
      activeAfterNormalize: sess.isTurnRunning(),
      ...summarizeIpcUserMessage(normalized),
    });
    sess = readCurrentSteerSession();
    if (!sess.isTurnRunning()) {
      throwIpcError('NO_ACTIVE_TURN', `Session ${sessionId} has no active turn`);
    }
    const steerReplyQuoteNote = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
      ? ((await readReplyQuoteNote(sessionId, so[REPLY_QUOTE_SOURCE_CONTENT]).catch(() => null)) ?? null)
      : null;
    const meta = await maker.getSessionMeta(sessionId).catch(() => null);
    sess = readCurrentSteerSession();
    const authorizationSession = sess;
    const authorizationTurn = sess.getTurnGeneration();
    let continuationHistory: AutoReviewHistory | undefined;
    let restoredSteerIntent = await restoreAutoReviewSteerIntent(
      typeof normalized === 'string' ? normalized : normalized.content,
      so,
      async () => {
        const history = await readAutoReviewHistory(sessionId);
        continuationHistory = history;
        return history;
      },
      sessionId,
    );
    const rejectTaskReceiptContinuation = so[AUTO_REVIEW_DELEGATED_CONTINUATION] === true
      && continuationHistory !== undefined
      && delegatedReceiptRejected(continuationHistory, so[FORWARDED_REQUEST_RECEIPT], sessionId);
    sess = readCurrentSteerSession();
    if (sess !== authorizationSession || sess.getTurnGeneration() !== authorizationTurn) {
      throw new Error(`[STALE_TURN] Session ${sessionId} changed turns while restoring authorization`);
    }
    const composerQuotes = so[AUTO_REVIEW_COMPOSER_QUOTES];
    if (restoredSteerIntent !== undefined && composerQuotes?.length && !rejectTaskReceiptContinuation) {
      restoredSteerIntent = withAutoReviewUserReferences(restoredSteerIntent, {
        quotedMessages: composerQuotes,
      });
    }
    const hasSteerSource = Boolean(
      so.sourceOrigin || so[FORWARDED_REQUEST_RECEIPT] || so.sourcePlugin || so.sharedTaskAuthor,
    );
    const shouldBuildSteerSourceNote = shouldPrependMobileClientPromptNote(normalized, sess.agentKind) && hasSteerSource;
    const steerHintSession = sess as Session & {
      sendToSessionHint?: AgentSendToSessionHint;
      sendToSessionInitiatorId?: string;
      readSendToSessionHint?: () => Promise<AgentSendToSessionHint | undefined>;
    };
    let steerSendToSessionHint = steerHintSession.sendToSessionHint;
    if (shouldBuildSteerSourceNote && steerHintSession.readSendToSessionHint) {
      steerSendToSessionHint = await steerHintSession.readSendToSessionHint();
      sess = readCurrentSteerSession();
      if (sess !== authorizationSession || sess.getTurnGeneration() !== authorizationTurn) {
        throw new Error(`[STALE_TURN] Session ${sessionId} changed turns while reading message delivery capability`);
      }
    }
    const steerInitiatorId = steerHintSession.sendToSessionInitiatorId ?? steerHintSession.sendToSessionHint?.initiatorSessionId;
    if (steerSendToSessionHint && steerInitiatorId && !steerSendToSessionHint.initiatorSessionId) {
      steerSendToSessionHint = { ...steerSendToSessionHint, initiatorSessionId: steerInitiatorId };
    }
    const steerSourceNote = shouldBuildSteerSourceNote
      ? buildWireMessageSourceNote({
          origin: so.sourceOrigin,
          autoReviewUserText: so[FORWARDED_REQUEST_RECEIPT],
          sourcePlugin: so.sourcePlugin,
          sharedTaskAuthor: so.sharedTaskAuthor,
        }, {
          sendToSession: steerSendToSessionHint,
        })
      : null;
    const withSteerReplyQuoteNote = steerReplyQuoteNote
      ? await prependPrivateChatContext(normalized as HandoffWireMessage, steerReplyQuoteNote, sessionId,
        (id, input) => prepareUserMessageForAgent(id, input, 'steer', deferRelayCleanup))
      : normalized;
    const withSteerSourceNote = steerSourceNote
      ? prependNoteToWireUserMessage(withSteerReplyQuoteNote as HandoffWireMessage, steerSourceNote)
      : withSteerReplyQuoteNote;
    const steerDevice = readWireSourceDevice(so.sourceDevice);
    const steerAllowsEnvironmentNotes = shouldPrependMobileClientPromptNote(normalized, sess.agentKind);
    const deviceInput = so[DEVICE_INPUT_ORIGIN] !== 'unknown' && isDeviceInputSource({ ...so, origin: so.sourceOrigin }) && !so[FORWARDED_REQUEST_RECEIPT]
      && !so[AUTO_REVIEW_DELEGATED_CONTINUATION] && (!so[MCP_APP_MESSAGE_GUARD] || so[DEVICE_INPUT_ORIGIN] !== undefined);
    const steerNote = steerAllowsEnvironmentNotes && deviceInput
      ? buildClientEnvironmentNote({
          device: steerDevice,
          host: steerDevice ? getHostSourceDevice() : undefined,
          legacyMobile: isMobileControllerInvoke() || so.fromMobileClient === true,
        })
      : null;
    const steerLanguage = steerAllowsEnvironmentNotes ? turnUiLanguageFromSendOpts(so, getResolvedMainLocale()) : null;
    const steerLanguageNote = steerLanguage
      ? buildUiLanguageErrorNote(steerLanguage, {
          classicalStyle: turnClassicalStyleFromSendOpts(so, getMainClassicalStyle()),
        })
      : null;
    using steerNotePlan = steerAllowsEnvironmentNotes
      ? await wireNoteMemory.reserve(sessionId, {
          'client-environment': steerNote,
          'side-chat': meta?.parentSessionId && (await readSessionSource(sessionId)) === 'side-chat' ? SIDE_CHAT_CONTEXT : null,
        }, { confirmedLocal: deviceInput && so[DEVICE_INPUT_ORIGIN] === 'local' })
      : null;
    const steerPlannedNotes = steerNotePlan?.notes ?? {};
    const steerVoiceDictationNote = steerAllowsEnvironmentNotes
      ? buildVoiceDictationInputNote(so.voiceDictation)
      : null;
    const withSteerVoiceDictationNote = steerVoiceDictationNote
      ? prependNoteToWireUserMessage(withSteerSourceNote as HandoffWireMessage, steerVoiceDictationNote)
      : withSteerSourceNote;
    if (steerVoiceDictationNote && typeof so.onVoiceDictationNoteApplied === 'function') so.onVoiceDictationNoteApplied();
    const withSteerNote = steerPlannedNotes['client-environment']
      ? prependNoteToWireUserMessage(withSteerVoiceDictationNote as HandoffWireMessage, steerPlannedNotes['client-environment'])
      : withSteerVoiceDictationNote;
    let steerPayload = steerLanguageNote
      ? prependNoteToWireUserMessage(withSteerNote as HandoffWireMessage, steerLanguageNote)
      : withSteerNote;
    const pendingHandoffNote = isOwnerOwnMessage({
      sharedTaskAuthor: so.sharedTaskAuthor,
      sourcePlugin: so.sourcePlugin,
      appMessageGuard: so[MCP_APP_MESSAGE_GUARD],
    })
      ? inputHandoffSteerNote(sessionId, message)
      : null;
    const steerHandoffNote = pendingHandoffNote && shouldPrependMobileClientPromptNote(normalized, sess.agentKind) ? pendingHandoffNote : null;
    if (pendingHandoffNote && !steerHandoffNote) inputHandoffNoteDelivered(sessionId);
    if (steerHandoffNote) {
      steerPayload = prependNoteToWireUserMessage(steerPayload as HandoffWireMessage, steerHandoffNote);
    }
    if (steerPlannedNotes['side-chat']) {
      steerPayload = prependNoteToWireUserMessage(steerPayload as HandoffWireMessage, steerPlannedNotes['side-chat']);
    }
    const appContext = shouldPrependMobileClientPromptNote(normalized, sess.agentKind)
      ? await mcpAppModelContext(sessionId)
      : undefined;
    if (appContext?.text) {
      steerPayload = prependNoteToWireUserMessage(steerPayload as HandoffWireMessage, appContext.text);
    }
    steerPayload = attachSessionReferenceReadNoteToWireMessage(
      steerPayload as HandoffWireMessage,
      {
        sessionReadHint: (sess as Session & { sessionReadHint?: AgentSessionReadHint }).sessionReadHint,
        disabled: so.toolsDisabled === true,
      },
    );
    if (sess.agentKind === 'acp') {
      steerPayload = defusePluginEngineWireEnvelope(
        steerPayload as HandoffWireMessage,
        normalized as HandoffWireMessage,
        sess.getPluginEngineCommandNames?.(),
      );
    }
    let releaseGuestSteer: (() => void) | undefined;
    let releaseGuestMemory: (() => void) | undefined;
    let awaitingSteerAck = false;
    try {
      assertInputCurrent(sessionId, sendOpts);
      if (so[MCP_APP_MESSAGE_GUARD]) await so[MCP_APP_MESSAGE_GUARD]!();
      await so.beforeProviderStart?.();
      sess = readCurrentSteerSession();
      if (sess !== authorizationSession || sess.getTurnGeneration() !== authorizationTurn) {
        throw new Error(`[STALE_TURN] Session ${sessionId} changed before steer delivery`);
      }
      if (so.sharedTaskAuthor) {
        releaseGuestSteer = markSharedGuestSteer(sess);
        if (!isSharedGuestMemoryConfirmedForTurn(sess)) {
          releaseGuestMemory = blockSharedGuestMemoryForTurn(sess);
        }
      }
      publishUiSessionIntervention(sessionId);
      noteInteractionRouteSteer(sess);
      noteAppSteer(sessionId);
      const guarded = so[MCP_APP_MESSAGE_GUARD] || so.beforeProviderStart || appContext?.text;
      const steerOriginKind = typeof (so.sourceOrigin as { kind?: unknown } | undefined)?.kind === 'string'
        ? (so.sourceOrigin as { kind: string }).kind
        : undefined;
      const executionSource = so[QUEUED_EXECUTION_SOURCE];
      const executionActor = resolveExecutionActorFromTurnContext({
        sessionId,
        sharedTaskGuest: Boolean(so.sharedTaskAuthor),
        peerInboxGuest: Boolean(so.peerInbox),
        feishuGuest: Boolean(so.feishuGuestScope),
        channelGuest: so.channelGuestInput === true,
        originKind: executionSource?.originKind ?? steerOriginKind,
        autoResume: executionSource?.autoResume === true,
        sourcePlugin: Boolean(so.sourcePlugin) || executionSource?.sourcePlugin === true,
        forwardedRequest: Boolean(so[FORWARDED_REQUEST_RECEIPT]) || executionSource?.forwardedRequest === true,
        fromMobileClient: so.fromMobileClient === true,
      });
      if (handoffPhase) handoffPhase.engineHandoffEntered = true;
      await sess.steer(steerPayload as never, {
        executionActor,
        onProviderDispatch: () => { awaitingSteerAck = true; },
        ...(guarded ? {
          beforeProviderStart: async () => {
            await so[MCP_APP_MESSAGE_GUARD]?.();
            await appContext?.assertCurrent();
            await so.beforeProviderStart?.();
          },
        } : {}),
        logTitle: meta?.title,
        messageUuid: so.messageUuid,
        userName: so.userName,
        signal: so.signal,
        [MAIN_OWNED_SEND_CONTEXT]: so[MAIN_OWNED_SEND_CONTEXT],
        [ASYNC_QUESTION_ANSWER]: so[ASYNC_QUESTION_ANSWER],
        [SUPERSEDE_ASYNC_QUESTIONS]: so[SUPERSEDE_ASYNC_QUESTIONS],
        [AUTO_REVIEW_SOURCE_CONTENT]: so[AUTO_REVIEW_SOURCE_CONTENT],
        ...(so[AUTO_REVIEW_DELEGATED_CONTINUATION] && !rejectTaskReceiptContinuation && restoredSteerIntent !== ''
          ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: so[AUTO_REVIEW_DELEGATED_CONTINUATION] }
          : {}),
        [AUTO_REVIEW_USER_INTENT]: restoredSteerIntent,
      });
      awaitingSteerAck = false;
      releaseGuestSteer = undefined;
      releaseGuestMemory = undefined;
      steerNotePlan?.commit();
      appContext?.consume();
      if (steerHandoffNote) inputHandoffNoteDelivered(sessionId);
      log.info('steer: delivered', { sessionId, agentKind: sess.agentKind });
    } catch (err) {
      const uncertain = isSteerDeliveryUncertainError(err);
      if (awaitingSteerAck && !(err instanceof TurnDispatchRejectedError) && !isUndispatchedRemoteInput(err)) {
        steerNotePlan?.markDeviceUncertain();
      }
      if (!uncertain) {
        releaseGuestSteer?.();
        releaseGuestMemory?.();
      }
      const messageText = err instanceof Error ? err.message : String(err);
      const isClosedDeliveryFailure =
        /session (?:is )?closed|closed session|input queue is closed/i.test(messageText);
      if (!isClosedDeliveryFailure && /no active .*turn|has no active turn/i.test(messageText)) {
        log.warn('steer: no active turn during delivery', {
          sessionId,
          agentKind: sess.agentKind,
          error: messageText,
        });
        throwIpcError('NO_ACTIVE_TURN', `Session ${sessionId} has no active turn`, { cause: err });
      }
      log.warn('steer: delivery failed', {
        sessionId,
        agentKind: sess.agentKind,
        error: messageText,
      });
      if (err instanceof TurnDispatchRejectedError && err.diagnostic === 'acp-image-prompt-too-large') {
        throw err;
      }
      throwIpcError('INTERNAL', messageText, { cause: err });
    }
    void Promise.all(relayCleanups.map(cleanup => cleanup())).catch(() => {
      log.warn('steer: relay cleanup failed', { sessionId });
    });
  };
  return steerToAgentAccepted;
}

export function summarizeIpcUserMessage(message: IpcUserMessage): Record<string, unknown> {
  if (typeof message === 'string') {
    return { contentType: 'string', textLen: message.length };
  }
  const content = message.content;
  if (typeof content === 'string') {
    return { contentType: 'string', textLen: content.length };
  }
  let textLen = 0;
  let imageCount = 0;
  let fileCount = 0;
  let mentionCount = 0;
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') textLen += block.text.length;
    else if (block.type === 'image') imageCount += 1;
    else if (block.type === 'file') fileCount += 1;
    else if (block.type === 'mention') mentionCount += 1;
  }
  return {
    contentType: 'blocks',
    blockCount: content.length,
    textLen,
    imageCount,
    fileCount,
    mentionCount,
  };
}
