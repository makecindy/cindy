import { AsyncLocalStorage } from 'node:async_hooks';
import {
  isTerminalAgentErrorEvent,
  type AgentEvent,
  type Session,
  type SessionSendOptions,
  type SessionSendResult,
  type SessionStatus,
} from '@cindy/maker-core';
import { isProductTurnDoneEvent } from '@cindy/maker-shared/turn-continuation';

export interface SharedGuestTurnSession {
  id: string;
  instanceId: string;
  getStatus?(): SessionStatus;
  getTurnGeneration?: Session['getTurnGeneration'];
  getObservedCurrentTurnTerminal?: Session['getObservedCurrentTurnTerminal'];
  onEvent?: (listener: (event: AgentEvent) => void) => () => void;
  onStatusChange?: (listener: (status: SessionStatus) => void) => () => void;
}

export type SharedGuestTurnSend = (options: Partial<SessionSendOptions>) => Promise<SessionSendResult>;

interface GuestTurn {
  token: symbol;
  session: SharedGuestTurnSession;
  generation: number;
  holders: Set<symbol>;
  release(): void;
}

function currentGeneration(session: SharedGuestTurnSession): number {
  return typeof session.getTurnGeneration === 'function' ? session.getTurnGeneration() : 0;
}

function isTurnStale(entry: GuestTurn): boolean {
  const status = entry.session.getStatus?.();
  if (status === 'closed' || status === 'error') return true;
  if (currentGeneration(entry.session) !== entry.generation) return true;
  const terminal = entry.session.getObservedCurrentTurnTerminal?.();
  return !!terminal && terminal.generation === entry.generation && terminal.kind !== 'none';
}

function composeSend(outer: Partial<SessionSendOptions>, inner: Partial<SessionSendOptions>): Partial<SessionSendOptions> {
  if (!outer.afterTurnReserved || !inner.afterTurnReserved) return { ...outer, ...inner, afterTurnReserved: outer.afterTurnReserved ?? inner.afterTurnReserved };
  const first = outer.afterTurnReserved;
  const second = inner.afterTurnReserved;
  return { ...outer, ...inner, afterTurnReserved: async () => { await first(); await second(); } };
}

export function createSharedGuestTurnRegistry() {
  const turns = new Map<string, GuestTurn>();
  const endedTurns = new WeakMap<SharedGuestTurnSession, number>();

  function settle(entry: GuestTurn) {
    if (currentGeneration(entry.session) === entry.generation) endedTurns.set(entry.session, entry.generation);
    entry.release();
  }

  function getActiveSession(sessionId: string | undefined): SharedGuestTurnSession | undefined {
    if (!sessionId) return undefined;
    const entry = turns.get(sessionId);
    if (!entry) return undefined;
    if (isTurnStale(entry)) {
      settle(entry);
      return undefined;
    }
    return entry.session;
  }

  function isActive(sessionId: string | undefined): boolean {
    return getActiveSession(sessionId) !== undefined;
  }

  function isActiveForSession(session: SharedGuestTurnSession): boolean {
    return getActiveSession(session.id) === session;
  }

  function activeToken(sessionId: string): symbol | undefined {
    return isActive(sessionId) ? turns.get(sessionId)?.token : undefined;
  }

  function hold(entry: GuestTurn): () => void {
    const token = Symbol();
    entry.holders.add(token);
    return () => {
      if (entry.holders.delete(token) && entry.holders.size === 0) entry.release();
    };
  }

  function mark(session: SharedGuestTurnSession): () => void {
    const generation = currentGeneration(session);
    const existing = turns.get(session.id);
    if (existing && existing.session === session && existing.generation === generation && !isTurnStale(existing)) return hold(existing);
    existing?.release();
    let unsubscribe = () => {};
    let unsubscribeStatus = () => {};
    const entry: GuestTurn = {
      token: Symbol(),
      session,
      generation,
      holders: new Set(),
      release: () => {
        entry.holders.clear();
        unsubscribe();
        unsubscribe = () => {};
        unsubscribeStatus();
        unsubscribeStatus = () => {};
        if (turns.get(session.id) === entry) turns.delete(session.id);
      },
    };
    turns.set(session.id, entry);
    if (typeof session.onEvent === 'function') {
      unsubscribe = session.onEvent((event) => {
        const terminal = session.getObservedCurrentTurnTerminal?.();
        if (
          currentGeneration(session) === generation
          && event.sessionInstanceId === session.instanceId
          && event.sessionTurnGeneration === generation
          && (!terminal || (terminal.generation === generation && terminal.kind !== 'none'))
          && event.turnScope !== 'background'
          && !event.agentMeta?.parentUuid
          && (isProductTurnDoneEvent(event) || isTerminalAgentErrorEvent(event))
        ) {
          settle(entry);
        }
      });
    }
    if (typeof session.onStatusChange === 'function') {
      unsubscribeStatus = session.onStatusChange((status) => {
        if (status === 'closed' || status === 'error') entry.release();
      });
    }
    return hold(entry);
  }

  async function track(session: SharedGuestTurnSession, send: SharedGuestTurnSend): Promise<SessionSendResult> {
    let release = () => {};
    try {
      const result = await send({
        afterTurnReserved: async () => {
          release = mark(session);
        },
      });
      if (!result.accepted) release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }

  function continuation(session: SharedGuestTurnSession, endedGeneration: number): (() => void) | undefined {
    const active = turns.get(session.id);
    const wasGuest = (active?.session === session && active.generation === endedGeneration)
      || endedTurns.get(session) === endedGeneration;
    if (!wasGuest) return undefined;
    return () => {
      mark(session);
    };
  }

  function wrap(session: SharedGuestTurnSession, send: SharedGuestTurnSend): SharedGuestTurnSend {
    return (outer) => track(session, (inner) => send(composeSend(outer, inner)));
  }

  return { getActiveSession, isActive, isActiveForSession, activeToken, mark, track, wrap, continuation };
}

const guestTurns = createSharedGuestTurnRegistry();
const guestInputs = new AsyncLocalStorage<{ sessionId: string; active: boolean }>();

export async function withSharedGuestInput<T>(sessionId: string, send: () => Promise<T>): Promise<T> {
  const input = { sessionId, active: true };
  try {
    return await guestInputs.run(input, send);
  } finally {
    input.active = false;
  }
}

export function isSharedGuestInput(sessionId: string): boolean {
  const input = guestInputs.getStore();
  return (input?.sessionId === sessionId && input.active) || isSharedGuestTurnActive(sessionId);
}

export const activeSharedGuestTurnToken = guestTurns.activeToken;

export function isSharedGuestTurnActive(sessionId: string | undefined): boolean {
  return guestTurns.isActive(sessionId);
}

export function withSharedGuestTurn(session: SharedGuestTurnSession, send: SharedGuestTurnSend): SharedGuestTurnSend {
  return guestTurns.wrap(session, send);
}

export function continueSharedGuestTurn(session: SharedGuestTurnSession, endedGeneration: number) {
  return guestTurns.continuation(session, endedGeneration);
}

export function markSharedGuestSteer(session: SharedGuestTurnSession): () => void {
  return guestTurns.mark(session);
}
