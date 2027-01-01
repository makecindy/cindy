import { createChatReconnectBackoff, serviceRestartDelayMs, type ChatConnectionEnd } from '@cindy/maker-shared/chat-reconnect';
import { chatCursor, chatHttpsUrl, chatId, chatRetryWaitMs } from './chatServerClient';

export interface ChatSocket {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(): void;
  readonly readyState: number;
}
const onlyWorkHints = (changes: unknown) => Array.isArray(changes) && changes.length > 0
  && changes.every(change => (change as { type?: unknown } | null)?.type === 'work.available');
export interface ChatChangesFrame {
  scope: string;
  cursor: string;
  subscribedAfter?: string;
  changes: Array<{ type: string; entityId?: string; data: unknown }>;
}

export function subscribeChatServer(options: {
  baseUrl: string; token(): Promise<string | null>; current(): boolean;
  socket(url: string): ChatSocket;
  ready(actorId: string, isCurrent: () => boolean): Promise<{ scope: string; cursor: string } | Array<{ scope: string; cursor: string }>>;
  readyTimeoutMs?: number;
  connecting?(): void;
  changed(changes?: Array<{ type: string; entityId?: string; data: unknown }>): void | Promise<void>;
  receive?(frame: ChatChangesFrame): void | Promise<void>;
  unavailable(reason: 'retrying' | 'terminal'): void; available?(): void;
  reset?(): Promise<void>;
}) {
  let stopped = false;
  let socket: ChatSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDueAt = 0;
  let retired: ChatSocket | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const backoff = createChatReconnectBackoff({ baseMs: 1_000, maxMs: 15_000 });
  let nextRetryAt = 0;
  const noteRetryAt = (error: unknown) => {
    if (!error || typeof error !== 'object') return;
    const now = Date.now();
    const candidate = 'retryAt' in error && typeof (error as { retryAt?: unknown }).retryAt === 'number'
      ? (error as { retryAt: number }).retryAt
      : ('status' in error && (error as { status?: unknown }).status === 429 ? now + 5_000 : undefined);
    nextRetryAt = Math.max(nextRetryAt, now + chatRetryWaitMs(candidate, now));
  };
  const current = (candidate: ChatSocket) => !stopped && options.current() && socket === candidate;
  const connect = async () => {
    retired = undefined;
    if (stopped || !options.current()) return;
    try {
      options.connecting?.();
      const token = await options.token();
      if (stopped || !options.current()) return;
      if (!token) throw new Error('UNAUTHENTICATED');
      const url = new URL(chatHttpsUrl(options.baseUrl));
      url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/ws`; url.protocol = 'wss:';
      const ws = options.socket(url.href); socket = ws;
      deadline = setTimeout(() => ws.close(), 15000);
      ws.onopen = () => { if (current(ws)) ws.send(JSON.stringify({ type: 'auth', token })); else ws.close(); };
      const scopes = new Set<string>();
      const cursors = new Map<string, string>();
      let frames = Promise.resolve();
      let readyStarted = false;
      let healthySince: number | undefined;
      const readyCurrent = () => current(ws) && ws.readyState === 1;
      const disconnected = (closeCode?: number) => {
        if (!current(ws)) return;
        socket = undefined;
        clearTimeout(deadline);
        schedule({ closeCode, healthySince });
      };
      const retireAndClose = () => {
        if (!current(ws)) return;
        disconnected();
        retired = ws;
        try { ws.close(); } catch {}
      };
      ws.onmessage = event => {
        if (!current(ws)) return;
        frames = frames.then(async () => {
          if (!current(ws)) return;
          const value = JSON.parse(String(event.data));
          if (value.type === 'ready') {
            if (readyStarted) return;
            readyStarted = true;
            clearTimeout(deadline);
            const initializationDeadline = options.readyTimeoutMs === undefined
              ? undefined : setTimeout(retireAndClose, options.readyTimeoutMs);
            deadline = initializationDeadline;
            try {
              const subscription = await options.ready(chatId(value.actorId), readyCurrent);
              if (readyCurrent()) {
                healthySince = Date.now(); nextRetryAt = 0;
                for (const entry of Array.isArray(subscription) ? subscription : [subscription]) {
                  const cursor = chatCursor(entry.cursor);
                  scopes.add(entry.scope);
                  cursors.set(entry.scope, cursor);
                  ws.send(JSON.stringify({ type: 'subscribe', scope: entry.scope, after: cursor }));
                }
                options.available?.();
              } else if (options.readyTimeoutMs !== undefined) retireAndClose();
            } catch (error) {
              if (options.readyTimeoutMs === undefined) throw error;
              if (!current(ws)) return;
              noteRetryAt(error);
              retireAndClose();
            } finally {
              clearTimeout(initializationDeadline);
            }
          } else if (value.type === 'changes' && scopes.has(value.scope)) {
            const cursor = chatCursor(value.cursor);
            if (!onlyWorkHints(value.changes)) {
              if (options.receive) {
                await options.receive({
                  scope: value.scope,
                  cursor,
                  subscribedAfter: cursors.get(value.scope),
                  changes: Array.isArray(value.changes) ? value.changes : [],
                });
              } else {
                await options.changed(value.changes);
              }
            }
            cursors.set(value.scope, cursor);
            if (current(ws) && ws.readyState === 1) ws.send(JSON.stringify({ type: 'ack', scope: value.scope, cursor }));
          } else if (value.type === 'scope_error' && scopes.has(value.scope)) {
            if (value.error?.code === 'RESET_REQUIRED' && value.error?.details?.head) {
              await options.changed(value.changes);
              if (!current(ws)) return;
              const head = chatCursor(value.error.details.head);
              await options.reset?.();
              cursors.set(value.scope, head);
              if (current(ws) && ws.readyState === 1) ws.send(JSON.stringify({ type: 'subscribe', scope: value.scope, after: head }));
            } else {
              try { await options.changed(value.changes); }
              finally {
                if (current(ws)) { stopped = true; options.unavailable('terminal'); ws.close(); }
              }
            }
          } else if (value.type === 'error') ws.close();
        }).catch(error => {
          if (!current(ws)) return;
          noteRetryAt(error);
          ws.close();
        });
      };
      ws.onerror = () => { if (current(ws)) ws.close(); };
      ws.onclose = event => {
        if (retired === ws) postponeRetry(serviceRestartDelayMs(event.code));
        else disconnected(event.code);
      };
    } catch (error) {
      noteRetryAt(error);
      if (!stopped && options.current()) schedule();
    }
  };
  const schedule = (end?: ChatConnectionEnd) => {
    options.unavailable('retrying');
    retryAfter(Math.max(backoff.nextDelay(end), chatRetryWaitMs(nextRetryAt)));
  };
  const retryAfter = (waitMs: number) => {
    clearTimeout(retry);
    retryDueAt = Date.now() + waitMs;
    retry = setTimeout(() => { void connect(); }, waitMs);
  };
  const postponeRetry = (waitMs: number) => {
    if (!stopped && options.current() && Date.now() + waitMs > retryDueAt) retryAfter(waitMs);
  };
  void connect();
  return () => { stopped = true; clearTimeout(retry); clearTimeout(deadline); socket?.close(); };
}
