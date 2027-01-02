export const SCRIPT_PROTOCOL = 'cindy-script/1' as const;
export const SCRIPT_PROTOCOL_LEGACY = 'xdt-maker-script/1' as const;

export type ScriptProtocolName = typeof SCRIPT_PROTOCOL | typeof SCRIPT_PROTOCOL_LEGACY;

export const SCRIPT_FRAME_CAP = 256 * 1024;
export const SCRIPT_RESULT_CAP = 8 * 1024;
export const SCRIPT_MAX_INFLIGHT_CALLS = 16;

export type ScriptLifecycle = 'one-shot' | 'resident';

export type ScriptFrameMode = 'one-shot' | 'resident';

export interface ScriptEventMetadata {
  webhook?: { sender: string; event: string; receivedAt: string; mergeCount: number };
  note?: string;
}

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
  lifecycle?: ScriptLifecycle;
  heartbeatIntervalMs?: number;
}

export interface CallResultFrame {
  type: 'call_result';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface EventFrame {
  type: 'event';
  seq: number;
  runId: string;
  trigger: 'schedule' | 'manual' | 'webhook';
  firedAt: string;
  metadata?: ScriptEventMetadata;
}

export interface CancelFrame {
  type: 'cancel';
  seq: number;
  reason?: string;
}

export interface StopFrame {
  type: 'stop';
  reason?: string;
}

export interface ReadyFrame {
  protocol: ScriptProtocolName;
  type: 'ready';
  lifecycle: ScriptLifecycle;
  heartbeatIntervalMs: number;
}

export interface EventResultFrame {
  protocol: ScriptProtocolName;
  type: 'event_result';
  seq: number;
  ok: boolean;
  summary?: string;
  error?: { code: string; message: string };
  quiet?: boolean;
}

export interface HeartbeatFrame {
  protocol: ScriptProtocolName;
  type: 'heartbeat';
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
  | { ok: false; error: Error; fatal: boolean };

export function parseScriptFrame(
  line: string,
  peerProtocol: ScriptProtocolName | null,
  mode: ScriptFrameMode = 'one-shot',
): ScriptFrameParseResult {
  if (line.length > SCRIPT_FRAME_CAP) {
    return { ok: false, error: new Error('script protocol frame too large'), fatal: true };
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
      fatal: true,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: new Error(
        'script stdout must contain JSONL protocol frames only; each line must be a complete cindy-script/1 JSON object, and logs belong on stderr',
      ),
      fatal: true,
    };
  }
  const record = parsed as Record<string, unknown>;
  if (record.protocol !== SCRIPT_PROTOCOL && record.protocol !== SCRIPT_PROTOCOL_LEGACY) {
    return {
      ok: false,
      error: new Error(
        `script stdout frame has an unsupported protocol; expected "${SCRIPT_PROTOCOL}" or "${SCRIPT_PROTOCOL_LEGACY}"`,
      ),
      fatal: true,
    };
  }
  if (peerProtocol !== null && record.protocol !== peerProtocol) {
    return {
      ok: false,
      error: new Error('script changed protocol versions within one run'),
    fatal: true,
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
      return { ok: false, error: new Error(invalid), fatal: true };
    }
    frame = record as unknown as ReadyFrame;
  } else if (mode === 'resident' && record.type === 'event_result') {
    const invalid = validateEventResultFrame(record);
    if (invalid) {
      return { ok: false, error: new Error(invalid), fatal: true };
    }
    frame = record as unknown as EventResultFrame;
  } else if (mode === 'resident' && record.type === 'heartbeat') {
    const invalid = validateHeartbeatFrame(record);
    if (invalid) {
      return { ok: false, error: new Error(invalid), fatal: true };
    }
    frame = record as unknown as HeartbeatFrame;
  } else {
    return {
      ok: false,
      error: new Error(
        'script stdout frame has an invalid or missing type; expected "call" or "complete"',
      ),
      fatal: true,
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
  if (!isFiniteNonNegativeNumber(record.heartbeatIntervalMs)) {
    return 'script "ready" frame must echo the negotiated heartbeatIntervalMs';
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

export function serializeScriptFrame(
  frame: Record<string, unknown>,
  protocol: ScriptProtocolName,
): string {
  return `${JSON.stringify({ protocol, ...frame })}\n`;
}

export interface ScriptFrameSession {
  readonly peerProtocol: ScriptProtocolName | null;
  expectEvent(seq: number): void;
  parse(line: string): ScriptFrameParseResult;
}

export function createScriptFrameSession(options: { mode: ScriptFrameMode }): ScriptFrameSession {
  const mode = options.mode;
  let peerProtocol: ScriptProtocolName | null = null;
  const expectedEventSeqs = mode === 'resident' ? new Set<number>() : undefined;
  return {
    get peerProtocol() { return peerProtocol; },
    expectEvent(seq: number): void {
      expectedEventSeqs?.add(seq);
    },
    parse(line: string): ScriptFrameParseResult {
      const result = parseScriptFrame(line, peerProtocol, mode);
      if (!result.ok) {
        return result;
      }
      if (mode !== 'resident') {
        peerProtocol = result.protocol;
        return result;
      }
      const frame = result.frame;
      if (frame.type === 'ready') {
        if (peerProtocol !== null) {
          return {
            ok: false,
            fatal: false,
            error: new Error('dropping duplicate "ready" frame; the script already declared resident lifecycle'),
          };
        }
        peerProtocol = result.protocol;
        return result;
      }
      if (peerProtocol === null) {
        if (frame.type === 'call' || frame.type === 'complete') {
          const noun = frame.type === 'call' ? 'calling host methods' : 'completing';
          return {
            ok: false,
            fatal: true,
            error: new Error(`resident script must declare itself with a "ready" frame before ${noun}`),
          };
        }
        return {
          ok: false,
          fatal: false,
          error: new Error(`dropping "${frame.type}" frame received before "ready"`),
        };
      }
      if (frame.type === 'event_result' && !expectedEventSeqs?.delete(frame.seq)) {
        return {
          ok: false,
          fatal: false,
          error: new Error(
            `dropping "event_result" frame with seq ${frame.seq}: no matching in-flight event`,
          ),
        };
      }
      return result;
    },
  };
}
