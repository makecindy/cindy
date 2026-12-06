import { AsyncLocalStorage } from 'node:async_hooks';
import { hasTelegramQuestionRoute } from './telegramQuestionReply.js';
import type { Session, SessionSendOptions } from '@cindy/maker-core';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { createLogger } from '../logger';

const log = createLogger('channel-turn');
export type ChannelTurnPhase = 'starting' | 'undispatched';
/**
 * Requester of the turn that is starting. `other-task`: main stamped another task's user-visible
 * message on the send. `provider-wake`: no send at all, the agent harness woke the session itself
 * (Claude Code background task notifications; see Session `onProviderInitiatedTurn`), or the host
 * resumed the agent's own paused work along a still-current route (see `HostWakeRoute`).
 * `provider-wake-local` inherits an app-only send, or has no known dispatch. Desktop input,
 * IM input and internal delegation coordination are not marked. Scheduler turns are recognised by
 * their own turnOrigin instead.
 */
export type ChannelTurnSource = 'other-task' | 'provider-wake' | 'provider-wake-local';

/**
 * The one relay predicate shared by official hook background results and personal IM output:
 * a non-IM, non-scheduler turn returns to the task's channel only for these sources.
 */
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

/**
 * Per task rather than per runtime (a cold resume replaces the Session): whether the last
 * dispatched turn was answered in the task's channel, and a count of app-only turns. In memory
 * only, so a restart forgets every route and nothing persisted can widen delivery.
 */
interface DispatchRecord { relayed: boolean }
interface DispatchLedger { lastDispatch?: DispatchRecord; localTurns: number }
const ledgers = new Map<string, DispatchLedger>();
const MAX_LEDGERS = 512;

function dispatchLedger(sessionId: string): DispatchLedger {
  const ledger = ledgers.get(sessionId) ?? { localTurns: 0 };
  ledgers.delete(sessionId);
  ledgers.set(sessionId, ledger);
  // An evicted task's routes fail closed: a fresh ledger never matches a route captured before.
  if (ledgers.size > MAX_LEDGERS) ledgers.delete(ledgers.keys().next().value as string);
  return ledger;
}

/**
 * Keep the reply destination with the live Session, not its historical IM binding. A provider
 * wake reuses the last dispatched generation. No persisted route or new channel authorization
 * is created; the channel still checks its existing binding/account before delivery.
 */
export function createChannelTurnObserver(session: Session) {
  // Harness wake-ups belong to this runtime; host wakes may outlive it and read the task ledger.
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
      // The app-turn count only grows: an undispatched (or unconfirmed) app send still retires
      // older routes, so a rollback can never revive one.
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

/** Runs before provider output, including scheduler and cross-session direct sends. */
export function onChannelTurn(listener: ChannelTurnListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishChannelTurn(session: Session, phase: ChannelTurnPhase, source?: ChannelTurnSource): Promise<void> {
  return notifyListeners(session, phase, source);
}

/**
 * A turn the provider started without a send. Session calls this before the turn's first event fans
 * out, and every listener's synchronous part runs before this returns, so observers it attaches see
 * the whole turn. Listeners must decide synchronously; an awaited lookup would start mid-turn.
 */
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

/** Classify a host-stamped user message origin (see AgentInputQueuedMessage['origin']). */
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

/**
 * Where a host wake answers: an input handoff the agent asked for finished in Cindy, or a remote
 * executor background command exited. Captured when the paused work starts (or, for a background
 * command, when it wakes the task, like a harness wake-up). It carries the task's channel only
 * while the turn it was captured in was answered there and every turn dispatched since was too: a
 * desktop turn in between keeps the result in the app. Opaque and main-only.
 */
export interface HostWakeRoute {
  readonly sessionId: string;
  readonly ledger: object;
  readonly localTurns: number;
}

/**
 * An app message steered into the running turn (makerSteerTransaction; channel steers do not pass
 * there). Claude may run it as a turn of its own without a send, so it retires the task's routes
 * like a dispatched app turn: a handoff asked after it stays in the app.
 */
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

/** `provider-wake` while the route is still current; otherwise the input is an ordinary app turn. */
export function hostWakeTurnSource(sessionId: string, route: HostWakeRoute | undefined): ChannelTurnSource | undefined {
  const ledger = ledgers.get(sessionId);
  return route && route.sessionId === sessionId && route.ledger === ledger && ledger?.localTurns === route.localTurns
    ? 'provider-wake'
    : undefined;
}

/**
 * The host input that carries a route is identified by the call that builds it, never by its id:
 * a Renderer, device or IM payload can repeat a clientId but cannot enter this context.
 */
const hostWakeInput = new AsyncLocalStorage<{ sessionId: string; clientId: string; route: HostWakeRoute }>();

export function runHostWake<T>(
  route: HostWakeRoute | undefined,
  sessionId: string,
  clientId: string,
  dispatch: () => Promise<T>,
): Promise<T> {
  // Without a route, an inherited host wake context is left behind too.
  return route ? hostWakeInput.run({ sessionId, clientId, route }, dispatch) : hostWakeInput.exit(dispatch);
}

/** The route of the input `runHostWake` is dispatching right now, matched by exact task and id. */
export function hostWakeRouteFor(sessionId: string, clientId: string | undefined): HostWakeRoute | undefined {
  const current = hostWakeInput.getStore();
  return current && clientId && current.sessionId === sessionId && current.clientId === clientId
    ? current.route
    : undefined;
}

/** Queued inputs keep the route on a symbol: it never crosses JSON, IPC or persistence. */
export const HOST_WAKE_ROUTE = Symbol('host-wake-route');
type HostWakeItem = AgentInputQueuedMessage & {
  [HOST_WAKE_ROUTE]?: Pick<AgentInputQueuedMessage, 'clientId' | 'text' | 'persistedContent'> & { route: HostWakeRoute };
};

export function stampHostWakeInput(sessionId: string, item: HostWakeItem): void {
  const route = hostWakeRouteFor(sessionId, item.clientId);
  if (route) item[HOST_WAKE_ROUTE] = { route, clientId: item.clientId, text: item.text, persistedContent: item.persistedContent };
}

/** The route of an unchanged, unmerged host wake input; an edited or merged row is an app turn. */
export function hostWakeRouteOf(item: HostWakeItem): HostWakeRoute | undefined {
  const receipt = item[HOST_WAKE_ROUTE];
  if (!receipt || receipt.clientId !== item.clientId || receipt.text !== item.text ||
      receipt.persistedContent !== item.persistedContent || item.files?.length || item.sessionRefs?.length ||
      item.mentions?.length || item.agentReferences?.length || item.contextFiles?.length ||
      item.mergedDeliveryClientIds?.length) return undefined;
  return receipt.route;
}

/** A retry of a host wake whose turn already started keeps its route (coordinator retry boundary). */
export function inheritHostWakeRetry(previous: HostWakeItem, retry: HostWakeItem): void {
  const route = hostWakeRouteOf(previous);
  if (route) retry[HOST_WAKE_ROUTE] = { route, clientId: retry.clientId, text: retry.text, persistedContent: retry.persistedContent };
}
