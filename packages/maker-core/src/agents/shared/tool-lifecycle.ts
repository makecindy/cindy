import { createHash } from 'node:crypto';

/** Host-owned native hook bridge. An empty answer defers to Agent permissions. */
export interface ToolLifecycleEvent {
  engine: 'claude-code' | 'codex' | 'pi';
  phase: 'call' | 'result';
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
}

export interface ToolLifecycleVerdict {
  decision?: 'deny' | 'ask';
  reason?: string;
  input?: Record<string, unknown>;
  result?: unknown;
  additionalContext?: string;
  /**
   * The hook failed (timeout, crash, transport) and the task policy on this point was
   * `skip-optimization`: the original tool result goes through untouched. Host-observable
   * degradation marker only; engines ignore it and never treat it as a decision.
   */
  degraded?: boolean;
}

export interface ToolLifecycleControl {
  enabled(sessionId: string, phase?: ToolLifecycleEvent['phase']): boolean;
  run(sessionId: string, event: ToolLifecycleEvent, signal?: AbortSignal): Promise<ToolLifecycleVerdict>;
}

/** Stop before copying oversized native JSON; use JSON's own scalar encoding. */
export function assertToolLifecycleBudget(value: unknown, limit = 1_048_576): void {
  let remaining = limit;
  const visit = (item: unknown): void => {
    if (remaining < 0) throw new Error('Tool hook exceeds the transport budget');
    if (typeof item === 'string') {
      if (item.length > remaining) throw new Error('Tool hook exceeds the transport budget');
      remaining -= JSON.stringify(item).length;
    } else if (Array.isArray(item)) {
      remaining -= 2 + Math.max(0, item.length - 1);
      for (const child of item) visit(child ?? null);
    } else if (item && typeof item === 'object') {
      remaining -= 2;
      let first = true;
      for (const key in item) if (Object.prototype.hasOwnProperty.call(item, key)) {
        const child = (item as Record<string, unknown>)[key];
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
        remaining -= (first ? 0 : 1) + JSON.stringify(key).length + 1;
        first = false;
        visit(child);
      }
    } else remaining -= JSON.stringify(item)?.length ?? 4;
    if (remaining < 0) throw new Error('Tool hook exceeds the transport budget');
  };
  visit(value);
}

/** Preview budget for one oversized tool result, shared by all its text blocks. */
export const TOOL_LIFECYCLE_PREVIEW_CHARS = 4_000;
/** Same value as the handler-side 1 MiB hook budget; a literal so the embedded copy stays standalone. */
export const TOOL_LIFECYCLE_PAYLOAD_LIMIT = 1_048_576;
/** Half of the Pi JSONL buffer (16 MiB): one hook frame above this cannot be sent at all. */
export const TOOL_LIFECYCLE_FRAME_LIMIT = 8_388_608;

/** Opaque handle for the original that stays in Host memory. */
export interface ToolLifecycleRetained {
  /** sha256(sessionId + NUL + toolUseId), first 16 hex chars. */
  token: string;
  /** JSON length of the original payload, same accounting as the transport budget. */
  chars: number;
}

export interface ToolLifecyclePluginPayload {
  /** Event copy plugins receive: same shape and block order, oversized text replaced by its preview. */
  data: unknown;
  /** Present only when the original was too large to hand over. */
  retained?: ToolLifecycleRetained;
  /** The text `retained` stands for, for the caller that has to keep it (Pi writes it beside the session). */
  keptText?: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Hand a plugin the part of a tool result it can use instead of failing the hook.
 *
 * Over budget the result is not dropped: the plugin gets a preview plus a
 * `retained` handle, and the host keeps the original for paginated readback
 * (`host.call('lifecycle', ...)`). Preview rule: one string built from the
 * retained text (the exact prefix a page read at offset 0 returns), then every
 * non-text block verbatim, so `isError` and `details` pass through unchanged.
 *
 * Above the transport frame limit the frame cannot be written at all, so the
 * hook still fails instead of silently shipping a truncated claim of full data.
 *
 * Kept free of module-scope references (defaults are literals, the hash is
 * injected) because its source is embedded into the Pi extension; see
 * `cindy-bridge-source.ts`. `assertToolLifecycleBudget` keeps its strict
 * semantics for every other caller.
 */
export function lifecyclePayloadForPlugin(
  data: unknown,
  limit = 1_048_576,
  sessionId = '',
  digestHex: (text: string) => string = sha256Hex,
  frameLimit = 8_388_608,
): ToolLifecyclePluginPayload {
  const chars = JSON.stringify(data)?.length ?? 0;
  if (chars > frameLimit) throw new Error('Tool result exceeds the transport frame budget');
  if (chars <= limit) return { data };
  const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  const result = record?.result;
  const resultRecord = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : null;
  const content = resultRecord && 'content' in resultRecord ? resultRecord.content : result;
  // One reader for both sides: the preview is the exact prefix of the text the host
  // will keep, so a page read at offset 0 repeats what the plugin already saw.
  const keptText = retainedToolResultText(content);
  const previewText = keptText.slice(0, 4_000);
  const extras: unknown[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') continue;
      extras.push(block);
    }
  }
  const previewContent: unknown = extras.length > 0 ? [{ type: 'text', text: previewText }, ...extras] : previewText;
  let preview: Record<string, unknown> | string = typeof data === 'string' ? previewText : {
    ...record,
    result: resultRecord && 'content' in resultRecord
      ? { ...resultRecord, content: previewContent }
      : previewContent,
  };
  // details is host-side metadata a folding plugin cannot use; it goes only when the
  // preview would still be over budget, never as a silent cut of the text itself.
  if (typeof preview !== 'string' && (JSON.stringify(preview)?.length ?? 0) > limit) {
    const boundedResult = preview.result as Record<string, unknown> | undefined;
    if (boundedResult && 'details' in boundedResult) {
      preview = { ...preview, result: { ...boundedResult, details: undefined } };
    }
    if ((JSON.stringify(preview)?.length ?? 0) > limit) throw new Error('Tool result exceeds the transport budget');
  }
  const toolCallId = typeof record?.toolCallId === 'string' ? record.toolCallId
    : typeof record?.toolUseId === 'string' ? record.toolUseId : '';
  return {
    data: preview,
    retained: { token: digestHex(sessionId + '\u0000' + toolCallId).slice(0, 16), chars: keptText.length },
    keptText,
  };
}

/**
 * Original text the host keeps for paginated readback: the result's text blocks
 * in order (string content as-is, anything else as JSON). Same reading order the
 * preview shows, so offsets line up with what the plugin already saw.
 */
export function retainedToolResultText(result: unknown): string {
  const record = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : null;
  const content = record && 'content' in record ? record.content : result;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const texts = content
      .map(block => block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text : null)
      .filter((text): text is string => text !== null);
    if (texts.length > 0) return texts.join('\n');
  }
  try { return JSON.stringify(content) ?? ''; } catch { return ''; }
}

/** Reject unsupported transformations instead of silently claiming they applied. */
export function assertToolLifecycleVerdict(event: ToolLifecycleEvent, verdict: ToolLifecycleVerdict): void {
  if (event.phase === 'call' && 'result' in verdict || event.phase === 'result' && ('input' in verdict || verdict.decision === 'ask')) {
    throw new Error('Tool hook action is unavailable in this phase');
  }
  if (event.engine === 'claude-code' && 'input' in verdict) throw new Error('Claude plugin hooks do not rewrite tool input');
  if (event.engine === 'pi' && (verdict.decision === 'ask' || verdict.additionalContext !== undefined)) {
    throw new Error('Pi tool hooks do not support ask or additionalContext');
  }
  if (event.engine === 'claude-code' && event.isError && 'result' in verdict) throw new Error('Claude PostToolUseFailure cannot replace a result');
  if (event.engine === 'pi' && 'result' in verdict) {
    const result = verdict.result as Record<string, unknown> | null;
    if (!result || typeof result !== 'object' || Array.isArray(result)
      || result.content !== undefined && !Array.isArray(result.content)
      || result.isError !== undefined && typeof result.isError !== 'boolean') throw new Error('Invalid Pi tool_result replacement');
  }
}
