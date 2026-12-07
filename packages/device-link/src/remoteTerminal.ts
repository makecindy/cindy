/**
 * Remote interactive lightweight terminal over Device Link (same-account devices).
 *
 * Security & compatibility:
 * - Same-account only: Desktop dispatch explicitly rejects shared-task guests and
 *   provider-share guests with CHANNEL_NOT_ALLOWED.
 * - Explicit host opt-in: requires both `remoteControlEnabled === true` and
 *   `remoteTerminalEnabled === true` (default false) on the target computer.
 * - Output is bounded on the host (coalesced pushes + per-session ring buffer)
 *   so fast output bursts cannot saturate the relay or mobile memory.
 * - Terminal payloads (input/output) must never be written to logs or log upload.
 * - Reuses existing Device Link invoke/invoke-result/push frames; official and
 *   self-hosted relays forward transparently with no relay changes needed.
 * - Older Desktop hosts without this channel return CHANNEL_NOT_ALLOWED; mobile
 *   prompts the user to update Cindy on that computer.
 */

export const DL_REMOTE_TERMINAL_CHANNEL = 'device-link:remote-terminal:v1';
export const DL_REMOTE_TERMINAL_EVENT_CHANNEL = 'device-link:remote-terminal:event';
export const REMOTE_TERMINAL_PROTOCOL_VERSION = 1;

/** Max raw UTF-8 bytes per single write invoke. */
export const REMOTE_TERMINAL_MAX_INPUT_BYTES = 16 * 1024;
/** Max UTF-8 bytes emitted in a single push frame. */
export const REMOTE_TERMINAL_MAX_PUSH_BYTES = 8 * 1024;
/** Max pending outbound bytes coalesced before dropping oldest frames. */
export const REMOTE_TERMINAL_PENDING_MAX_BYTES = 32 * 1024;
/** Max retained bytes in the per-session ring buffer for reconnect catch-up. */
export const REMOTE_TERMINAL_RING_MAX_BYTES = 128 * 1024;
/** Output coalescing flush interval on the host. */
export const REMOTE_TERMINAL_FLUSH_INTERVAL_MS = 40;
/** Keepalive heartbeat interval sent by the controller while the session is open. */
export const REMOTE_TERMINAL_PING_INTERVAL_MS = 15_000;
/** Watchdog idle timeout on the host when no ping/input/control arrives. */
export const REMOTE_TERMINAL_IDLE_TIMEOUT_MS = 60_000;
/** Invoke timeout budgets. */
export const REMOTE_TERMINAL_OPEN_TIMEOUT_MS = 15_000;
export const REMOTE_TERMINAL_OP_TIMEOUT_MS = 8_000;
/** Concurrency caps on the host. */
export const REMOTE_TERMINAL_MAX_SESSIONS_PER_CONTROLLER = 4;
export const REMOTE_TERMINAL_MAX_SESSIONS_TOTAL = 8;
/** PTY geometry bounds. */
export const REMOTE_TERMINAL_MIN_COLS = 1;
export const REMOTE_TERMINAL_MAX_COLS = 400;
export const REMOTE_TERMINAL_MIN_ROWS = 1;
export const REMOTE_TERMINAL_MAX_ROWS = 200;

export type RemoteTerminalShellId =
  | 'auto'
  | 'zsh'
  | 'bash'
  | 'fish'
  | 'sh'
  | 'pwsh'
  | 'powershell'
  | 'cmd'
  | 'gitbash'
  | 'wsl';

const VALID_SHELL_IDS: ReadonlySet<string> = new Set<RemoteTerminalShellId>([
  'auto',
  'zsh',
  'bash',
  'fish',
  'sh',
  'pwsh',
  'powershell',
  'cmd',
  'gitbash',
  'wsl',
]);

export interface RemoteTerminalExitInfo {
  code: number | null;
  signal: string | null;
}

export type RemoteTerminalCloseReason =
  | 'disabled'
  | 'revoked'
  | 'idle-timeout'
  | 'host-shutdown'
  | 'closed';

const VALID_CLOSE_REASONS: ReadonlySet<string> = new Set<RemoteTerminalCloseReason>([
  'disabled',
  'revoked',
  'idle-timeout',
  'host-shutdown',
  'closed',
]);

/** Carried as `[CODE] message` inside ordinary IPC_ERROR invoke errors. */
export type RemoteTerminalErrorCode =
  | 'REMOTE_TERMINAL_DISABLED'
  | 'REMOTE_TERMINAL_UNAVAILABLE'
  | 'REMOTE_TERMINAL_INVALID'
  | 'REMOTE_TERMINAL_NOT_FOUND'
  | 'REMOTE_TERMINAL_LIMIT'
  | 'REMOTE_TERMINAL_INPUT_TOO_LARGE'
  | 'REMOTE_TERMINAL_SPAWN_FAILED';

const ERROR_CODE_RE =
  /\b(REMOTE_TERMINAL_(?:DISABLED|UNAVAILABLE|INVALID|NOT_FOUND|LIMIT|INPUT_TOO_LARGE|SPAWN_FAILED))\b/;

export function remoteTerminalErrorCode(message: string): RemoteTerminalErrorCode | null {
  const match = ERROR_CODE_RE.exec(message);
  return (match?.[1] as RemoteTerminalErrorCode | undefined) ?? null;
}

export type RemoteTerminalRequest =
  | { op: 'status' }
  | {
      op: 'open';
      sessionId?: string;
      cwd?: string;
      cols?: number;
      rows?: number;
      shellPref?: RemoteTerminalShellId | null;
    }
  | {
      op: 'write';
      sessionId: string;
      data: string;
    }
  | {
      op: 'resize';
      sessionId: string;
      cols: number;
      rows: number;
    }
  | {
      op: 'read';
      sessionId: string;
      cursor: number;
      generation?: string;
    }
  | {
      op: 'ping';
      sessionId: string;
    }
  | {
      op: 'restart';
      sessionId: string;
      cols?: number;
      rows?: number;
    }
  | {
      op: 'close';
      sessionId: string;
    };

export interface RemoteTerminalStatusReply {
  version: number;
  enabled: boolean;
  defaultCwd?: string;
}

export interface RemoteTerminalOpenReply {
  version: number;
  sessionId: string;
  generation: string;
  shellId: Exclude<RemoteTerminalShellId, 'auto'>;
  shellDisplayName: string;
  pid: number;
  cwd: string;
  cols: number;
  rows: number;
  cursor: number;
  status: 'running' | 'exited';
  exit: RemoteTerminalExitInfo | null;
  reattached: boolean;
}

export interface RemoteTerminalOutputChunk {
  seq: number;
  data: string;
}

export interface RemoteTerminalReadReply {
  version: number;
  sessionId: string;
  generation: string;
  chunks: RemoteTerminalOutputChunk[];
  cursor: number;
  hasMore: boolean;
  resetRequired: boolean;
  truncated: boolean;
  droppedBytes: number;
  exit: RemoteTerminalExitInfo | null;
}

export interface RemoteTerminalPingReply {
  ok: true;
  status: 'running' | 'exited';
  exit: RemoteTerminalExitInfo | null;
  /** Latest monotonic output cursor on the host so controller can detect silent push gaps. */
  cursor?: number;
}

export type RemoteTerminalPushEvent =
  | {
      type: 'data';
      seq: number;
      chunk: string;
      /**
       * When multiple ring chunks are coalesced into one push frame, carries the
       * exact per-chunk monotonic `seq` boundaries so reconnect catch-up cannot
       * duplicate an overlapping prefix.
       */
      chunks?: RemoteTerminalOutputChunk[];
      truncated?: boolean;
      droppedBytes?: number;
    }
  | {
      type: 'exit';
      exit: RemoteTerminalExitInfo;
      /** Final monotonic output cursor produced by the host before process exit. */
      cursor?: number;
    }
  | {
      type: 'closed';
      reason: RemoteTerminalCloseReason;
    };

/** Expand a `data` push event into its exact `{ seq, data }` slices. */
export function remoteTerminalPushDataChunks(
  ev: Extract<RemoteTerminalPushEvent, { type: 'data' }>,
): RemoteTerminalOutputChunk[] {
  if (ev.chunks && ev.chunks.length > 0) return ev.chunks;
  if (ev.chunk.length > 0) return [{ seq: ev.seq, data: ev.chunk }];
  return [];
}

export interface RemoteTerminalPushPayload {
  sessionId: string;
  generation: string;
  event: RemoteTerminalPushEvent;
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return SESSION_ID_RE.test(value) ? value : null;
}

function validCols(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < REMOTE_TERMINAL_MIN_COLS ||
    value > REMOTE_TERMINAL_MAX_COLS
  ) {
    return null;
  }
  return value;
}

function validRows(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < REMOTE_TERMINAL_MIN_ROWS ||
    value > REMOTE_TERMINAL_MAX_ROWS
  ) {
    return null;
  }
  return value;
}

function parseExitInfo(value: unknown): RemoteTerminalExitInfo | null {
  if (value === null || value === undefined) return null;
  if (!isPlainRecord(value)) return null;
  const code =
    typeof value.code === 'number' && Number.isSafeInteger(value.code)
      ? value.code
      : value.code === null
        ? null
        : undefined;
  const signal =
    typeof value.signal === 'string'
      ? value.signal
      : value.signal === null
        ? null
        : undefined;
  if (code === undefined || signal === undefined) return null;
  return { code, signal };
}

/** Strict host-side validation of controller → host remote terminal invoke requests. */
export function parseRemoteTerminalRequest(raw: unknown): RemoteTerminalRequest | null {
  if (!isPlainRecord(raw) || typeof raw.op !== 'string') return null;
  switch (raw.op) {
    case 'status':
      return { op: 'status' };
    case 'open': {
      let sessionId: string | undefined;
      if (raw.sessionId !== undefined) {
        const parsed = validSessionId(raw.sessionId);
        if (!parsed) return null;
        sessionId = parsed;
      }
      let cwd: string | undefined;
      if (raw.cwd !== undefined) {
        if (typeof raw.cwd !== 'string' || raw.cwd.length === 0 || raw.cwd.length > 4096 || raw.cwd.includes('\0')) {
          return null;
        }
        cwd = raw.cwd;
      }
      let cols: number | undefined;
      if (raw.cols !== undefined) {
        const parsed = validCols(raw.cols);
        if (parsed === null) return null;
        cols = parsed;
      }
      let rows: number | undefined;
      if (raw.rows !== undefined) {
        const parsed = validRows(raw.rows);
        if (parsed === null) return null;
        rows = parsed;
      }
      let shellPref: RemoteTerminalShellId | null | undefined;
      if (raw.shellPref !== undefined) {
        if (raw.shellPref === null) {
          shellPref = null;
        } else if (typeof raw.shellPref === 'string' && VALID_SHELL_IDS.has(raw.shellPref)) {
          shellPref = raw.shellPref as RemoteTerminalShellId;
        } else {
          return null;
        }
      }
      return {
        op: 'open',
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(cols !== undefined ? { cols } : {}),
        ...(rows !== undefined ? { rows } : {}),
        ...(shellPref !== undefined ? { shellPref } : {}),
      };
    }
    case 'write': {
      const sessionId = validSessionId(raw.sessionId);
      if (!sessionId || typeof raw.data !== 'string' || raw.data.length === 0) return null;
      return { op: 'write', sessionId, data: raw.data };
    }
    case 'resize': {
      const sessionId = validSessionId(raw.sessionId);
      const cols = validCols(raw.cols);
      const rows = validRows(raw.rows);
      if (!sessionId || cols === null || rows === null) return null;
      return { op: 'resize', sessionId, cols, rows };
    }
    case 'read': {
      const sessionId = validSessionId(raw.sessionId);
      if (
        !sessionId ||
        typeof raw.cursor !== 'number' ||
        !Number.isSafeInteger(raw.cursor) ||
        raw.cursor < 0
      ) {
        return null;
      }
      let generation: string | undefined;
      if (raw.generation !== undefined) {
        if (typeof raw.generation !== 'string' || raw.generation.length === 0 || raw.generation.length > 128) {
          return null;
        }
        generation = raw.generation;
      }
      return {
        op: 'read',
        sessionId,
        cursor: raw.cursor,
        ...(generation !== undefined ? { generation } : {}),
      };
    }
    case 'ping': {
      const sessionId = validSessionId(raw.sessionId);
      if (!sessionId) return null;
      return { op: 'ping', sessionId };
    }
    case 'restart': {
      const sessionId = validSessionId(raw.sessionId);
      if (!sessionId) return null;
      let cols: number | undefined;
      if (raw.cols !== undefined) {
        const parsed = validCols(raw.cols);
        if (parsed === null) return null;
        cols = parsed;
      }
      let rows: number | undefined;
      if (raw.rows !== undefined) {
        const parsed = validRows(raw.rows);
        if (parsed === null) return null;
        rows = parsed;
      }
      return {
        op: 'restart',
        sessionId,
        ...(cols !== undefined ? { cols } : {}),
        ...(rows !== undefined ? { rows } : {}),
      };
    }
    case 'close': {
      const sessionId = validSessionId(raw.sessionId);
      if (!sessionId) return null;
      return { op: 'close', sessionId };
    }
    default:
      return null;
  }
}

/** Field-tolerant parser for `op: 'status'` reply. */
export function parseRemoteTerminalStatusReply(raw: unknown): RemoteTerminalStatusReply | null {
  if (!isPlainRecord(raw) || typeof raw.enabled !== 'boolean') return null;
  return {
    version:
      typeof raw.version === 'number' && Number.isSafeInteger(raw.version) && raw.version > 0
        ? raw.version
        : REMOTE_TERMINAL_PROTOCOL_VERSION,
    enabled: raw.enabled,
    ...(typeof raw.defaultCwd === 'string' && raw.defaultCwd.length > 0
      ? { defaultCwd: raw.defaultCwd }
      : {}),
  };
}

/** Field-tolerant parser for `op: 'open'` / `op: 'restart'` reply. */
export function parseRemoteTerminalOpenReply(raw: unknown): RemoteTerminalOpenReply | null {
  if (!isPlainRecord(raw)) return null;
  const sessionId = validSessionId(raw.sessionId);
  if (!sessionId) return null;
  if (typeof raw.generation !== 'string' || raw.generation.length === 0) return null;
  if (typeof raw.shellId !== 'string' || !VALID_SHELL_IDS.has(raw.shellId) || raw.shellId === 'auto') {
    return null;
  }
  if (typeof raw.shellDisplayName !== 'string' || raw.shellDisplayName.length === 0) return null;
  if (typeof raw.pid !== 'number' || !Number.isSafeInteger(raw.pid) || raw.pid < 0) return null;
  if (typeof raw.cwd !== 'string') return null;
  const cols = validCols(raw.cols);
  const rows = validRows(raw.rows);
  if (cols === null || rows === null) return null;
  if (typeof raw.cursor !== 'number' || !Number.isSafeInteger(raw.cursor) || raw.cursor < 0) return null;
  if (raw.status !== 'running' && raw.status !== 'exited') return null;
  return {
    version:
      typeof raw.version === 'number' && Number.isSafeInteger(raw.version) && raw.version > 0
        ? raw.version
        : REMOTE_TERMINAL_PROTOCOL_VERSION,
    sessionId,
    generation: raw.generation,
    shellId: raw.shellId as Exclude<RemoteTerminalShellId, 'auto'>,
    shellDisplayName: raw.shellDisplayName,
    pid: raw.pid,
    cwd: raw.cwd,
    cols,
    rows,
    cursor: raw.cursor,
    status: raw.status,
    exit: parseExitInfo(raw.exit),
    reattached: raw.reattached === true,
  };
}

/** Field-tolerant parser for `op: 'read'` reply. */
export function parseRemoteTerminalReadReply(raw: unknown): RemoteTerminalReadReply | null {
  if (!isPlainRecord(raw)) return null;
  const sessionId = validSessionId(raw.sessionId);
  if (!sessionId) return null;
  if (typeof raw.generation !== 'string' || raw.generation.length === 0) return null;
  if (!Array.isArray(raw.chunks)) return null;
  const chunks: RemoteTerminalOutputChunk[] = [];
  for (const item of raw.chunks) {
    if (
      !isPlainRecord(item) ||
      typeof item.seq !== 'number' ||
      !Number.isSafeInteger(item.seq) ||
      item.seq < 0 ||
      typeof item.data !== 'string'
    ) {
      return null;
    }
    chunks.push({ seq: item.seq, data: item.data });
  }
  if (typeof raw.cursor !== 'number' || !Number.isSafeInteger(raw.cursor) || raw.cursor < 0) return null;
  return {
    version:
      typeof raw.version === 'number' && Number.isSafeInteger(raw.version) && raw.version > 0
        ? raw.version
        : REMOTE_TERMINAL_PROTOCOL_VERSION,
    sessionId,
    generation: raw.generation,
    chunks,
    cursor: raw.cursor,
    hasMore: raw.hasMore === true,
    resetRequired: raw.resetRequired === true,
    truncated: raw.truncated === true,
    droppedBytes:
      typeof raw.droppedBytes === 'number' &&
      Number.isSafeInteger(raw.droppedBytes) &&
      raw.droppedBytes >= 0
        ? raw.droppedBytes
        : 0,
    exit: parseExitInfo(raw.exit),
  };
}

/** Field-tolerant parser for `op: 'ping'` reply. */
export function parseRemoteTerminalPingReply(raw: unknown): RemoteTerminalPingReply | null {
  if (!isPlainRecord(raw) || raw.ok !== true) return null;
  if (raw.status !== 'running' && raw.status !== 'exited') return null;
  const cursor =
    typeof raw.cursor === 'number' && Number.isSafeInteger(raw.cursor) && raw.cursor >= 0
      ? raw.cursor
      : undefined;
  return {
    ok: true,
    status: raw.status,
    exit: parseExitInfo(raw.exit),
    ...(cursor !== undefined ? { cursor } : {}),
  };
}

/** Validate host → controller push payload on `DL_REMOTE_TERMINAL_EVENT_CHANNEL`. */
export function parseRemoteTerminalPushPayload(raw: unknown): RemoteTerminalPushPayload | null {
  if (!isPlainRecord(raw)) return null;
  const sessionId = validSessionId(raw.sessionId);
  if (!sessionId) return null;
  if (typeof raw.generation !== 'string' || raw.generation.length === 0) return null;
  if (!isPlainRecord(raw.event) || typeof raw.event.type !== 'string') return null;
  const ev = raw.event;
  switch (ev.type) {
    case 'data': {
      if (typeof ev.seq !== 'number' || !Number.isSafeInteger(ev.seq) || ev.seq < 0) {
        return null;
      }
      let chunks: RemoteTerminalOutputChunk[] | undefined;
      if (ev.chunks !== undefined) {
        if (!Array.isArray(ev.chunks)) return null;
        const parsedChunks: RemoteTerminalOutputChunk[] = [];
        for (const item of ev.chunks) {
          if (
            !isPlainRecord(item) ||
            typeof item.seq !== 'number' ||
            !Number.isSafeInteger(item.seq) ||
            item.seq < 0 ||
            typeof item.data !== 'string'
          ) {
            return null;
          }
          parsedChunks.push({ seq: item.seq, data: item.data });
        }
        chunks = parsedChunks;
      }
      const chunk = typeof ev.chunk === 'string' ? ev.chunk : chunks ? '' : null;
      if (chunk === null) return null;
      return {
        sessionId,
        generation: raw.generation,
        event: {
          type: 'data',
          seq: ev.seq,
          chunk,
          ...(chunks ? { chunks } : {}),
          ...(ev.truncated === true ? { truncated: true } : {}),
          ...(typeof ev.droppedBytes === 'number' &&
          Number.isSafeInteger(ev.droppedBytes) &&
          ev.droppedBytes > 0
            ? { droppedBytes: ev.droppedBytes }
            : {}),
        },
      };
    }
    case 'exit': {
      const exit = parseExitInfo(ev.exit);
      if (!exit) return null;
      const cursor =
        typeof ev.cursor === 'number' && Number.isSafeInteger(ev.cursor) && ev.cursor >= 0
          ? ev.cursor
          : undefined;
      return {
        sessionId,
        generation: raw.generation,
        event: {
          type: 'exit',
          exit,
          ...(cursor !== undefined ? { cursor } : {}),
        },
      };
    }
    case 'closed': {
      const reason =
        typeof ev.reason === 'string' && VALID_CLOSE_REASONS.has(ev.reason)
          ? (ev.reason as RemoteTerminalCloseReason)
          : 'closed';
      return {
        sessionId,
        generation: raw.generation,
        event: { type: 'closed', reason },
      };
    }
    default:
      return null;
  }
}
