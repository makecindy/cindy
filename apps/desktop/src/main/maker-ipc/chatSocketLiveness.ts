import { ConnectionBackoff } from '@cindy/im/connection-retry';

export const CHAT_SOCKET_HANDSHAKE_TIMEOUT_MS = 15_000;
export const CHAT_SOCKET_READY_TIMEOUT_MS = 15_000;
export const CHAT_SOCKET_DEFAULT_HEARTBEAT_SECONDS = 20;
export const CHAT_SOCKET_SILENCE_GRACE_MS = 5_000;
export const CHAT_SOCKET_PROBE_TIMEOUT_MS = 5_000;
export const CHAT_SOCKET_STABLE_MS = 10_000;

const SERVICE_RESTART_CLOSE_CODE = 1012;
const SERVICE_RESTART_MIN_DELAY_MS = 1_000;
const SERVICE_RESTART_MAX_DELAY_MS = 10_000;

export type ChatSocketDeadReason = 'ready-timeout' | 'silent' | 'probe-timeout';

export interface ChatSocketLivenessTarget {
  on(event: 'message' | 'ping' | 'pong', listener: () => void): unknown;
  ping(): void;
  terminate(): void;
}

export interface ChatSocketLiveness {
  ready(heartbeatSeconds: unknown): void;
  probe(): void;
  dispose(): void;
}

export function chatSocketSilenceLimitMs(heartbeatSeconds: unknown): number {
  const seconds = typeof heartbeatSeconds === 'number' && Number.isFinite(heartbeatSeconds) && heartbeatSeconds >= 1 && heartbeatSeconds <= 300
    ? heartbeatSeconds
    : CHAT_SOCKET_DEFAULT_HEARTBEAT_SECONDS;
  return seconds * 2_000 + CHAT_SOCKET_SILENCE_GRACE_MS;
}

export function createChatReconnectBackoff() {
  const backoff = new ConnectionBackoff({ baseMs: 500, maxMs: 15_000, jitterMinRatio: 0.5 });
  return {
    nextDelay(closeCode?: number): number {
      const spreadMs = closeCode === SERVICE_RESTART_CLOSE_CODE
        ? Math.round(SERVICE_RESTART_MIN_DELAY_MS + Math.random() * (SERVICE_RESTART_MAX_DELAY_MS - SERVICE_RESTART_MIN_DELAY_MS))
        : 0;
      return backoff.nextDelay(spreadMs);
    },
    reset: () => backoff.reset(),
  };
}

export function watchChatSocketLiveness(
  socket: ChatSocketLivenessTarget,
  options: { onDead?: (reason: ChatSocketDeadReason) => void } = {},
): ChatSocketLiveness {
  let disposed = false;
  let readied = false;
  let limitMs = CHAT_SOCKET_READY_TIMEOUT_MS;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let probing: ReturnType<typeof setTimeout> | undefined;
  const dispose = () => {
    disposed = true;
    clearTimeout(silence);
    clearTimeout(probing);
    silence = undefined;
    probing = undefined;
  };
  const dead = (reason: ChatSocketDeadReason) => {
    if (disposed) return;
    dispose();
    options.onDead?.(reason);
    socket.terminate();
  };
  const armSilence = () => {
    clearTimeout(silence);
    silence = setTimeout(() => dead(readied ? 'silent' : 'ready-timeout'), limitMs);
    silence.unref?.();
  };
  const inbound = () => {
    if (disposed) return;
    clearTimeout(probing);
    probing = undefined;
    armSilence();
  };
  socket.on('message', inbound);
  socket.on('ping', inbound);
  socket.on('pong', inbound);
  armSilence();
  return {
    ready(heartbeatSeconds) {
      if (disposed) return;
      readied = true;
      limitMs = chatSocketSilenceLimitMs(heartbeatSeconds);
      armSilence();
    },
    probe() {
      if (disposed || probing) return;
      probing = setTimeout(() => dead('probe-timeout'), CHAT_SOCKET_PROBE_TIMEOUT_MS);
      probing.unref?.();
      try {
        socket.ping();
      } catch {
        dead('probe-timeout');
      }
    },
    dispose,
  };
}
