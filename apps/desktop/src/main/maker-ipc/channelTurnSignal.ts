import { AsyncLocalStorage } from 'node:async_hooks';
import { hasTelegramQuestionRoute } from './telegramQuestionReply.js';
import type { Session, SessionSendOptions } from '@cindy/maker-core';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { createLogger } from '../logger';
import { readForwardedRequestSource } from '../../shared/forwardedRequest';

const log = createLogger('channel-turn');
export type ChannelTurnPhase = 'starting' | 'undispatched';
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
const explicitFeishuRuns = new Set<string>();

export function suppressScheduledChannelReply(runId: string): () => void {
  explicitFeishuRuns.add(runId);
  return () => { explicitFeishuRuns.delete(runId); };
}
type ChannelTurnIntent = ChannelTurnSource | HostWakeRoute;
const reservedSources = new WeakMap<Pick<Session, 'id'>, { intent: ChannelTurnIntent; request?: ChannelReplyRequest }>();
const replyContext = new AsyncLocalStorage<{ sessionId: string; source: ChannelTurnSource; request?: ChannelReplyRequest }>();

interface DispatchRecord { relayed: boolean; request?: ChannelReplyRequest }
interface DispatchLedger { lastDispatch?: DispatchRecord; localTurns: number }
const ledgers = new Map<string, DispatchLedger>();
const MAX_LEDGERS = 512;

function dispatchLedger(sessionId: string): DispatchLedger {
  const ledger = ledgers.get(sessionId) ?? { localTurns: 0 };
  ledgers.delete(sessionId);
  ledgers.set(sessionId, ledger);
  if (ledgers.size > MAX_LEDGERS) ledgers.delete(ledgers.keys().next().value as string);
  return ledger;
}

export function createChannelTurnObserver(session: Session) {
  let request: ChannelReplyRequest | undefined;
  let wakeRequest: ChannelReplyRequest | undefined;
  let rollbackWakeRequest: ChannelReplyRequest | undefined;
  let relayWake = false;
  let notified = false;
  let rollback: { relayWake: boolean; ledger: DispatchLedger; previous?: DispatchRecord; dispatch: DispatchRecord } | undefined;
  return {
    onTurnReserved() {
      reservedSources.delete(session);
      const context = replyContext.getStore();
      if (context?.sessionId === session.id) reservedSources.set(session, { intent: context.source, request: context.request });
      notified = false;
      rollback = undefined;
    },
    beforeProviderStart() {
      const entry = reservedSources.get(session);
      const intent = entry?.intent;
      request = entry?.request;
      if (typeof intent === 'object') return;
      notified = true;
      return publishChannelTurn(session, 'starting', intent, request);
    },
    onDispatching() {
      const entry = reservedSources.get(session);
      const intent = entry?.intent;
      request = entry?.request;
      reservedSources.delete(session);
      const isHostWake = typeof intent === 'object';
      const source = isHostWake ? hostWakeTurnSource(session.id, intent) ?? 'provider-wake-local' : intent;
      if (isHostWake) request = source === 'provider-wake' ? intent.request : undefined;
      const origin = session.getCurrentTurnOrigin();
      const ledger = dispatchLedger(session.id);
      const previousRelayWake = relayWake;
      rollbackWakeRequest = wakeRequest;
      wakeRequest = request;
      relayWake = source !== 'local-only' && (isRelayedChannelTurnSource(source) || origin?.surface === 'im' || origin?.kind === 'scheduler'
        || hasTelegramQuestionRoute(origin));
      const dispatch = { relayed: relayWake, request: wakeRequest };
      rollback = { relayWake: previousRelayWake, ledger, previous: ledger.lastDispatch, dispatch };
      ledger.lastDispatch = dispatch;
      if (!relayWake) ledger.localTurns += 1;
      if (isHostWake) {
        notified = true;
        void publishChannelTurn(session, 'starting', source, request)
          .catch(() => log.warn('host wake reply destination unavailable; no fallback granted'));
      }
    },
    onUndispatched() {
      if (rollback) {
        ({ relayWake } = rollback);
        wakeRequest = rollbackWakeRequest;
        rollback.dispatch.relayed = false;
        if (rollback.ledger.lastDispatch === rollback.dispatch) rollback.ledger.lastDispatch = rollback.previous;
      }
      rollback = undefined;
      reservedSources.delete(session);
      if (notified) {
        notified = false;
        return publishChannelTurn(session, 'undispatched');
      }
    },
    onProviderInitiatedTurn() {
      void publishProviderInitiatedTurn(session, relayWake, wakeRequest)
        .catch(() => log.warn('provider wake reply destination unavailable; no fallback granted'));
    },
  };
}

export function onChannelTurn(listener: ChannelTurnListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishChannelTurn(session: Session, phase: ChannelTurnPhase, source?: ChannelTurnSource, request?: ChannelReplyRequest): Promise<void> {
  const context = replyContext.getStore();
  const current = context?.sessionId === session.id ? context : undefined;
  return notifyListeners(session, phase, source ?? current?.source, request ?? current?.request);
}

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

export function channelTurnSourceFor(
  origin: unknown,
  internalCoordination: boolean,
): ChannelTurnSource | undefined {
  const typed = origin as { kind?: unknown; senderSessionId?: unknown; runId?: unknown } | null | undefined;
  if (!internalCoordination && typed?.kind === 'scheduler') {
    return typeof typed.runId === 'string' && explicitFeishuRuns.has(typed.runId) ? 'local-only' : 'scheduled-followup';
  }
  return !internalCoordination &&
    typed?.kind === 'session' &&
    typeof typed.senderSessionId === 'string' &&
    typed.senderSessionId !== ''
    ? 'other-task'
    : undefined;
}

export function channelTurnReservation(
  session: Pick<Session, 'id'>,
  intent: ChannelTurnIntent | undefined,
  onReserved?: SessionSendOptions['onTurnReserved'],
  request?: ChannelReplyRequest,
): SessionSendOptions['onTurnReserved'] {
  if (intent === undefined) return onReserved;
  return (generation) => {
    onReserved?.(generation);
    reservedSources.set(session, { intent, request });
  };
}

export interface HostWakeRoute {
  readonly sessionId: string;
  readonly ledger: object;
  readonly localTurns: number;
  readonly request?: ChannelReplyRequest;
}

export function noteAppSteer(sessionId: string): void {
  const ledger = ledgers.get(sessionId);
  if (!ledger) return;
  ledger.lastDispatch = undefined;
  ledger.localTurns += 1;
}

export function captureHostWakeRoute(sessionId: string): HostWakeRoute | undefined {
  const ledger = ledgers.get(sessionId);
  return ledger?.lastDispatch?.relayed ? Object.freeze({ sessionId, ledger, localTurns: ledger.localTurns, request: ledger.lastDispatch.request }) : undefined;
}

export function hostWakeTurnSource(sessionId: string, route: HostWakeRoute | undefined): ChannelTurnSource | undefined {
  const ledger = ledgers.get(sessionId);
  return route && route.sessionId === sessionId && route.ledger === ledger && ledger?.localTurns === route.localTurns
    ? 'provider-wake'
    : undefined;
}

const hostWakeInput = new AsyncLocalStorage<{ sessionId: string; clientId: string; route: HostWakeRoute }>();

export function runHostWake<T>(
  route: HostWakeRoute | undefined,
  sessionId: string,
  clientId: string,
  dispatch: () => Promise<T>,
): Promise<T> {
  return route ? hostWakeInput.run({ sessionId, clientId, route }, dispatch) : hostWakeInput.exit(dispatch);
}

export function hostWakeRouteFor(sessionId: string, clientId: string | undefined): HostWakeRoute | undefined {
  const current = hostWakeInput.getStore();
  return current && clientId && current.sessionId === sessionId && current.clientId === clientId
    ? current.route
    : undefined;
}

export const HOST_WAKE_ROUTE = Symbol('host-wake-route');
type HostWakeItem = AgentInputQueuedMessage & {
  [HOST_WAKE_ROUTE]?: Pick<AgentInputQueuedMessage, 'clientId' | 'text' | 'persistedContent'> & { route: HostWakeRoute };
};

export function stampHostWakeInput(sessionId: string, item: HostWakeItem): void {
  const route = hostWakeRouteFor(sessionId, item.clientId);
  if (route) item[HOST_WAKE_ROUTE] = { route, clientId: item.clientId, text: item.text, persistedContent: item.persistedContent };
}

export function hostWakeRouteOf(item: HostWakeItem): HostWakeRoute | undefined {
  const receipt = item[HOST_WAKE_ROUTE];
  if (!receipt || receipt.clientId !== item.clientId || receipt.text !== item.text ||
      receipt.persistedContent !== item.persistedContent || item.files?.length || item.sessionRefs?.length ||
      item.mentions?.length || item.agentReferences?.length || item.contextFiles?.length ||
      item.mergedDeliveryClientIds?.length) return undefined;
  return receipt.route;
}

export function inheritHostWakeRetry(previous: HostWakeItem, retry: HostWakeItem): void {
  const route = hostWakeRouteOf(previous);
  if (route) retry[HOST_WAKE_ROUTE] = { route, clientId: retry.clientId, text: retry.text, persistedContent: retry.persistedContent };
}

export function withChannelTurnSource<T>(sessionId: string, source: ChannelTurnSource | undefined, send: () => Promise<T>, request?: ChannelReplyRequest): Promise<T> {
  return source ? replyContext.run({ sessionId, source, request }, send) : replyContext.exit(send);
}
