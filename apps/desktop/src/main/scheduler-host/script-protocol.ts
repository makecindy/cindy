/**
 * Shared wire codec for scheduler-host script runners.
 *
 * Extracted from script-runner.ts (protocol change, task 1.1) so the one-shot
 * runner and the resident runner read and write frames through the same
 * module. Wire behavior is byte-identical to the previous inline copy; the
 * existing script-runner tests pin that.
 *
 * Frame direction notes:
 * - host → script: `start`, `call_result` (built by the runner, serialized via
 *   {@linkcode serializeScriptFrame}); the resident runner additionally sends
 *   `event`, `cancel` and `stop`.
 * - script → host: every frame accepted by {@linkcode parseScriptFrame}. The
 *   new `ready` / `event_result` / `heartbeat` frames only exist after the
 *   `start` frame negotiated `lifecycle: "resident"`, so the one-shot parser
 *   (default mode) keeps rejecting them exactly as before.
 *
 * Logs never travel as frames: they stay on stderr (see buildScriptEnv in
 * script-runner.ts for the channel hygiene markers).
 */

export const SCRIPT_PROTOCOL = 'cindy-script/1' as const;
export const SCRIPT_PROTOCOL_LEGACY = 'xdt-maker-script/1' as const;

export type ScriptProtocolName = typeof SCRIPT_PROTOCOL | typeof SCRIPT_PROTOCOL_LEGACY;

/** Max length (UTF-16 code units) of one JSONL frame on the script's stdout. */
export const SCRIPT_FRAME_CAP = 256 * 1024;
/** Max characters the host keeps from a script's `complete` result text. */
export const SCRIPT_RESULT_CAP = 8 * 1024;
/** Max concurrently in-flight broker calls for one script run. */
export const SCRIPT_MAX_INFLIGHT_CALLS = 16;

/** Execution shape negotiated via the `start` frame's optional field. */
export type ScriptLifecycle = 'one-shot' | 'resident';

/** Which script → host frames a parser instance accepts. */
export type ScriptFrameMode = 'one-shot' | 'resident';

/** Optional event metadata for an `event` frame (webhook or manual trigger). */
export interface ScriptEventMetadata {
  /** Webhook only: sender identity, event name, received-at, merge count. */
  webhook?: { sender: string; event: string; receivedAt: string; mergeCount: number };
  /** Manual trigger only: one optional sentence of context. */
  note?: string;
}

// --- host → script frames -------------------------------------------------

export interface StartFrame {
  type: 'start';
  context: {
    scheduleId: string;
    scheduleName: string;
    runId: string;
    firedAt: string;
    workingDir: string;
    targetSessionId?: string;
    webhook?: ScriptEventMetadata['webhook'];
  };
  /** Absent → the script must behave exactly as before this field existed. */
  lifecycle?: ScriptLifecycle;
  /** Present only with `lifecycle: 'resident'`: requested heartbeat cadence. */
  heartbeatIntervalMs?: number;
}

export interface CallResultFrame {
  type: 'call_result';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

/** One automation trigger delivered to a resident executor. */
export interface EventFrame {
  type: 'event';
  /** Monotonically increasing within one executor generation. */
  seq: number;
  runId: string;
  trigger: 'schedule' | 'manual' | 'webhook';
  firedAt: string;
  metadata?: ScriptEventMetadata;
}

/** Ask the resident executor to abandon one in-flight event. */
export interface CancelFrame {
  type: 'cancel';
  seq: number;
  reason?: string;
}

/** Ask the resident executor to exit; the host answers with `event_result`. */
export interface StopFrame {
  type: 'stop';
  reason?: string;
}

// --- script → host frames -------------------------------------------------

export interface ReadyFrame {
  protocol: ScriptProtocolName;
  type: 'ready';
  /** Scripts only send `ready` in resident mode. */
  lifecycle: ScriptLifecycle;
  /** Echo of the `start` heartbeat interval. */
  heartbeatIntervalMs?: number;
}

export interface EventResultFrame {
  protocol: ScriptProtocolName;
  type: 'event_result';
  seq: number;
  ok: boolean;
  summary?: string;
  error?: { code: string; message: string };
  /** True when the event was a no-op and wants a quiet ending. */
  quiet?: boolean;
}

export interface HeartbeatFrame {
  protocol: ScriptProtocolName;
  type: 'heartbeat';
  /** Optional RSS-style memory reading in bytes. */
  memoryBytes?: number;
}

export interface CompleteFrame {
  protocol: ScriptProtocolName;
  type: 'complete';
  resultText?: string;
  primarySessionId?: string | null;
}

export interface CallFrame {
  protocol: ScriptProtocolName;
  type: 'call';
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export type ScriptFrame = CompleteFrame | CallFrame | ReadyFrame | EventResultFrame | HeartbeatFrame;

export type ScriptFrameParseResult =
  | { ok: true; frame: ScriptFrame; protocol: ScriptProtocolName }
  | { ok: false; error: Error };

/**
 * Parse one JSONL line from a script's stdout. Pure validation: process control
 * (kill, error promotion) stays with the caller. Error messages are pinned —
 * scripts and tests match on them.
 *
 * The default `'one-shot'` mode accepts only the two pre-resident frames, so a
 * one-shot run keeps rejecting the newer frames exactly as before. Resident
 * frames require `mode: 'resident'`, which the one-shot runner never passes.
 */
export function parseScriptFrame(
  line: string,
  peerProtocol: ScriptProtocolName | null,
  mode: ScriptFrameMode = 'one-shot',
): ScriptFrameParseResult {
  if (line.length > SCRIPT_FRAME_CAP) {
    return { ok: false, error: new Error('script protocol frame too large') };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return {
      ok: false,
      error: new Error(
        'script stdout must contain JSONL protocol frames only; each line must be valid JSON for a cindy-script/1 frame, and logs belong on stderr',
      ),
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: new Error(
        'script stdout must contain JSONL protocol frames only; each line must be a complete cindy-script/1 JSON object, and logs belong on stderr',
      ),
    };
  }
  const record = parsed as Record<string, unknown>;
  if (record.protocol !== SCRIPT_PROTOCOL && record.protocol !== SCRIPT_PROTOCOL_LEGACY) {
    return {
      ok: false,
      error: new Error(
        `script stdout frame has an unsupported protocol; expected "${SCRIPT_PROTOCOL}" or "${SCRIPT_PROTOCOL_LEGACY}"`,
      ),
    };
  }
  if (peerProtocol !== null && record.protocol !== peerProtocol) {
    return {
      ok: false,
      error: new Error('script changed protocol versions within one run'),
    };
  }
  let frame: ScriptFrame;
  if (record.type === 'call') {
    frame = record as unknown as CallFrame;
  } else if (record.type === 'complete') {
    frame = record as unknown as CompleteFrame;
  } else if (mode === 'resident' && record.type === 'ready') {
    const invalid = validateReadyFrame(record);
    if (invalid) {
      return { ok: false, error: new Error(invalid) };
    }
    frame = record as unknown as ReadyFrame;
  } else if (mode === 'resident' && record.type === 'event_result') {
    const invalid = validateEventResultFrame(record);
    if (invalid) {
      return { ok: false, error: new Error(invalid) };
    }
    frame = record as unknown as EventResultFrame;
  } else if (mode === 'resident' && record.type === 'heartbeat') {
    const invalid = validateHeartbeatFrame(record);
    if (invalid) {
      return { ok: false, error: new Error(invalid) };
    }
    frame = record as unknown as HeartbeatFrame;
  } else {
    return {
      ok: false,
      error: new Error(
        'script stdout frame has an invalid or missing type; expected "call" or "complete"',
      ),
    };
  }
  return { ok: true, frame, protocol: record.protocol };
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validateReadyFrame(record: Record<string, unknown>): string | null {
  if (record.lifecycle !== 'resident') {
    return 'script "ready" frame must carry lifecycle "resident"';
  }
  if (
    record.heartbeatIntervalMs !== undefined &&
    !isFiniteNonNegativeNumber(record.heartbeatIntervalMs)
  ) {
    return 'script "ready" frame has an invalid heartbeatIntervalMs';
  }
  return null;
}

function validateEventResultFrame(record: Record<string, unknown>): string | null {
  if (typeof record.seq !== 'number' || !Number.isInteger(record.seq) || record.seq < 0) {
    return 'script "event_result" frame must carry a non-negative integer seq';
  }
  if (typeof record.ok !== 'boolean') {
    return 'script "event_result" frame must carry a boolean ok';
  }
  if (record.summary !== undefined && typeof record.summary !== 'string') {
    return 'script "event_result" frame summary must be a string';
  }
  if (record.error !== undefined) {
    const error = record.error;
    if (
      !error ||
      typeof error !== 'object' ||
      typeof (error as Record<string, unknown>).code !== 'string' ||
      typeof (error as Record<string, unknown>).message !== 'string'
    ) {
      return 'script "event_result" frame error must carry string code and message';
    }
  }
  if (record.quiet !== undefined && typeof record.quiet !== 'boolean') {
    return 'script "event_result" frame quiet must be a boolean';
  }
  return null;
}

function validateHeartbeatFrame(record: Record<string, unknown>): string | null {
  if (record.memoryBytes !== undefined && !isFiniteNonNegativeNumber(record.memoryBytes)) {
    return 'script "heartbeat" frame has an invalid memoryBytes';
  }
  return null;
}

/**
 * Serialize a host → script frame. The protocol field comes first so scripts
 * that inspect the first bytes of a line see a stable shape.
 */
export function serializeScriptFrame(
  frame: Record<string, unknown>,
  protocol: ScriptProtocolName,
): string {
  return `${JSON.stringify({ protocol, ...frame })}\n`;
}
