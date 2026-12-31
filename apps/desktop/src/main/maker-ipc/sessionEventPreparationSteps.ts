import type { AgentEvent, InteractionDecision, InteractionRequest, Session } from '@cindy/maker-core';
import { runtimeNoticeForEvent } from '@cindy/maker-shared/runtime-notice';
import type { AgentMeta } from '../../renderer/lib/ccAgent.types';
import { isQuietScheduledOutput } from '../scheduler-host/silent-output.js';
import { consumeClaudeOpusPlanMismatch } from '../maker-host/claude-gateway-error-observer.js';
import { isBotGroupClientId } from '../../shared/botGroupChat.js';
import { MAKER_PUSH } from './channels.js';
import { isTerminalTurnErrorEvent } from './sessionTurnActivityTracker.js';

export interface DismissedInteraction {
  kind: InteractionRequest['kind'];
  resolve: (decision: InteractionDecision) => void;
  request: InteractionRequest;
  persistId?: string;
}

export function defaultDecisionForPending(
  kind: InteractionRequest['kind'],
  reason: string,
): InteractionDecision {
  if (kind === 'ask_user_question') {
    return { kind: 'ask_user_question', answers: {}, dismissed: true };
  }
  if (kind === 'plan_review') {
    return { kind: 'plan_review', behavior: 'deny', reason, dismissed: true };
  }
  return { kind, behavior: 'deny', reason } as InteractionDecision;
}

export function localizeRuntimeRecoveryEvent(event: AgentEvent, t: (key: string) => string): AgentEvent {
  if ((event.source === 'codex' || event.source === 'claude-code') && (event.type === 'error' || event.type === 'text' && event.standaloneText)) {
    const data = event.data as Record<string, unknown> | null;
    const text = data?.code === 'CINDY_EXPECTED_HELPER_UNAVAILABLE'
      ? t('chat.errorBanner.codexHelperUnavailable')
      : data?.code === 'CINDY_EXPECTED_HELPER_UNVERIFIED'
        ? t('chat.errorBanner.codexHelperUnverified') : undefined;
    if (text !== undefined) {
      event = { ...event, data: { ...data, ...(event.type === 'error' ? { message: text } : { text }) } };
    }
  }
  if (event.runtimeRecovery && event.source === 'pi' && event.type === 'text') {
    event = {
      ...event,
      data: {
        ...(event.data as Record<string, unknown>),
        text: t('settings.piPackages.failure.runtimeRetirementFailed'),
      },
    };
  }
  return event;
}

export interface InteractionDismissedDeps {
  readonly handleAgentIslandInteractionDismissed: (sessionId: string, requestId: string) => void;
  readonly clearPendingInteraction: (requestId: string) => DismissedInteraction | null;
  readonly defaultDecisionForPending: (
    kind: InteractionRequest['kind'],
    reason: string,
  ) => InteractionDecision;
  readonly persistInteractionDecision: (
    sessionId: string,
    persistId: string | undefined,
    kind: InteractionRequest['kind'],
    request: InteractionRequest,
    decision: InteractionDecision | Record<string, unknown>,
    replyClientId?: string,
    planCancellationSource?: 'system',
  ) => void;
  readonly broadcastToAllWindows: (channel: string, payload: unknown) => void;
}

export interface StandaloneTextEventDeps {
  readonly redactEventForRenderer: (event: AgentEvent) => AgentEvent;
  readonly agentInputCoordinatorHolder: {
    getActiveInputClientId(sessionId: string, vendorGeneration?: number): string | null;
    getAcceptedInputProvenance(sessionId: string): {
      clientId: string;
      autoResume?: boolean;
      retrySourceClientId?: string;
    } | null;
  } | null;
}

export function routeStandaloneTextEvent(
  deps: StandaloneTextEventDeps,
  session: Pick<Session, 'id'>,
  event: AgentEvent,
  onStandaloneTextEvent: (
    sessionId: string,
    text: string,
    agentMeta?: Pick<AgentMeta, 'botPrivateReply' | 'runtimeNotice'> | null,
  ) => unknown,
): boolean {
  if (event.type === 'text' && event.standaloneText === true) {
    if (isQuietScheduledOutput(event) && !event.runtimeRecovery) return true;
    const redacted = deps.redactEventForRenderer(event);
    const text = (redacted.data as { text?: unknown } | null)?.text;
    const inputId = deps.agentInputCoordinatorHolder?.getActiveInputClientId(session.id, event.sessionTurnGeneration);
    const inputProvenance = deps.agentInputCoordinatorHolder?.getAcceptedInputProvenance(session.id);
    const replyInputId = inputId && inputProvenance?.clientId === inputId && inputProvenance.autoResume
      ? inputProvenance.retrySourceClientId ?? inputId : inputId;
    const privateReply = inputId
      ? isBotGroupClientId(inputId) || (!!replyInputId?.startsWith('bot-dm:') && !event.runtimeRecovery)
      : event.agentMeta?.botPrivateReply;
    if (typeof text === 'string') {
      const runtimeNotice = runtimeNoticeForEvent(event);
      const meta = {
        ...(typeof privateReply === 'boolean' ? { botPrivateReply: privateReply } : {}),
        ...(runtimeNotice ? { runtimeNotice } : {}),
      };
      onStandaloneTextEvent(session.id, text, Object.keys(meta).length > 0 ? meta : null);
    }
    return true;
  }
  return false;
}

export function claudeOpusPlanTerminalErrorData(
  deps: { readonly log: { warn(...args: unknown[]): void } },
  session: Pick<Session, 'id' | 'remoteHostId' | 'agentKind' | 'model'>,
  event: AgentEvent,
): Record<string, unknown> | null {
  if (event.type === 'error' && isTerminalTurnErrorEvent(event)) {
    const reason =
      !session.remoteHostId && session.agentKind === 'claude-code'
        ? consumeClaudeOpusPlanMismatch(session.id)
        : null;
    if (reason) {
      const eventData =
        event.data && typeof event.data === 'object' && !Array.isArray(event.data)
          ? (event.data as Record<string, unknown>)
          : {};
      deps.log.warn('Claude Opus plan error normalized for renderer', {
        sessionId: session.id,
        model: session.model,
        reason,
      });
      return { ...eventData, reason };
    }
  }
  return null;
}

export function handleInteractionDismissedEvent(
  deps: InteractionDismissedDeps,
  session: Pick<Session, 'id'>,
  event: AgentEvent,
): boolean {
  if (event.type === 'interaction_dismissed') {
    const data = event.data as { requestId?: unknown; reason?: unknown; withdrawalReason?: unknown };
    if (typeof data.requestId === 'string') {
      deps.handleAgentIslandInteractionDismissed(session.id, data.requestId);
      const entry = deps.clearPendingInteraction(data.requestId);
      if (entry) {
        const decision = deps.defaultDecisionForPending(
          entry.kind,
          typeof data.reason === 'string' ? data.reason : 'dismissed',
        );
        const persistedDecision = data.reason === 'question_withdrawn' && entry.kind === 'ask_user_question'
          && typeof data.withdrawalReason === 'string'
          ? { ...decision, withdrawalReason: data.withdrawalReason } : decision;
        entry.resolve(decision);
        deps.persistInteractionDecision(
          session.id,
          entry.persistId,
          entry.kind,
          entry.request,
          persistedDecision,
          ...(entry.kind === 'plan_review' ? [undefined, 'system'] as const : []),
        );
      }
    }
    deps.broadcastToAllWindows(MAKER_PUSH.INTERACTION_DISMISSED, {
      sessionId: session.id,
      ...(event.data as object),
    });
    return true;
  }
  return false;
}
