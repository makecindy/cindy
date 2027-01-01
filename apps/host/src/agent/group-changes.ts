import type WebSocket from 'ws';
import { createChatReconnectBackoff, type ChatConnectionEnd } from '@cindy/maker-shared/chat-reconnect';

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 60_000;
const PING_MS = 30_000;
const CHANGE_COALESCE_MS = 150;
const VIEW_IDLE_MS = 2 * 60_000;
const SCOPE_SPACING_MS = 250;
export const MAX_ROOM_SCOPES = 4;
const MAX_CONNECTION_ROOM_SCOPES = 15;
const MAX_TARGETED_CHANGES = 32;

interface RoomInterest { until: number; cursor: string; reset: boolean; execution?: symbol }
export interface ChatChange { type: string; operationId?: unknown; entityId?: unknown; data?: unknown }

export interface HostGroupHistoryFeed {
  receive(actor: string, roomId: string, batch: { cursor: string; changes: ChatChange[] }, after: string): void;
  lost(actor: string, roomId: string, departed: boolean): void;
  reads(actor: string, roomId: string, value: unknown): void;
  reconnected(actor: string): void;
  receipt?(actor: string, frame: unknown, watched: (roomId: string) => boolean): string | null;
}

const DEPARTED_STATES = new Set(['left', 'removed', 'banned']);

export interface HostGroupExecutionFeed {
  changes(roomId: string | null, batch: readonly ChatChange[]): void;
  reconcile(roomId: string | null): void;
}

export function createHostGroupChanges(ports: {
  endpoint(): string | null | undefined;
  token(): string | null;
  openSocket(url: URL): Promise<WebSocket>;
  current(): boolean;
  hasViewer?(groupId?: string): boolean;
  hasDesktopViewer?(): boolean;
  changed(groupId: string): void;
  identityDenied?(): void;
  history?: HostGroupHistoryFeed;
}) {
  let disposed = false;
  let actorId: string | null = null;
  let socket: WebSocket | null = null;
  let lifetime: AbortController | undefined;
  let connecting = false;
  let cursor = '0';
  const backoff = createChatReconnectBackoff({ baseMs: RECONNECT_MIN_MS, maxMs: RECONNECT_MAX_MS });
  let retryNotBefore = 0;
  let identityBlocked = false;
  let generation = 0;
  let ready = false;
  let reconnecting = false;
  let listUntil = 0;
  let executor: { listener: HostGroupExecutionFeed } | undefined;
  let listRooms = new Set<string>();
  let desktopView: { until: number; cursors: Map<string, string | null> } | undefined;
  const rooms = new Map<string, RoomInterest>();
  const subscribedRooms = new Set<string>();
  let nextScopeAt = 0;
  const pendingRooms = new Set<string>();
  let allChanged = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let change: ReturnType<typeof setTimeout> | undefined;
  let reconcile: ReturnType<typeof setTimeout> | undefined;
  let expire: ReturnType<typeof setTimeout> | undefined;
  const current = () => !disposed && ports.current();
  const live = (until: number, groupId?: string) =>
    until > Date.now() || (until > 0 && ports.hasViewer?.(groupId) === true);
  const desktopViewing = () => !!desktopView && (desktopView.until > Date.now() || ports.hasDesktopViewer?.() === true);
  const viewing = () => desktopViewing() || live(listUntil) || [...rooms].some(([id, room]) => live(room.until, id));
  const grants = new Set<{
    room?: string; cursor?: string; ready(): void; invalidate(change?: ChatChange): void;
  }>();
  const interested = () => grants.size > 0 || !!executor || viewing();
  function invalidate(room: string | null, batch?: readonly ChatChange[]) {
    for (const grant of grants) {
      if (room && room !== grant.room) continue;
      if (!batch) { grant.cursor = undefined; grant.invalidate(); grant.ready(); }
      else for (const change of batch) {
        if (change.type === 'actor.changed' || (grant.room && (room || !change.entityId || change.entityId === grant.room)
          && /^(?:membership|member|conversation|bot[.-]access|access)\./.test(change.type) && change.type !== 'conversation.list.changed'))
          grant.invalidate(change);
      }
    }
  }
  const roomLive = (id: string, room: RoomInterest) => !!room.execution || live(room.until, id);

  function after(run: () => void, ms: number) {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return timer;
  }
  function queueChange(groupId = '') {
    if (!current() || !viewing()) return;
    if (!groupId) { allChanged = true; pendingRooms.clear(); }
    else if (!allChanged) {
      pendingRooms.add(groupId);
      if (pendingRooms.size > MAX_TARGETED_CHANGES) { allChanged = true; pendingRooms.clear(); }
    }
    change ??= after(() => {
      change = undefined;
      if (current() && viewing()) {
        if (allChanged) ports.changed('');
        else for (const id of pendingRooms) ports.changed(id);
      }
      allChanged = false; pendingRooms.clear();
    }, CHANGE_COALESCE_MS);
  }
  function scheduleRetry(end?: ChatConnectionEnd) {
    if (!current() || !actorId || !interested() || identityBlocked || retry) return;
    const delay = Math.max(retryNotBefore - Date.now(), backoff.nextDelay(end));
    retry = after(() => { retry = undefined; void connect(); }, Math.min(delay, VIEW_IDLE_MS));
  }
  function send(ws: WebSocket, value: object) {
    if (socket === ws && ws.readyState === ws.OPEN && current()) ws.send(JSON.stringify(value));
  }

  function desiredRoomScopes(): Map<string, string> {
    const wanted = new Map([...rooms].filter(([id, room]) => roomLive(id, room)).map(([id, room]) => [id, room.cursor]));
    for (const { room, cursor } of grants) if (room && cursor && !wanted.has(room)) wanted.set(room, cursor);
    if (desktopView && desktopViewing()) {
      for (const [id, cursor] of desktopView.cursors) {
        if (wanted.size >= MAX_CONNECTION_ROOM_SCOPES) break;
        if (cursor !== null && !wanted.has(id)) wanted.set(id, cursor);
      }
    }
    return wanted;
  }

  function scheduleScopes() {
    if (reconcile || !ready || !socket || !interested()) return;
    const wanted = desiredRoomScopes();
    const drop = [...subscribedRooms].find(id => !wanted.has(id));
    const add = [...wanted.keys()].find(id => !subscribedRooms.has(id));
    if (!drop && !add) return;
    reconcile = after(() => {
      reconcile = undefined;
      if (!socket || !ready || !current() || !interested()) return;
      const wanted = desiredRoomScopes();
      const drop = [...subscribedRooms].find(id => !wanted.has(id));
      const add = [...wanted].find(([id]) => !subscribedRooms.has(id));
      if (drop) {
        subscribedRooms.delete(drop);
        send(socket, { type: 'unsubscribe', scope: `conversation:${drop}` });
      } else if (add) {
        const [id, cursor] = add;
        subscribedRooms.add(id);
        send(socket, { type: 'subscribe', scope: `conversation:${id}`, after: cursor });
        for (const grant of grants) if (grant.room === id) grant.ready();
      } else return;
      nextScopeAt = Date.now() + SCOPE_SPACING_MS;
      scheduleScopes();
    }, Math.max(0, nextScopeAt - Date.now()));
  }
  function retireLifetime() {
    const old = lifetime;
    lifetime = undefined;
    old?.abort();
    invalidate(null);
  }
  function resetConnection() {
    generation++;
    clearTimeout(retry); retry = undefined;
    clearTimeout(change); change = undefined;
    clearTimeout(reconcile); reconcile = undefined;
    subscribedRooms.clear();
    pendingRooms.clear(); allChanged = false;
    const old = socket; socket = null; ready = false;
    retireLifetime();
    old?.terminate();
    backoff.reset();
    reconnecting = false;
  }
  function expireInterests() {
    clearTimeout(expire); expire = undefined;
    const now = Date.now();
    if (listUntil && listUntil <= now) {
      if (ports.hasViewer?.()) listUntil = now + VIEW_IDLE_MS;
      else { listUntil = 0; listRooms.clear(); }
    }
    if (desktopView && desktopView.until <= now) {
      if (ports.hasDesktopViewer?.()) desktopView.until = now + VIEW_IDLE_MS;
      else desktopView = undefined;
    }
    for (const [id, room] of rooms) {
      if (!room.until && room.execution) continue;
      if (room.until > now) continue;
      if (room.until && ports.hasViewer?.(id)) room.until = now + VIEW_IDLE_MS;
      else if (room.execution) room.until = 0;
      else rooms.delete(id);
    }
    const until = Math.min(listUntil || Infinity, desktopView?.until ?? Infinity,
      ...[...rooms.values()].map(room => room.until || Infinity));
    if (!Number.isFinite(until) && !executor && !grants.size) {
      if (socket || retry || connecting) resetConnection();
      return;
    }
    if (Number.isFinite(until)) expire = after(expireInterests, until - now);
    scheduleScopes();
  }
  function resetInterests() {
    clearTimeout(expire); expire = undefined;
    executor = undefined;
    listUntil = 0; listRooms.clear(); desktopView = undefined; rooms.clear();
    cursor = '0'; retryNotBefore = 0;
    resetConnection();
  }
  function watchActor(id: string): boolean {
    if (!current() || !id) return false;
    if (actorId === id) return true;
    resetInterests(); actorId = id;
    return true;
  }

  async function connect() {
    if (!current() || !actorId || !interested() || identityBlocked || retry || socket || connecting) return;
    if (Date.now() < retryNotBefore) { scheduleRetry(); return; }
    const startingGeneration = generation;
    const startingActorId = actorId;
    const endpoint = ports.endpoint(), token = ports.token();
    if (!endpoint || !token) return;
    connecting = true;
    try {
      const url = new URL(`${endpoint}/v1/ws`);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = await ports.openSocket(url);
      const terminate = () => {
        if (socket === ws) retireLifetime();
        ws.terminate();
      };
      ws.on('error', () => { if (socket === ws) terminate(); });
      if (!current() || !interested() || generation !== startingGeneration || actorId !== startingActorId) {
        terminate(); return;
      }
      socket = ws;
      let authorized = false;
      let healthySince: number | undefined;
      let awaitingPong = false;
      const scope = `actor:${startingActorId}`;
      let actorReset = false;
      const denyIdentity = () => {
        identityBlocked = true;
        ports.identityDenied?.();
        resetInterests();
      };
      const ping = setInterval(() => {
        if (!current() || !interested() || socket !== ws) { terminate(); return; }
        if (ws.readyState !== ws.OPEN) return;
        if (!authorized || awaitingPong) { terminate(); return; }
        awaitingPong = true;
        ws.ping();
      }, PING_MS);
      ping.unref?.();
      ws.on('pong', () => { awaitingPong = false; });
      ws.on('open', () => send(ws, { type: 'auth', token }));
      ws.on('unexpected-response', (_request, response) => {
        response.resume();
        if (socket !== ws) return;
        const retryAfter = response.headers['retry-after'];
        if (typeof retryAfter === 'string') {
          const deadline = /^\d+$/.test(retryAfter) ? Date.now() + 1_000 * Number(retryAfter) : Date.parse(retryAfter);
          if (Number.isFinite(deadline)) retryNotBefore = deadline;
        }
        terminate();
      });
      ws.on('close', (closeCode?: number) => {
        clearInterval(ping);
        if (socket !== ws) return;
        socket = null; ready = false;
        retireLifetime();
        clearTimeout(reconcile); reconcile = undefined;
        subscribedRooms.clear();
        scheduleRetry({ closeCode, healthySince });
      });
      ws.on('message', raw => {
        if (!current() || !interested() || socket !== ws) return;
        try {
          const event = JSON.parse(String(raw));
          if (event.type === 'ready' && !authorized) {
            if (event.actorId !== undefined && event.actorId !== startingActorId) { denyIdentity(); return; }
            authorized = true; ready = true; healthySince = Date.now();
            lifetime = new AbortController();
            if (reconnecting) {
              ports.history?.reconnected(startingActorId);
              queueChange();
              executor?.listener.reconcile(null);
            }
            reconnecting = true;
            send(ws, { type: 'subscribe', scope, after: cursor });
            nextScopeAt = Date.now() + SCOPE_SPACING_MS;
            scheduleScopes();
            return;
          }
          if ((event.type === 'error' || event.type === 'scope_error')
            && (event.error?.code ?? event.code) === 'IDENTITY_MISMATCH') { denyIdentity(); return; }
          const roomId = typeof event.scope === 'string' && event.scope.startsWith('conversation:')
            ? event.scope.slice('conversation:'.length) : null;
          if (event.scope !== scope && (!roomId || !subscribedRooms.has(roomId))) {
            if (!roomId && (event.type === 'changes' || event.type === 'scope_error')) terminate();
            return;
          }
          if (event.type === 'scope_error') {
            invalidate(roomId);
            const code = event.error?.code;
            const head = event.error?.details?.head;
            const next = code === 'CURSOR_AHEAD' ? '0'
              : code === 'RESET_REQUIRED' && typeof head === 'string' && /^\d+$/.test(head) ? head : undefined;
            if (roomId) {
              ports.history?.lost(startingActorId, roomId, code !== 'RESET_REQUIRED' && code !== 'CURSOR_AHEAD');
              subscribedRooms.delete(roomId);
              const interest = rooms.get(roomId);
              if (next !== undefined && interest && !interest.reset) {
                interest.cursor = next;
                interest.reset = true;
              } else rooms.delete(roomId);
              const desktop = desktopView?.cursors.get(roomId) != null;
              if (desktop) desktopView?.cursors.set(roomId, null);
              queueChange(roomId);
              if (interest) executor?.listener.reconcile(roomId);
              expireInterests();
            } else if (next !== undefined && !actorReset) {
              actorReset = true;
              cursor = next;
              queueChange();
              executor?.listener.reconcile(null);
              send(ws, { type: 'subscribe', scope, after: cursor });
            } else terminate();
            return;
          }
          if (event.type === 'ephemeral') {
            const advanced = event.scope === scope ? ports.history?.receipt?.(startingActorId, event, id => subscribedRooms.has(id)) : null;
            if (advanced) queueChange(advanced);
            return;
          }
          if (event.type !== 'changes') return;
          if (typeof event.cursor !== 'string' || !/^\d+$/.test(event.cursor) || !Array.isArray(event.changes)
            || event.changes.some((row: { type?: unknown } | null) => typeof row?.type !== 'string')) { terminate(); return; }
          invalidate(roomId, event.changes);
          const followed = roomId ? rooms.get(roomId) : undefined;
          if (roomId && followed) ports.history?.receive(startingActorId, roomId, { cursor: event.cursor, changes: event.changes }, followed.cursor);
          if (!roomId || rooms.has(roomId)) executor?.listener.changes(roomId, event.changes);
          if (roomId) {
            const interest = rooms.get(roomId);
            const desktop = desktopViewing() && desktopView?.cursors.get(roomId) != null;
            if (interest && roomLive(roomId, interest)) {
              interest.cursor = event.cursor;
              interest.reset = false;
            }
            if (desktop) desktopView?.cursors.set(roomId, event.cursor);
            if (event.changes.length && (desktop || (interest && roomLive(roomId, interest)))) queueChange(roomId);
          } else {
            actorReset = false;
            cursor = event.cursor;
            for (const row of event.changes as ChatChange[]) {
              const member = row.type === 'membership.changed' ? row.data as { actorId?: unknown; state?: unknown; action?: unknown } | null : null;
              if (member && typeof row.entityId === 'string' && member.actorId === startingActorId
                && DEPARTED_STATES.has(String(member.state ?? member.action ?? ''))) ports.history?.lost(startingActorId, row.entityId, true);
              if (row.type === 'read.changed' && typeof row.entityId === 'string') ports.history?.reads(startingActorId, row.entityId, row.data);
              if (row.type === 'conversation.list.changed' || row.type === 'membership.changed'
                || (row.type === 'actor.changed' && desktopViewing())) queueChange();
              else if (row.type === 'conversation.updated' || row.type === 'read.changed') {
                if (typeof row.entityId === 'string' && (rooms.has(row.entityId) || listRooms.has(row.entityId)
                  || desktopView?.cursors.has(row.entityId))) queueChange(row.entityId);
              } else if (row.type === 'notice.created' && desktopViewing()) {
                const id = (row.data as { conversationId?: unknown } | null)?.conversationId;
                if (typeof id === 'string' && desktopView?.cursors.get(id) != null && !subscribedRooms.has(id)) queueChange(id);
              }
            }
          }
          send(ws, { type: 'ack', scope: event.scope, cursor: event.cursor });
        } catch { terminate(); }
      });
    } catch { if (generation === startingGeneration) scheduleRetry(); }
    finally {
      connecting = false;
      if (generation !== startingGeneration) void connect();
    }
  }

  function makeRoomSpace(): boolean {
    if (rooms.size < MAX_ROOM_SCOPES) return true;
    const candidates = [...rooms].filter(([, room]) => !room.execution);
    const oldest = candidates.find(([id]) => !ports.hasViewer?.(id)) ?? candidates[0];
    if (!oldest) return false;
    rooms.delete(oldest[0]);
    return true;
  }

  return {
    retainGrant(room: string | undefined, invalidate: (change?: ChatChange) => void) {
      const connection = this.captureConnectionLifetime();
      if (!connection || !actorId) throw Error('CHAT_CONNECTION_RETIRED');
      const pending = Promise.withResolvers<void>();
      const grant = { room, cursor: undefined as string | undefined, ready: () => pending.resolve(), invalidate };
      grants.add(grant);
      return {
        connection, self: actorId,
        async subscribe(cursor: string) {
          connection.assertCurrent();
          if (!room) return;
          const reserved = new Set([...grants].filter(g => g.cursor).map(g => g.room));
          if (typeof cursor !== 'string' || !/^\d+$/.test(cursor) ||
            reserved.add(room).size > MAX_CONNECTION_ROOM_SCOPES - MAX_ROOM_SCOPES)
            throw Error('CHAT_SCOPE_UNAVAILABLE');
          grant.cursor = cursor;
          if (subscribedRooms.has(room)) return;
          scheduleScopes();
          await pending.promise;
          connection.assertCurrent();
        },
        release() {
          if (!grants.delete(grant)) return;
          pending.resolve();
          expireInterests();
        },
      };
    },
    captureConnectionLifetime() {
      const signal = lifetime?.signal;
      const ws = socket;
      if (!signal || !ws || !ready || !current() || ws.readyState !== ws.OPEN) return null;
      return {
        identity: signal,
        signal,
        assertCurrent() {
          if (signal.aborted || !current() || !ready || socket !== ws || ws.readyState !== ws.OPEN)
            throw Error('CHAT_CONNECTION_RETIRED');
        },
      };
    },
    watchExecutor(id: string, listener: HostGroupExecutionFeed): () => void {
      if (!watchActor(id)) return () => undefined;
      const subscription = { listener };
      executor = subscription;
      void connect();
      return () => {
        if (executor !== subscription) return;
        executor = undefined;
        for (const interest of rooms.values()) delete interest.execution;
        expireInterests();
      };
    },
    watchExecutionRoom(id: string, afterCursor: string): (() => void) | undefined {
      if (!current() || !executor) return undefined;
      const prior = rooms.get(id);
      if (!prior && !makeRoomSpace()) return undefined;
      const interest = prior ?? { until: 0, cursor: /^\d+$/.test(afterCursor) ? afterCursor : '0', reset: false };
      const lease = Symbol(id);
      interest.execution = lease;
      rooms.set(id, interest);
      scheduleScopes();
      return () => {
        const latest = rooms.get(id);
        if (latest?.execution !== lease) return;
        delete latest.execution;
        expireInterests();
      };
    },
    watchList(id: string, knownRooms: readonly string[]) {
      if (!watchActor(id)) return;
      listRooms = new Set(knownRooms);
      listUntil = Date.now() + VIEW_IDLE_MS;
      expireInterests();
      void connect();
    },
    watchDesktopList(id: string, cursors: ReadonlyMap<string, string | null>) {
      if (!watchActor(id)) return;
      const next = new Map(cursors);
      for (const [roomId, cursor] of next) {
        const prior = desktopView?.cursors.get(roomId);
        if (prior != null && cursor !== null && BigInt(prior) > BigInt(cursor)) next.set(roomId, prior);
      }
      desktopView = { until: Date.now() + VIEW_IDLE_MS, cursors: next };
      expireInterests();
      void connect();
    },
    watchRoom(actor: string, id: string, afterCursor: string) {
      if (!watchActor(actor)) return;
      const old = rooms.get(id);
      rooms.delete(id);
      if (!makeRoomSpace()) return;
      const now = Date.now();
      rooms.set(id, old && (old.execution || old.until > now) ? { ...old, until: now + VIEW_IDLE_MS }
        : { until: now + VIEW_IDLE_MS, cursor: /^\d+$/.test(afterCursor) ? afterCursor : '0', reset: false });
      expireInterests();
      void connect();
    },
    ownerChanged(refreshViews = false) {
      const refresh = refreshViews && ((listUntil > 0 && ports.hasViewer?.())
        || (desktopView && ports.hasDesktopViewer?.()) || [...rooms.keys()].some(id => ports.hasViewer?.(id)));
      resetInterests(); actorId = null; identityBlocked = false;
      if (refresh && current()) ports.changed('');
    },
    tokenChanged() {
      resetConnection();
      reconnecting = true;
      identityBlocked = false;
      retryNotBefore = 0;
      void connect();
    },
    dispose() { disposed = true; resetInterests(); actorId = null; },
  };
}
