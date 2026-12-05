/**
 * Shared wire codec for scheduler-host script runners.
 *
 * Extracted from script-runner.ts (protocol change, task 1.1) so the one-shot
 * runner and the upcoming resident runner read and write frames through the
 * same module. Wire behavior is byte-identical to the previous inline copy;
 * the existing script-runner tests pin that.
 *
 * Frame direction notes:
 * - host → script: `start`, `call_result` (built by the runner, serialized via
 *   {@linkcode serializeScriptFrame}).
 * - script → host: every frame accepted by {@linkcode parseScriptFrame}.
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

export type ScriptFrame = CompleteFrame | CallFrame;

export type ScriptFrameParseResult =
  | { ok: true; frame: ScriptFrame; protocol: ScriptProtocolName }
  | { ok: false; error: Error };

/**
 * Parse one JSONL line from a script's stdout. Pure validation: process control
 * (kill, error promotion) stays with the caller. Error messages are pinned —
 * scripts and tests match on them.
 */
export function parseScriptFrame(
  line: string,
  peerProtocol: ScriptProtocolName | null,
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
