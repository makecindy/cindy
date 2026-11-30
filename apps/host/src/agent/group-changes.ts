import type WebSocket from 'ws';

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 60_000;
const PING_MS = 30_000;
const CHANGE_COALESCE_MS = 150;
const MAX_ROOM_SCOPES = 200;
const MAX_TARGETED_CHANGES = 32;

/** One socket follows account and bounded group scopes; controllers own the subsequent reads. */
export function createHostGroupChanges(ports: {
  endpoint(): string | null | undefined;
  token(): string | null;
  openSocket(url: URL): Promise<WebSocket>;
  current(): boolean;
  changed(groupId: string): void;
  identityDenied?(): void;
}) {
  let disposed = false;
  let actorId: string | null = null;
  let socket: WebSocket | null = null;
  let connecting = false;
  let cursor = '0';
  let retryDelay = RECONNECT_MIN_MS;
  let identityBlocked = false;
  let generation = 0;
  let ready = false;
  const rooms = new Map<string, string>();
  const pendingRooms = new Set<string>();
  let allChanged = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let change: ReturnType<typeof setTimeout> | undefined;
  const current = () => !disposed && ports.current();
  const queueChange = (groupId = '') => {
    if (!groupId) { allChanged = true; pendingRooms.clear(); }
    else if (!allChanged) {
      pendingRooms.add(groupId);
      if (pendingRooms.size > MAX_TARGETED_CHANGES) { allChanged = true; pendingRooms.clear(); }
    }
    if (change || !current()) return;
    change = setTimeout(() => {
      change = undefined;
      if (current()) {
        if (allChanged) ports.changed('');
        else for (const id of pendingRooms) ports.changed(id);
      }
      allChanged = false; pendingRooms.clear();
    }, CHANGE_COALESCE_MS);
    change.unref?.();
  };
  const scheduleRetry = () => {
    if (!current() || !actorId || identityBlocked || retry) return;
    const delay = retryDelay + Math.floor(Math.random() * retryDelay / 4);
    retryDelay = Math.min(RECONNECT_MAX_MS, retryDelay * 2);
    retry = setTimeout(() => { retry = undefined; void connect(); }, delay);
    retry.unref?.();
  };
  const send = (ws: WebSocket, value: object) => {
    if (socket === ws && ws.readyState === ws.OPEN && current()) ws.send(JSON.stringify(value));
  };
  async function connect() {
    if (!current() || !actorId || identityBlocked || socket || connecting) return;
    const startingGeneration = generation;
    const startingActorId = actorId;
    const endpoint = ports.endpoint(), token = ports.token();
    if (!endpoint || !token) return;
    connecting = true;
    try {
      const url = new URL(`${endpoint}/v1/ws`);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = await ports.openSocket(url);
      if (!current() || generation !== startingGeneration || actorId !== startingActorId) { ws.terminate(); return; }
      socket = ws;
      let authorized = false;
      let subscribed = false;
      let awaitingPong = false;
      const scope = `actor:${startingActorId}`;
      const ping = setInterval(() => {
        if (!current() || socket !== ws) { ws.terminate(); return; }
        if (ws.readyState !== ws.OPEN) return;
        if (!authorized || awaitingPong) { ws.terminate(); return; }
        awaitingPong = true;
        ws.ping();
      }, PING_MS);
      ping.unref?.();
      ws.on('pong', () => { awaitingPong = false; if (subscribed) retryDelay = RECONNECT_MIN_MS; });
      ws.on('open', () => send(ws, { type: 'auth', token }));
      ws.on('error', () => { if (socket === ws) ws.terminate(); });
      ws.on('close', () => {
        clearInterval(ping);
        if (socket !== ws) return;
        socket = null; ready = false;
        scheduleRetry();
      });
      ws.on('message', raw => {
        if (!current() || socket !== ws) return;
        try {
          const event = JSON.parse(String(raw));
          if (event.type === 'ready' && !authorized) {
            authorized = true; ready = true;
            queueChange(); // A disconnected interval may have missed group changes.
            send(ws, { type: 'subscribe', scope, after: cursor });
            for (const [id, after] of rooms) send(ws, { type: 'subscribe', scope: `conversation:${id}`, after });
            return;
          }
          if ((event.type === 'error' || event.type === 'scope_error')
            && (event.error?.code ?? event.code) === 'IDENTITY_MISMATCH') {
            identityBlocked = true;
            ports.identityDenied?.();
            ws.terminate();
            return;
          }
          const roomId = typeof event.scope === 'string' && event.scope.startsWith('conversation:')
            ? event.scope.slice('conversation:'.length) : null;
          if (event.scope !== scope && (!roomId || !rooms.has(roomId))) {
            if (event.type === 'changes' || event.type === 'scope_error') ws.terminate();
            return;
          }
          if (event.type === 'scope_error') {
            const head = event.error?.details?.head;
            let next: string;
            if (event.error?.code === 'CURSOR_AHEAD') next = '0';
            else if (event.error?.code === 'RESET_REQUIRED' && typeof head === 'string' && /^\d+$/.test(head)) next = head;
            else if (roomId) { rooms.delete(roomId); queueChange(roomId); return; }
            else { ws.terminate(); return; }
            if (roomId) rooms.set(roomId, next);
            else cursor = next;
            queueChange(roomId ?? '');
            send(ws, { type: 'subscribe', scope: event.scope, after: next });
            return;
          }
          if (event.type === 'subscribed') { subscribed = true; return; }
          if (event.type !== 'changes') return;
          if (typeof event.cursor !== 'string' || !/^\d+$/.test(event.cursor) || !Array.isArray(event.changes)
            || event.changes.some((row: { type?: unknown } | null) => typeof row?.type !== 'string')) { ws.terminate(); return; }
          subscribed = true;
          retryDelay = RECONNECT_MIN_MS;
          if (roomId) {
            rooms.set(roomId, event.cursor);
            if (event.changes.some((row: { type: string }) => row.type === 'conversation.updated'
              || row.type === 'membership.changed')) queueChange();
            else if (event.changes.length) queueChange(roomId);
          } else {
            cursor = event.cursor;
            for (const row of event.changes as { type: string; entityId?: unknown }[]) {
              if (row.type === 'conversation.list.changed' || row.type === 'conversation.updated'
                || row.type === 'membership.changed') queueChange();
              else if (row.type === 'read.changed' && typeof row.entityId === 'string' && rooms.has(row.entityId))
                queueChange(row.entityId);
            }
          }
          send(ws, { type: 'ack', scope: event.scope, cursor: event.cursor });
        } catch { ws.terminate(); }
      });
    } catch { if (generation === startingGeneration) scheduleRetry(); }
    finally {
      connecting = false;
      // A new account may have started watching while the old socket was still opening.
      if (generation !== startingGeneration && actorId && current()) void connect();
    }
  }
  const reset = () => {
    generation++;
    clearTimeout(retry); retry = undefined;
    clearTimeout(change); change = undefined;
    pendingRooms.clear(); allChanged = false;
    socket?.terminate(); socket = null; ready = false;
    cursor = '0';
    retryDelay = RECONNECT_MIN_MS;
  };
  return {
    watch(id: string) {
      if (!current() || !id) return;
      if (actorId !== id) { reset(); rooms.clear(); actorId = id; }
      void connect();
    },
    watchRoom(id: string, after: string) {
      if (!current() || !actorId || !/^[0-9a-f-]{36}$/i.test(id) || rooms.has(id)) return;
      if (rooms.size >= MAX_ROOM_SCOPES) {
        rooms.delete(rooms.keys().next().value!);
        // Reconnect to drop the old scope without depending on an unsubscribe frame.
        if (socket) { const previous = socket; socket = null; ready = false; previous.terminate(); scheduleRetry(); }
      }
      const cursor = /^\d+$/.test(after) ? after : '0';
      rooms.set(id, cursor);
      if (ready && socket) send(socket, { type: 'subscribe', scope: `conversation:${id}`, after: cursor });
    },
    ownerChanged() { reset(); actorId = null; rooms.clear(); identityBlocked = false; },
    dispose() { disposed = true; reset(); actorId = null; rooms.clear(); },
  };
}
