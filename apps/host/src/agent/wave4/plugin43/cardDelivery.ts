import { randomUUID } from 'node:crypto';
import { GHOST_CARD_ACTION_ACK_TYPE } from '@cindy/maker-shared/ghost-card-action';
import type { CardActionPendingChange } from '../../../../../desktop/src/main/cindy-brain/cardActionPending.js';
import type { GhostCardService } from '../../../../../desktop/src/main/cindy-brain/cardService.js';
import { GhostSessionActivityTracker } from '../../../../../desktop/src/main/cindy-brain/ghostSessionActivity.js';
import type { GhostRuntimeState } from '../../../../../desktop/src/main/cindy-brain/runtime/GhostRuntime.js';
import type { GhostPipeEventPush, InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';

export interface CardReceiver {
  acknowledge(id: string, generation: object, payload: unknown): boolean;
  captureMailUpdate?(id: string, generation: object, call: string): (() => Promise<void>) | undefined;
  updated(id: string, generation: object, call: string, html: string, state?: 'working' | 'done' | null): void;
  retire(id: string, generation: object): void;
  close(): void;
}

interface Host {
  cards: GhostCardService;
  current(): boolean;
  getGhostReadOnly(id: string): InstalledGhost | null;
  signal(): AbortSignal;
  isCurrent(ghost: InstalledGhost): boolean;
  paused(): boolean;
  held(): boolean;
  admit(id: string): boolean;
  spawn(ghost: InstalledGhost): Promise<boolean>;
  accept(id: string, payload: GhostPipeEventPush): boolean;
  publish(channel: string, payload: unknown): void;
  userActionIssued?(id: string, session: string): void;
}

export type CardUserActionPeek =
  | { ok: true; sessionId: string }
  | { ok: false; errorCode: 'TOKEN_EXPIRED' | 'PERMISSION_DENIED'; message: string };

export interface CardDeliveryPorts extends Pick<Host, 'cards' | 'current' | 'getGhostReadOnly'> {
  generation(id: string): object | null;
  wake(ghost: InstalledGhost, check: () => void): Promise<void>;
  issueUserActionToken(id: string, session: string | null): string | null;
  consumeUserActionToken(token: string, id: string, session: string): boolean;
  send(id: string, generation: object, payload: GhostPipeEventPush): boolean;
  activity(key: string, session: string, id: string): () => void;
  publish(change: CardActionPendingChange): void;
}

interface Run { source: InstalledGhost; signal: AbortSignal; generation?: object }
interface Grant { id: string; session: string; generation: object; expires: number }

export function createCardDelivery(host: Host) {
  const runs = new Map<string, Run>();
  const grants = new Map<string, Grant>();
  const activities = new Map<string, { id: string; stop(): void }>();
  let closed = false;
  let receiver: CardReceiver | undefined;
  let unmount: (() => void) | undefined;
  const current = () => !closed && host.current();
  const writable = () => current() && !host.paused() && !host.held();
  const tracker = new GhostSessionActivityTracker({
    broadcast(sessionId, busy) {
      if (current()) host.publish('ghosts:session-activity', { sessionId, busy });
    },
  });

  function retire(id: string) {
    const run = runs.get(id);
    runs.delete(id);
    if (!run?.generation) {
      tracker.endRuntime(id);
      return;
    }
    for (const [token, grant] of grants) if (grant.id === id) grants.delete(token);
    try { receiver?.retire(id, run.generation); }
    finally {
      for (const activity of activities.values()) if (activity.id === id) activity.stop();
      tracker.endRuntime(id);
    }
  }

  function noteCardUpdate(info: {
    callId: string;
    ghostId: string;
    sessionId: string | null;
    state: 'working' | 'done' | null;
  }) {
    if (!current() || !live(info.ghostId)) return;
    tracker.noteCardUpdate(info.callId, info.sessionId, info.state, info.ghostId, { deferInPlaceClickEnd: true });
  }

  function starting(ghost: InstalledGhost) {
    const id = installedGhostStoragePart(ghost);
    retire(id);
    const source = { ...ghost };
    if (!closed) runs.set(id, { source, signal: host.signal() });
    return source;
  }

  function stateChanged(id: string, state: GhostRuntimeState) {
    if (state === 'running') {
      const run = runs.get(id);
      if (run) run.generation = Object.freeze({});
    } else if (state !== 'starting') retire(id);
  }

  function live(id: string) {
    const run = runs.get(id);
    return run?.generation && !run.signal.aborted && run.signal === host.signal() &&
      host.isCurrent(run.source) && current() && runs.get(id) === run ? run.generation : null;
  }

  function captureMailUpdate(ghost: InstalledGhost, payload: unknown) {
    const update = payload as { callId?: unknown; draft?: unknown; statusOnly?: unknown } | null;
    if ((!update?.draft && !update?.statusOnly) || typeof update.callId !== 'string') return;
    const id = installedGhostStoragePart(ghost);
    const run = runs.get(id);
    if (!run?.generation || run.source !== ghost || !writable() || live(id) !== run.generation) return;
    return receiver?.captureMailUpdate?.(id, run.generation, update.callId);
  }

  function receive(ghost: InstalledGhost, payload: unknown) {
    const type = (payload as { type?: unknown } | null)?.type;
    if (type !== GHOST_CARD_ACTION_ACK_TYPE && type !== 'card-update') return;
    const target = receiver;
    if (!target) return closed || type === GHOST_CARD_ACTION_ACK_TYPE ? { ok: false } : undefined;
    const id = installedGhostStoragePart(ghost);
    const run = runs.get(id);
    if (!run?.generation || run.source !== ghost || run.signal.aborted || !host.isCurrent(ghost) ||
        !writable() || run.signal !== host.signal() || runs.get(id) !== run || target !== receiver) return { ok: false };
    if (type === GHOST_CARD_ACTION_ACK_TYPE) return { ok: target.acknowledge(id, run.generation, payload) };
    let admitted = false;
    try { admitted = host.admit(id); } catch { admitted = false; }
    if (!admitted) return { ok: false };
    const { accepted } = host.cards.handleCardUpdate(id, payload);
    if (accepted && writable() && target === receiver && live(id) === run.generation) {
      const { callId, html, state } = payload as { callId: string; html: string; state?: 'working' | 'done' };
      const activityState = state === 'working' || state === 'done' ? state : null;
      if (activityState !== null || tracker.isCardWorking(callId)) {
        const callInfo = host.cards.callInfoOf(callId);
        noteCardUpdate({ callId, ghostId: id, sessionId: callInfo?.sessionId ?? null, state: activityState });
      }
      target.updated(id, run.generation, callId, html, activityState);
    }
    return { ok: accepted };
  }

  function mount<T extends CardReceiver>(create: (ports: CardDeliveryPorts) => T) {
    if (!current() || receiver) throw new Error('PLUGIN_CARD_RECEIVER_UNAVAILABLE');
    let active = true;
    const ready = () => active && writable() && !host.signal().aborted;
    const generation = (id: string) => active ? live(id) : null;
    const target = create({
      cards: host.cards, getGhostReadOnly: host.getGhostReadOnly,
      current: () => active && current(), generation,
      async wake(ghost, check) {
        const id = installedGhostStoragePart(ghost);
        check();
        if (!ready() || !host.isCurrent(ghost) || !host.admit(id)) throw new Error('PLUGIN_CARD_UNAVAILABLE');
        const signal = host.signal();
        const spawn = host.spawn(ghost);
        const run = runs.get(id);
        const started = await spawn;
        check();
        if (!started || runs.get(id) !== run || !ready() || signal !== host.signal() || !host.isCurrent(ghost) || !generation(id)) {
          throw new Error('PLUGIN_CARD_UNAVAILABLE');
        }
      },
      send(id, expected, payload) {
        if (payload.type !== 'event' || payload.name !== 'card-action' || !expected ||
            !ready() || !host.admit(id) || generation(id) !== expected) return false;
        return host.accept(id, payload);
      },
      issueUserActionToken(id, session) {
        const run = generation(id);
        const manifest = runs.get(id)?.source.manifest;
        if (!session || !run || (!manifest?.card && !manifest?.mail) || !ready()) return null;
        const now = Date.now();
        for (const [token, grant] of grants) if (grant.expires <= now) grants.delete(token);
        if (grants.size >= 256) grants.delete(grants.keys().next().value!);
        const token = randomUUID();
        grants.set(token, { id, session, generation: run, expires: now + 120_000 });
        try { host.userActionIssued?.(id, session); } catch {}
        return token;
      },
      consumeUserActionToken(token, id, session) {
        const grant = grants.get(token);
        return !!grant && grant.id === id && grant.session === session && grant.expires > Date.now() &&
          ready() && grant.generation === generation(id) && grants.delete(token);
      },
      activity(key, session, id) {
        if (!generation(id)) throw new Error('PLUGIN_CARD_UNAVAILABLE');
        const stop = () => {
          if (activities.get(key)?.stop !== stop) return;
          activities.delete(key);
          tracker.endIfNotWorking(key);
        };
        activities.get(key)?.stop();
        activities.set(key, { id, stop });
        tracker.begin(key, session, id);
        return stop;
      },
      publish(change) {
        if (active && current()) host.publish('ghosts:card-pending', change);
      },
    });
    if (receiver || !current()) {
      active = false;
      target.close();
      throw new Error('PLUGIN_CARD_RECEIVER_UNAVAILABLE');
    }
    receiver = target;
    function close() {
      if (!active) return;
      active = false;
      unmount = undefined;
      receiver = undefined;
      grants.clear();
      for (const activity of activities.values()) activity.stop();
      target.close();
    }
    unmount = close;
    return { receiver: target, close };
  }

  function close() {
    closed = true;
    for (const id of runs.keys()) retire(id);
    unmount?.();
    unmount = undefined;
    tracker.clear({ broadcast: false });
  }
  function peekUserAction(token: string, id: string): CardUserActionPeek {
    const grant = grants.get(token);
    if (!grant) return { ok: false, errorCode: 'TOKEN_EXPIRED', message: 'The user action token is missing, used or expired.' };
    if (grant.expires <= Date.now()) {
      grants.delete(token);
      return { ok: false, errorCode: 'TOKEN_EXPIRED', message: 'The user action token expired. Ask the user to click again.' };
    }
    if (grant.id !== id) return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'The user action token belongs to another plugin.' };
    if (!receiver || !writable() || host.signal().aborted || grant.generation !== live(id)) {
      return { ok: false, errorCode: 'TOKEN_EXPIRED', message: 'The plugin restarted or the Host changed. Ask the user to click again.' };
    }
    return { ok: true, sessionId: grant.session };
  }
  return {
    userActions: {
      peek: peekUserAction,
      consume(token: string, id: string, session: string) {
        const peeked = peekUserAction(token, id);
        return peeked.ok && peeked.sessionId === session && grants.delete(token);
      },
    },
    starting,
    stateChanged,
    receive,
    noteCardUpdate,
    captureMailUpdate,
    retire,
    close,
    mount,
    hasReceiver: () => Boolean(receiver),
    busy: (id: string) => tracker.hasActivityForRuntime(id),
    activeCount: () => tracker.activeCount(),
  };
}
