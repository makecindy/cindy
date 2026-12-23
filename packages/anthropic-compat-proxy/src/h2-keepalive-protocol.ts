import { StringDecoder } from 'node:string_decoder';
import type { OutboundProxyTarget } from './outbound-proxy.js';

export const COPILOT_BUSINESS_HOST = 'api.business.githubcopilot.com';
export const COPILOT_CHAT_COMPLETIONS_PATH = '/chat/completions';

export const H2_KEEPALIVE_UPLOAD_CHUNK_BYTES = 64 * 1024;
export const H2_KEEPALIVE_UPLOAD_WINDOW_BYTES = 128 * 1024;
export const H2_KEEPALIVE_RX_WINDOW_BYTES = 256 * 1024;

export const DEFAULT_H2_PING_INTERVAL_MS = 25 * 1000;
export const DEFAULT_H2_PING_ACK_TIMEOUT_MS = 15 * 1000;
export const DEFAULT_H2_CONNECT_TIMEOUT_MS = 15 * 1000;
export const DEFAULT_H2_STREAM_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_H2_SHUTDOWN_GRACE_MS = 500;
export const DEFAULT_H2_PARENT_WATCHDOG_MS = 10 * 1000;

export const H2_KEEPALIVE_WORKER_ENV_KEY = 'CINDY_H2_KEEPALIVE_WORKER';

export const H2_WORKER_ALLOWED_ENV_KEYS = [
  'PATH',
  'SystemRoot',
  'WINDIR',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
] as const;

export function buildSanitizedH2WorkerEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of H2_WORKER_ALLOWED_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) env[key] = value;
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      env[key] = value;
    }
  }
  return env;
}

export type H2KeepaliveErrorStage =
  | 'worker'
  | 'auth'
  | 'proxy_connect'
  | 'connect'
  | 'tls'
  | 'h2_session'
  | 'h2_stream'
  | 'h1_fallback'
  | 'ping';

export type H2KeepaliveErrorCode =
  | 'h2_worker_spawn_failed'
  | 'h2_worker_exited'
  | 'dispatch_revalidation_error'
  | 'proxy_connect_failed'
  | 'proxy_connect_timeout'
  | 'proxy_connect_aborted'
  | 'connect_timeout'
  | 'tls_handshake_failed'
  | 'alpn_not_h2'
  | 'h2_session_error'
  | 'h2_session_closed'
  | 'h2_goaway'
  | 'h2_rst_stream'
  | 'h2_stream_closed_before_headers'
  | 'h2_truncated_missing_done'
  | 'h2_stream_aborted'
  | 'h2_stream_error'
  | 'h2_tls_closed'
  | 'h2_ping_failed'
  | 'h2_ping_timeout'
  | 'h2_stream_inactivity_timeout'
  | 'h2_invalid_response'
  | 'h2_cancelled';

export interface H2KeepaliveWorkerProcess {
  readonly pid?: number;
  postMessage(message: unknown): void;
  kill(): boolean | void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number | null, signal?: string | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export type H2KeepaliveWorkerFactory = () => H2KeepaliveWorkerProcess;

export interface H2KeepaliveProxyOptions {
  forkWorker: H2KeepaliveWorkerFactory;
  pingIntervalMs?: number;
  pingAckTimeoutMs?: number;
  connectTimeoutMs?: number;
  streamInactivityTimeoutMs?: number;
  shutdownGraceMs?: number;
  parentWatchdogMs?: number;
  rxWindowBytes?: number;
  uploadWindowBytes?: number;
  uploadChunkBytes?: number;
  isIngressSensitiveCandidate?: (ctx: {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  }) => boolean;
  tlsCaPemForTest?: string;
  allowLoopbackTargetForTest?: boolean;
}

export interface H2PrepareMessage {
  type: 'prepare';
  streamId: number;
  reqId: number;
  hostname: string;
  port: number;
  outboundProxy: OutboundProxyTarget | null;
  connectTimeoutMs: number;
  pingIntervalMs: number;
  pingAckTimeoutMs: number;
  streamInactivityTimeoutMs: number;
  rxWindowBytes: number;
  uploadWindowBytes: number;
  tlsCaPem?: string;
}

export interface H2DispatchMessage {
  type: 'dispatch';
  streamId: number;
  method: string;
  authority: string;
  path: string;
  headers: Record<string, string>;
  bodyLength: number;
}

export interface H2UploadChunkMessage {
  type: 'upload-chunk';
  streamId: number;
  chunk: Uint8Array;
  end: boolean;
}

export interface H2UploadEndMessage {
  type: 'upload-end';
  streamId: number;
}

export interface H2RxAckMessage {
  type: 'rx-ack';
  streamId: number;
  bytes: number;
}

export interface H2CancelMessage {
  type: 'cancel';
  streamId: number;
}

export interface H2ShutdownMessage {
  type: 'shutdown';
}

export interface H2ConfigureMessage {
  type: 'configure';
  parentWatchdogMs?: number;
  parentPid?: number;
}

export type H2ParentToWorkerMessage =
  | H2ConfigureMessage
  | H2PrepareMessage
  | H2DispatchMessage
  | H2UploadChunkMessage
  | H2UploadEndMessage
  | H2RxAckMessage
  | H2CancelMessage
  | H2ShutdownMessage;

export interface H2PingStatsSnapshot {
  pingSent: number;
  pingAck: number;
  pingFailed: number;
  pingRttSumMs: number;
  pingLastRttMs?: number;
}

export interface H2PreparedMessage {
  type: 'prepared';
  streamId: number;
  ok: boolean;
  fallback: boolean;
  alpn: string;
  stage?: H2KeepaliveErrorStage;
  code?: H2KeepaliveErrorCode;
  errnoCode?: string;
  uploadWindowBytes?: number;
}

export interface H2UploadCreditMessage {
  type: 'upload-credit';
  streamId: number;
  bytes: number;
}

export interface H2ResponseHeadersMessage {
  type: 'response-headers';
  streamId: number;
  status: number;
  headers: Record<string, string | string[]>;
  receivedAt: number;
}

export interface H2ResponseDataMessage {
  type: 'response-data';
  streamId: number;
  chunk: Uint8Array;
  receivedAt: number;
}

export interface H2DoneSeenMessage {
  type: 'done-seen';
  streamId: number;
}

export interface H2ResponseEndMessage {
  type: 'response-end';
  streamId: number;
  closedAt: number;
  lastChunkAt: number | null;
  doneSeen: boolean;
  stats: H2PingStatsSnapshot;
}

export interface H2StreamErrorMessage {
  type: 'stream-error';
  streamId: number;
  stage: H2KeepaliveErrorStage;
  code: H2KeepaliveErrorCode;
  errnoCode?: string;
  rstCode?: number;
  goawayCode?: number;
  closedAt: number;
  lastChunkAt: number | null;
  doneSeen: boolean;
  stats: H2PingStatsSnapshot;
}

export interface H2PingUpdateMessage {
  type: 'ping-update';
  streamId: number;
  stats: H2PingStatsSnapshot;
}

export type H2WorkerToParentMessage =
  | H2PreparedMessage
  | H2UploadCreditMessage
  | H2PingUpdateMessage
  | H2ResponseHeadersMessage
  | H2ResponseDataMessage
  | H2DoneSeenMessage
  | H2ResponseEndMessage
  | H2StreamErrorMessage;

export function copyToStandaloneUint8Array(source: Uint8Array): Uint8Array {
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  return copy;
}

export function toBufferView(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const FORBIDDEN_H2_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'accept-encoding',
  'content-length',
  'x-cindy-pi-session-id',
  'x-cindy-pi-session-token',
  'x-cindy-pi-provider-id',
  'x-cindy-guest-route',
]);

export function sanitizeH2RequestHeaders(
  headers: Readonly<Record<string, string>>,
  bodyLength: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (!key || key.startsWith(':')) continue;
    if (FORBIDDEN_H2_REQUEST_HEADERS.has(key)) continue;
    if (key === 'te' && rawValue.trim().toLowerCase() !== 'trailers') continue;
    out[key] = rawValue;
  }
  out['accept-encoding'] = 'identity';
  out['content-length'] = String(bodyLength);
  return out;
}

export function stripH2PseudoHeaders(
  rawHeaders: Readonly<Record<string, string | string[] | number | undefined>>,
): { status: number; headers: Record<string, string | string[]> } {
  const rawStatus = rawHeaders[':status'];
  const parsedStatus = typeof rawStatus === 'number'
    ? rawStatus
    : typeof rawStatus === 'string'
      ? Number(rawStatus)
      : Number.NaN;
  const status = Number.isInteger(parsedStatus) && parsedStatus >= 100 && parsedStatus <= 599
    ? parsedStatus
    : 0;
  const headers: Record<string, string | string[]> = {};
  for (const [rawKey, rawValue] of Object.entries(rawHeaders)) {
    if (rawValue === undefined || rawKey.startsWith(':')) continue;
    const key = rawKey.toLowerCase();
    if (key === 'transfer-encoding' || key === 'connection' || key === 'keep-alive') continue;
    if (Array.isArray(rawValue)) {
      headers[key] = rawValue.map(String);
    } else {
      headers[key] = String(rawValue);
    }
  }
  return { status, headers };
}

export function isStrictCopilotBusinessChatCompletionsPath(pathname: string): boolean {
  return pathname === COPILOT_CHAT_COMPLETIONS_PATH;
}

export function isStrictCopilotBusinessTarget(target: {
  protocol: string;
  hostname: string;
  port: number;
}): boolean {
  return target.protocol === 'https:'
    && target.hostname.toLowerCase() === COPILOT_BUSINESS_HOST
    && target.port === 443;
}

export function extractSafeErrnoCode(err: unknown): string | undefined {
  const readCode = (value: unknown): string | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    const code = (value as { code?: unknown }).code;
    if (typeof code !== 'string') return undefined;
    if (/^(?:E[A-Z0-9_]{1,32}|ERR_HTTP2_[A-Z0-9_]{1,32}|ERR_TLS_[A-Z0-9_]{1,32}|ERR_SSL_[A-Z0-9_]{1,32})$/.test(code)) {
      return code;
    }
    return undefined;
  };
  const direct = readCode(err);
  if (direct) return direct;
  if (err && typeof err === 'object' && 'cause' in err) {
    return readCode((err as { cause?: unknown }).cause);
  }
  return undefined;
}

export interface ChatSseDoneTracker {
  push(chunk: Uint8Array): void;
  finish(): void;
  hasCompleteDoneEvent(): boolean;
}

const MAX_SSE_DONE_LINE_CAPTURE = 32;

export function createChatSseDoneTracker(): ChatSseDoneTracker {
  const decoder = new StringDecoder('utf8');
  let started = false;
  let lineBuf = '';
  let lineLen = 0;
  let prevWasCr = false;
  let hasField = false;
  let eventValid = true;
  let dataCount = 0;
  let dataMatchesDone = false;
  let doneSeen = false;

  const commitEvent = (): void => {
    if (hasField) {
      if (eventValid && dataCount === 1 && dataMatchesDone) {
        doneSeen = true;
      }
      hasField = false;
      eventValid = true;
      dataCount = 0;
      dataMatchesDone = false;
    }
  };

  const processLine = (): void => {
    if (lineLen === 0) {
      commitEvent();
      return;
    }
    if (lineBuf.charCodeAt(0) === 58) return;
    hasField = true;
    const overflow = lineLen > MAX_SSE_DONE_LINE_CAPTURE;
    const colon = lineBuf.indexOf(':');
    const field = colon === -1 ? (overflow ? '' : lineBuf) : lineBuf.slice(0, colon);
    if (field === 'data') {
      if (dataCount === 0) {
        dataCount = 1;
        if (overflow || colon === -1) {
          dataMatchesDone = false;
        } else {
          const rawValue = lineBuf.slice(colon + 1);
          const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
          dataMatchesDone = value === '[DONE]';
        }
      } else {
        dataCount = 2;
        dataMatchesDone = false;
      }
    } else if (field === 'event') {
      if (overflow) {
        eventValid = false;
      } else {
        const rawValue = colon === -1 ? '' : lineBuf.slice(colon + 1);
        const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
        eventValid = value === '' || value === 'message';
      }
    }
  };

  const appendSegment = (text: string, start: number, end: number): void => {
    const segLen = end - start;
    if (segLen <= 0) return;
    if (lineLen < MAX_SSE_DONE_LINE_CAPTURE) {
      const take = Math.min(segLen, MAX_SSE_DONE_LINE_CAPTURE - lineLen);
      lineBuf += text.slice(start, start + take);
    }
    lineLen = Math.min(MAX_SSE_DONE_LINE_CAPTURE + 1, lineLen + segLen);
  };

  const feedText = (rawText: string): void => {
    if (doneSeen) return;
    let text = rawText;
    if (!started && text.length > 0) {
      started = true;
      if (text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1);
      }
    }
    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text.charCodeAt(i);
      if (prevWasCr) {
        prevWasCr = false;
        if (ch === 10) {
          start = i + 1;
          continue;
        }
      }
      if (ch === 10 || ch === 13) {
        appendSegment(text, start, i);
        processLine();
        lineBuf = '';
        lineLen = 0;
        if (doneSeen) return;
        if (ch === 13) prevWasCr = true;
        start = i + 1;
      }
    }
    if (start < text.length) {
      appendSegment(text, start, text.length);
    }
  };

  return {
    push(chunk: Uint8Array): void {
      if (doneSeen || chunk.byteLength === 0) return;
      feedText(decoder.write(toBufferView(chunk)));
    },
    finish(): void {
      if (doneSeen) return;
      const tail = decoder.end();
      if (tail.length > 0) feedText(tail);
    },
    hasCompleteDoneEvent(): boolean {
      return doneSeen;
    },
  };
}
