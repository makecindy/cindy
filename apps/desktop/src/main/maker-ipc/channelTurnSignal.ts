import { AsyncLocalStorage } from 'node:async_hooks';
import { hasTelegramQuestionRoute } from './telegramQuestionReply.js';
import type { Session, SessionSendOptions } from '@cindy/maker-core';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { createLogger } from '../logger';

const log = createLogger('channel-turn');
export type ChannelTurnPhase = 'starting' | 'undispatched';
export type ChannelTurnSource = 'other-task' | 'provider-wake' | 'provider-wake-local';

export function isRelayedChannelTurnSource(source: ChannelTurnSource | undefined): boolean {
  return source === 'other-task' || source === 'provider-wake';
}
type ChannelTurnListener = (
  session: Session,
  phase: ChannelTurnPhase,
  source: ChannelTurnSource | undefined,
) => void | Promise<void>;
const listeners = new Set<ChannelTurnListener>();
type ChannelTurnIntent = ChannelTurnSource | HostWakeRoute;
const reservedSources = new WeakMap<Pick<Session, 'id'>, ChannelTurnIntent>();

interface DispatchRecord { relayed: boolean }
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
  let relayWake = false;
  let notified = false;
  let rollback: { relayWake: boolean; ledger: DispatchLedger; previous?: DispatchRecord; dispatch: DispatchRecord } | undefined;
  return {
    onTurnReserved() {
      reservedSources.delete(session);
      notified = false;
      rollback = undefined;
    },
    beforeProviderStart() {
      const intent = reservedSources.get(session);
      if (typeof intent === 'object') return;
      notified = true;
      return publishChannelTurn(session, 'starting', intent);
    },
    onDispatching() {
      const intent = reservedSources.get(session);
      reservedSources.delete(session);
      const isHostWake = typeof intent === 'object';
      const source = isHostWake ? hostWakeTurnSource(session.id, intent) ?? 'provider-wake-local' : intent;
      const origin = session.getCurrentTurnOrigin();
      const ledger = dispatchLedger(session.id);
      const previousRelayWake = relayWake;
      relayWake = isRelayedChannelTurnSource(source) || origin?.surface === 'im' || origin?.kind === 'scheduler'
        || hasTelegramQuestionRoute(origin);
      const dispatch = { relayed: relayWake };
      rollback = { relayWake: previousRelayWake, ledger, previous: ledger.lastDispatch, dispatch };
      ledger.lastDispatch = dispatch;
      if (!relayWake) ledger.localTurns += 1;
      if (isHostWake) {
        notified = true;
        void publishChannelTurn(session, 'starting', source);
      }
    },
    onUndispatched() {
      if (rollback) {
        ({ relayWake } = rollback);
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
      void publishProviderInitiatedTurn(session, relayWake);
    },
  };
}

export function onChannelTurn(listener: ChannelTurnListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishChannelTurn(session: Session, phase: ChannelTurnPhase, source?: ChannelTurnSource): Promise<void> {
  return notifyListeners(session, phase, source);
}

export function publishProviderInitiatedTurn(session: Session, relay = false): Promise<void> {
  return notifyListeners(session, 'starting', relay ? 'provider-wake' : 'provider-wake-local');
}

async function notifyListeners(
  session: Session,
  phase: ChannelTurnPhase,
  source: ChannelTurnSource | undefined,
): Promise<void> {
  await Promise.all([...listeners].map(async (listener) => {
    try { await listener(session, phase, source); }
    catch { log.warn('channel output observer could not be updated'); }
  }));
}

export function channelTurnSourceFor(
  origin: unknown,
  internalCoordination: boolean,
): ChannelTurnSource | undefined {
  const typed = origin as { kind?: unknown; senderSessionId?: unknown } | null | undefined;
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
): SessionSendOptions['onTurnReserved'] {
  if (intent === undefined) return onReserved;
  return (generation) => {
    onReserved?.(generation);
    reservedSources.set(session, intent);
  };
}

export interface HostWakeRoute {
  readonly sessionId: string;
  readonly ledger: object;
  readonly localTurns: number;
}

export function noteAppSteer(sessionId: string): void {
  const ledger = ledgers.get(sessionId);
  if (!ledger) return;
  ledger.lastDispatch = undefined;
  ledger.localTurns += 1;
}

export function captureHostWakeRoute(sessionId: string): HostWakeRoute | undefined {
  const ledger = ledgers.get(sessionId);
  return ledger?.lastDispatch?.relayed ? Object.freeze({ sessionId, ledger, localTurns: ledger.localTurns }) : undefined;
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
