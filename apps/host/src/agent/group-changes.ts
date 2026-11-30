import type WebSocket from 'ws';

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 60_000;
const PING_MS = 30_000;
const CHANGE_COALESCE_MS = 150;

/** One account-scoped Chat Server subscription; the controller owns the subsequent reads. */
export function createHostGroupChanges(ports: {
  endpoint(): string | null | undefined;
  token(): string | null;
  openSocket(url: URL): Promise<WebSocket>;
  current(): boolean;
  changed(): void;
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
  let retry: ReturnType<typeof setTimeout> | undefined;
  let change: ReturnType<typeof setTimeout> | undefined;
  const current = () => !disposed && ports.current();
  const queueChange = () => {
    if (change || !current()) return;
    change = setTimeout(() => { change = undefined; if (current()) ports.changed(); }, CHANGE_COALESCE_MS);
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
        socket = null;
        scheduleRetry();
      });
      ws.on('message', raw => {
        if (!current() || socket !== ws) return;
        try {
          const event = JSON.parse(String(raw));
          if (event.type === 'ready' && !authorized) {
            authorized = true;
            queueChange(); // A disconnected interval may have missed group changes.
            send(ws, { type: 'subscribe', scope, after: cursor });
            return;
          }
          if ((event.type === 'error' || event.type === 'scope_error')
            && (event.error?.code ?? event.code) === 'IDENTITY_MISMATCH') {
            identityBlocked = true;
            ports.identityDenied?.();
            ws.terminate();
            return;
          }
          if (event.scope !== scope) { if (event.type === 'changes' || event.type === 'scope_error') ws.terminate(); return; }
          if (event.type === 'scope_error') {
            const head = event.error?.details?.head;
            if (event.error?.code === 'CURSOR_AHEAD') cursor = '0';
            else if (event.error?.code === 'RESET_REQUIRED' && typeof head === 'string' && /^\d+$/.test(head)) cursor = head;
            else { ws.terminate(); return; }
            queueChange();
            send(ws, { type: 'subscribe', scope, after: cursor });
            return;
          }
          if (event.type === 'subscribed') { subscribed = true; return; }
          if (event.type !== 'changes') return;
          if (typeof event.cursor !== 'string' || !/^\d+$/.test(event.cursor) || !Array.isArray(event.changes)
            || event.changes.some((row: { type?: unknown } | null) => typeof row?.type !== 'string')) { ws.terminate(); return; }
          subscribed = true;
          retryDelay = RECONNECT_MIN_MS;
          cursor = event.cursor;
          if (event.changes.some((row: { type: string }) => ['conversation.list.changed', 'conversation.updated',
            'membership.changed', 'read.changed', 'message.created', 'message.updated', 'message.deleted'].includes(row.type))) queueChange();
          send(ws, { type: 'ack', scope, cursor });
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
    socket?.terminate(); socket = null;
    cursor = '0';
    retryDelay = RECONNECT_MIN_MS;
  };
  return {
    watch(id: string) {
      if (!current() || !id) return;
      if (actorId !== id) { reset(); actorId = id; }
      void connect();
    },
    ownerChanged() { reset(); actorId = null; identityBlocked = false; },
    dispose() { disposed = true; reset(); actorId = null; },
  };
}
