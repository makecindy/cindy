import WebSocket from 'ws';
import { ConnectionRetry, connectionBackoffDelayMs } from '@cindy/im/connection-retry';

import {
  makeHello,
  makePing,
  makePong,
  parseHookMessage,
  serializeHookMessage,
  type HelloInput,
  type HookMessage,
  type WelcomePayload,
} from '@cindy/slack-hook-protocol';

export type HookTransportStatus = 'connecting' | 'connected' | 'standby' | 'error' | 'stopped';

export interface HookTransportOpts {
  url: string;
  getAuthToken: () => Promise<string | null>;
  refreshAuthToken: () => Promise<boolean>;
  buildHello: () => HelloInput;
  onMessage: (msg: HookMessage, send: (m: HookMessage) => boolean) => void;
  onWelcome?: (payload: WelcomePayload) => void;
  onStatus: (status: HookTransportStatus, lastError: string | null) => void;
  onIdentityRejected?(failure: HookIdentityRejection): void;
  timing?: { backoffBaseMs?: number; backoffMaxMs?: number; standbyRetryMs?: number };
  random?: () => number;
  log: { info(msg: string): void; warn(msg: string): void; debug?(msg: string): void };
}

export type HookIdentityRejection = { stage: 'upgrade'; code: 401 | 403 }
  | { stage: 'hello'; code: 4001 };

export interface HookTransport {
  send(msg: HookMessage): boolean;
  sendBinary?(frame: Buffer): boolean;
  dispose(): void;
}

export interface HookTransportPorts {
  resolveOutboundAgent(url: string): Promise<WebSocket.ClientOptions['agent']>;
}

const BACKOFF_JITTER_MIN_RATIO = 0.7;

export function computeBackoffDelayMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number,
): number {
  return connectionBackoffDelayMs(attempt, {
    baseMs,
    maxMs,
    random,
    jitterMinRatio: BACKOFF_JITTER_MIN_RATIO,
  });
}

const DUPLICATE_DEVICE_CLOSE_CODE = 4000;
const DUPLICATE_DEVICE_CLOSE_REASON = 'device already connected';
export const HOOK_TRANSPORT_ERROR_NOT_LOGGED_IN = 'not logged in';
const STANDBY_RETRY_MS = 30_000;
const PING_INTERVAL_MS = 25_000;
const IDLE_TIMEOUT_MS = 65_000;
const STABLE_CONNECTION_MS = 30_000;
const BUSINESS_MESSAGE_TYPES = new Set<HookMessage['type']>([
  'task.dispatch',
  'task.cancel',
  'query.request',
  'session.archive',
  'interaction.decision',
  'group.message',
  'tool.response',
  'msg.op.result',
  'turn.delivery',
  'x.media.result',
]);

export function createHookTransport(opts: HookTransportOpts, ports: HookTransportPorts): HookTransport {
  const { url, getAuthToken, refreshAuthToken, buildHello, onMessage, onStatus, log } = opts;
  const standbyRetryMs = opts.timing?.standbyRetryMs ?? STANDBY_RETRY_MS;
  const retry = new ConnectionRetry({
    baseMs: opts.timing?.backoffBaseMs,
    maxMs: opts.timing?.backoffMaxMs,
    jitterMinRatio: BACKOFF_JITTER_MIN_RATIO,
    random: opts.random,
  });

  let ws: WebSocket | null = null;
  let stopped = false;
  let standby = false;
  let authRefreshAttempted = false;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let lastFrameAt = 0;
  let lastError: string | null = null;
  let unexpectedHttpStatus: number | null = null;
  let connectEpoch = 0;

  function setStatus(status: HookTransportStatus): void {
    if (stopped && status !== 'stopped') return;
    if (standby && status !== 'connected' && status !== 'stopped') return;
    onStatus(status, lastError);
  }

  function clearTimers(): void {
    retry.reset();
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function scheduleRetry(delayOverrideMs?: number): void {
    if (stopped) return;
    retry.schedule(connect, { fixedDelayMs: delayOverrideMs });
  }

  function send(msg: HookMessage): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(serializeHookMessage(msg));
      return true;
    } catch (err) {
      log.warn(`send failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  function startHeartbeat(): void {
    lastFrameAt = Date.now();
    pingTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastFrameAt > IDLE_TIMEOUT_MS) {
        log.warn('idle timeout, terminating connection');
        ws.terminate();
        return;
      }
      send(makePing());
    }, PING_INTERVAL_MS);
  }

  function connect(): void {
    if (stopped) return;
    const epoch = ++connectEpoch;
    unexpectedHttpStatus = null;
    setStatus('connecting');
    void getAuthToken()
      .catch(() => null)
      .then((token) => {
        if (stopped || epoch !== connectEpoch) return;
        if (!token) {
          lastError = HOOK_TRANSPORT_ERROR_NOT_LOGGED_IN;
          setStatus('error');
          scheduleRetry();
          return;
        }
        void openSocket(token, epoch);
      });
  }

  function identityRejected(failure: HookIdentityRejection): boolean {
    if (!opts.onIdentityRejected) return false;
    opts.onIdentityRejected(failure);
    lastError = 'Device identity rejected';
    setStatus('error');
    return true;
  }

  function handleUnauthorized(): void {
    if (authRefreshAttempted) {
      if (identityRejected({ stage: 'upgrade', code: 401 })) return;
      lastError = 'Unexpected server response: 401';
      setStatus('error');
      scheduleRetry();
      return;
    }
    authRefreshAttempted = true;
    void refreshAuthToken()
      .catch(() => false)
      .then((ok) => {
        if (stopped) return;
        if (ok) {
          lastError = null;
          connect();
          return;
        }
        if (opts.onIdentityRejected) authRefreshAttempted = false;
        lastError = 'Unexpected server response: 401';
        setStatus('error');
        scheduleRetry();
      });
  }

  async function openSocket(token: string, epoch: number): Promise<void> {
    let socket: WebSocket;
    try {
      const agent = await ports.resolveOutboundAgent(url);
      if (stopped || epoch !== connectEpoch) return;
      socket = new WebSocket(url, {
        headers: { Authorization: `Bearer ${token}` },
        handshakeTimeout: 15_000,
        agent,
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      setStatus('error');
      scheduleRetry();
      return;
    }
    ws = socket;
    let welcomedAt: number | null = null;
    let receivedBusinessMessage = false;

    socket.on('unexpected-response', (_req, response) => {
      if (stopped) return;
      unexpectedHttpStatus = response.statusCode ?? null;
      socket.terminate();
      if (unexpectedHttpStatus === 401) {
        log.warn('ws upgrade rejected: 401, refreshing auth token once');
        return;
      }
      lastError = `Unexpected server response: ${unexpectedHttpStatus ?? 'unknown'}`;
      log.warn(`ws upgrade rejected: ${unexpectedHttpStatus ?? 'unknown'}`);
    });

    socket.on('open', () => {
      if (stopped) return;
      unexpectedHttpStatus = null;
      send(makeHello(buildHello()));
      startHeartbeat();
    });

    socket.on('message', (data) => {
      if (stopped) return;
      lastFrameAt = Date.now();
      const parsed = parseHookMessage(typeof data === 'string' ? data : data.toString('utf-8'));
      if (!parsed.ok) {
        log.warn('Invalid hook frame dropped');
        return;
      }
      const msg = parsed.message;
      if (msg.type === 'ping') {
        send(makePong());
        return;
      }
      if (msg.type === 'pong') return;
      if (msg.type === 'welcome') {
        standby = false;
        welcomedAt ??= performance.now();
        authRefreshAttempted = false;
        lastError = null;
        log.info(`handshake complete with ${msg.payload.serverName}`);
        opts.onWelcome?.(msg.payload);
        setStatus('connected');
        return;
      }
      if (welcomedAt !== null && BUSINESS_MESSAGE_TYPES.has(msg.type)) receivedBusinessMessage = true;
      onMessage(msg, send);
    });

    socket.on('error', (err) => {
      if (unexpectedHttpStatus !== null) return;
      lastError = err instanceof Error ? err.message : String(err);
      log.warn(`ws error: ${lastError}`);
    });

    socket.on('close', (code, reason) => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      ws = null;
      if (stopped) return;

      if (welcomedAt !== null && (receivedBusinessMessage || performance.now() - welcomedAt >= STABLE_CONNECTION_MS)) {
        retry.reset();
      }

      const reasonText = reason.toString('utf-8');
      if (code === DUPLICATE_DEVICE_CLOSE_CODE && reasonText === DUPLICATE_DEVICE_CLOSE_REASON) {
        standby = true;
        lastError = null;
        log.info(
          `duplicate device connection rejected; entering standby, retrying in ${standbyRetryMs}ms`,
        );
        onStatus('standby', null);
        scheduleRetry(standbyRetryMs);
        return;
      }
      if (code === 4001 && identityRejected({ stage: 'hello', code: 4001 })) return;
      if (unexpectedHttpStatus === 403 && identityRejected({ stage: 'upgrade', code: 403 })) return;
      if (unexpectedHttpStatus === 401) {
        unexpectedHttpStatus = null;
        handleUnauthorized();
        return;
      }

      log.info(`ws closed (code=${code}), scheduling reconnect`);
      setStatus(lastError ? 'error' : 'connecting');
      scheduleRetry();
    });
  }

  connect();

  return {
    send,
    sendBinary(frame) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(frame);
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      stopped = true;
      clearTimers();
      try {
        ws?.terminate();
      } catch {
      }
      ws = null;
      onStatus('stopped', null);
    },
  };
}
