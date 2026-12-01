import { hasTelegramQuestionRoute } from './telegramQuestionReply.js';
import type { Session } from '@cindy/maker-core';
import { createLogger } from '../logger';
import { readForwardedRequestSource } from '../../shared/forwardedRequest';

const log = createLogger('channel-turn');
export type ChannelTurnPhase = 'starting' | 'undispatched';
/**
 * Requester of the turn that is starting. `other-task`: main stamped another task's user-visible
 * message on the send. `provider-wake`: no send at all, the agent harness woke the session itself
 * (Claude Code background task notifications; see Session `onProviderInitiatedTurn`).
 * `provider-wake-local` inherits an app-only send, or has no known dispatch. Desktop input,
 * IM input and internal delegation coordination are not marked. Scheduler turns are recognised by
 * their own turnOrigin instead.
 */
export type ChannelTurnSource = 'other-task' | 'scheduled-followup' | 'provider-wake' | 'provider-wake-local' | 'local-only';
import { ChannelReplyUnavailableError, type ChannelReplyRequest } from './channelReplyRequest';
export { ChannelReplyUnavailableError, type ChannelReplyRequest } from './channelReplyRequest';
export function channelReplyRequestFor(receipt: unknown): ChannelReplyRequest | undefined {
  if (!receipt || typeof receipt !== 'object' || !('kind' in receipt) ||
      !['agent-request', 'delegated-continuation'].includes(String(receipt.kind)) || !('request' in receipt)) return;
  const source = readForwardedRequestSource(receipt.request);
  return source?.sessionId && source.clientId ? { sessionId: source.sessionId, clientId: source.clientId } : undefined;
}
export function scheduledChannelReplyRequest(origin: unknown): ChannelReplyRequest | undefined {
  const typed = origin as { kind?: unknown; replyRequest?: Partial<ChannelReplyRequest> } | null;
  const request = typed?.kind === 'scheduler' ? typed.replyRequest : undefined;
  return typeof request?.sessionId === 'string' && request.sessionId &&
    typeof request.clientId === 'string' && request.clientId
    ? { sessionId: request.sessionId, clientId: request.clientId } : undefined;
}

/**
 * The one relay predicate shared by official hook background results and personal IM output:
 * a non-IM, non-scheduler turn returns to the task's channel only for these sources.
 */
export function isRelayedChannelTurnSource(source: ChannelTurnSource | undefined): boolean {
  return source === 'other-task' || source === 'scheduled-followup' || source === 'provider-wake';
}
type ChannelTurnListener = (
  session: Session,
  phase: ChannelTurnPhase,
  source: ChannelTurnSource | undefined,
  request?: ChannelReplyRequest,
) => void | Promise<void>;
const listeners = new Set<ChannelTurnListener>();
/** Lives only for one Session.send call: the signal fires inside it, before provider output. */
const pendingSources = new Map<string, { source: ChannelTurnSource; request?: ChannelReplyRequest }>();

/**
 * Keep the reply destination with the live Session, not its historical IM binding. A provider
 * wake reuses the last dispatched generation. No persisted route or new channel authorization
 * is created; the channel still checks its existing binding/account before delivery.
 */
export function createChannelTurnObserver(session: Session) {
  let source: ChannelTurnSource | undefined;
  let request: ChannelReplyRequest | undefined;
  let wakeRequest: ChannelReplyRequest | undefined;
  let rollbackWakeRequest: ChannelReplyRequest | undefined;
  let relayWake = false;
  let rollbackRelayWake: boolean | undefined;
  return {
    beforeProviderStart() {
      source = pendingSources.get(session.id)?.source;
      request = pendingSources.get(session.id)?.request;
      rollbackRelayWake = undefined;
      return publishChannelTurn(session, 'starting');
    },
    onDispatching() {
      const origin = session.getCurrentTurnOrigin();
      rollbackRelayWake = relayWake;
      rollbackWakeRequest = wakeRequest;
      wakeRequest = request;
      relayWake = isRelayedChannelTurnSource(source) || origin?.surface === 'im' || origin?.kind === 'scheduler'
        || hasTelegramQuestionRoute(origin);
    },
    onUndispatched() {
      if (rollbackRelayWake !== undefined) {
        relayWake = rollbackRelayWake;
        wakeRequest = rollbackWakeRequest;
      }
      rollbackRelayWake = undefined;
      return publishChannelTurn(session, 'undispatched');
    },
    onProviderInitiatedTurn() {
      void publishProviderInitiatedTurn(session, relayWake, wakeRequest)
        .catch(() => log.warn('provider wake reply destination unavailable; no fallback granted'));
    },
  };
}

/** Runs before provider output, including scheduler and cross-session direct sends. */
export function onChannelTurn(listener: ChannelTurnListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function publishChannelTurn(session: Session, phase: ChannelTurnPhase): Promise<void> {
  const entry = pendingSources.get(session.id);
  pendingSources.delete(session.id);
  await notifyListeners(session, phase, entry?.source, entry?.request);
}

/**
 * A turn the provider started without a send. Session calls this before the turn's first event fans
 * out, and every listener's synchronous part runs before this returns, so observers it attaches see
 * the whole turn. Listeners must decide synchronously; an awaited lookup would start mid-turn.
 */
export function publishProviderInitiatedTurn(session: Session, relay = false, request?: ChannelReplyRequest): Promise<void> {
  return notifyListeners(session, 'starting', relay ? 'provider-wake' : 'provider-wake-local', request);
}

async function notifyListeners(
  session: Session,
  phase: ChannelTurnPhase,
  source: ChannelTurnSource | undefined,
  request?: ChannelReplyRequest,
): Promise<void> {
  await Promise.all([...listeners].map(async (listener) => {
    try { await listener(session, phase, source, request); }
    catch (error) {
      if (error instanceof ChannelReplyUnavailableError) throw error;
      log.warn('channel output observer could not be updated');
    }
  }));
}

/** Classify a host-stamped user message origin (see AgentInputQueuedMessage['origin']). */
export function channelTurnSourceFor(
  origin: unknown,
  internalCoordination: boolean,
): ChannelTurnSource | undefined {
  const typed = origin as { kind?: unknown; senderSessionId?: unknown } | null | undefined;
  if (!internalCoordination && typed?.kind === 'scheduler') return 'scheduled-followup';
  return !internalCoordination &&
    typed?.kind === 'session' &&
    typeof typed.senderSessionId === 'string' &&
    typed.senderSessionId !== ''
    ? 'other-task'
    : undefined;
}

/** Mark the Session.send about to run; call the returned release once that send returns. */
export function noteChannelTurnSource(
  sessionId: string,
  source: ChannelTurnSource | undefined,
  request?: ChannelReplyRequest,
): () => void {
  if (!source) return () => undefined;
  const entry = { source, request };
  pendingSources.set(sessionId, entry);
  return () => {
    if (pendingSources.get(sessionId) === entry) pendingSources.delete(sessionId);
  };
}

/** Wrap the Session.send that dispatches a message from `source`. */
export async function withChannelTurnSource<T>(
  sessionId: string,
  source: ChannelTurnSource | undefined,
  send: () => Promise<T>,
  request?: ChannelReplyRequest,
): Promise<T> {
  const release = noteChannelTurnSource(sessionId, source, request);
  try {
    return await send();
  } finally {
    release();
  }
}
