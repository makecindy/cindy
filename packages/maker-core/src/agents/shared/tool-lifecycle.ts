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
  /**
   * The result was previewed for the plugin: `result` carries a 4 000-char prefix and the
   * original sits in a file behind this handle. A rewrite from that preview has to carry
   * its own `content`, because the host cannot restore what it never held.
   */
  retained?: { token: string; chars: number };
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

/**
 * Which harnesses can replace what the model sees for an already-run tool, and how.
 * One table, three consumers (validation, host merge, body-replaced tracking), so the
 * policy cannot drift: `patch` layers onto the body the harness already holds, `replace`
 * swaps the whole output, and engines without the capability reject the field.
 */
const TOOL_RESULT_REWRITE: Readonly<Record<ToolLifecycleEvent['engine'], 'patch' | 'replace' | false>> = {
  'pi': 'patch',
  // Claude PostToolUse returns updatedToolOutput, which replaces the result before it
  // reaches the model (claude-agent-sdk sdk.d.ts `PostToolUseHookSpecificOutput`).
  'claude-code': 'replace',
  codex: false,
};

export function canRewriteToolResult(engine: ToolLifecycleEvent['engine']): boolean {
  return TOOL_RESULT_REWRITE[engine] !== false;
}

/** `patch` keeps fields the plugin did not return; `replace` drops them wholesale. */
export function toolResultReplacementMode(
  engine: ToolLifecycleEvent['engine'],
): 'patch' | 'replace' {
  return TOOL_RESULT_REWRITE[engine] === 'replace' ? 'replace' : 'patch';
}

/** Pi patches the body it already has; Claude replaces the tool output wholesale. */
export function mergeToolResult(base: unknown, patch: unknown, mode: 'patch' | 'replace' = 'patch'): unknown {
  if (mode === 'replace') return patch;
  const plain = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  if (!plain(patch) || !plain(base)) return patch;
  return { ...base, ...patch };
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
/**
 * Upper frame ceiling for `will-model-request` (`phase: 'payload'`) after compaction.
 * Compaction still triggers above 1 MiB so oversized strings become retained handles,
 * while 4 MiB keeps extreme many-short-message histories inside Pi's 16 MiB double-encoded
 * JSONL buffer and Node worker stdio line ceiling.
 */
export const MODEL_REQUEST_PAYLOAD_LIMIT = 4_194_304;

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
 * non-text block verbatim, so `isError` and `details` pass through unchanged, and
 * a block array stays a block array.
 *
 * The size limits apply to the frame this function returns, never to the original:
 * a 60 M-char result still folds when its preview fits. Only a preview that itself
 * cannot be sent fails the hook, because then nothing usable reaches the plugin.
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
  /**
   * Random per-call salt. A token addresses kept bytes, so it must not be derivable from
   * values another plugin can read (session id + tool-call id): guessability is the whole
   * capability to page someone else's original.
   */
  tokenSeed = '',
): ToolLifecyclePluginPayload {
  const chars = JSON.stringify(data)?.length ?? 0;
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
  // Keep the representation: a plugin reading `content` as blocks must not suddenly get a string.
  const previewContent: unknown = Array.isArray(content) || extras.length > 0
    ? [{ type: 'text', text: previewText }, ...extras]
    : previewText;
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
    // The frame carries the whole round-trip: a tiny result with a huge `input` (a Write of a big
    // file answers `"ok"`) still has to fit. Same rule as a result: preview the longest string,
    // keep every other field and the record shape.
    const trimmedInput = shrinkLongestString(preview.input, 4_000);
    if (trimmedInput) preview = { ...preview, input: trimmedInput };
    if ((JSON.stringify(preview)?.length ?? 0) > limit) throw new Error('Tool result exceeds the transport budget');
  }
  // The frame that goes out is the preview, so that is what the transport has to carry.
  if ((typeof preview === 'string' ? preview.length : JSON.stringify(preview)?.length ?? 0) > frameLimit) {
    throw new Error('Tool result preview exceeds the transport frame budget');
  }
  const toolCallId = typeof record?.toolCallId === 'string' ? record.toolCallId
    : typeof record?.toolUseId === 'string' ? record.toolUseId : '';
  return {
    data: preview,
    retained: { token: digestHex(sessionId + '\u0000' + toolCallId + '\u0000' + tokenSeed).slice(0, 16), chars: keptText.length },
    keptText,
  };
}

/**
 * Replace the longest string field of a record with a preview of it, keeping every key.
 * `null` when there is no string long enough to matter (nothing worth shrinking).
 */
export function shrinkLongestString(value: unknown, keep: number): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  let key: string | undefined;
  let text = '';
  for (const [name, field] of Object.entries(record)) {
    if (typeof field === 'string' && field.length > text.length) {
      key = name;
      text = field;
    }
  }
  if (!key || text.length <= keep) return null;
  return { ...record, [key]: text.slice(0, keep) };
}

/**
 * Sentinel prefix for large string values externalized from an oversized `will-model-request`
 * payload so the request fits inside the plugin pipe frame budget while keeping untouched
 * messages byte-for-byte restorable before dispatch.
 */
export const MODEL_REQUEST_RETAINED_PREFIX = '__cindy_retained__:';

export interface ModelRequestRetainedItem {
  token: string;
  chars: number;
  preview: string;
}

export interface CompactedModelRequest {
  request: Record<string, unknown>;
  retained?: ModelRequestRetainedItem[];
  keptTexts: Map<string, string>;
}

/**
 * Compact an oversized model request payload so it fits within `limit` without dropping
 * message structure. Compaction triggers once the request exceeds `min(limit, 1 MiB)` so
 * large strings become `__cindy_retained__:<token>` placeholders backed by Host custody:
 * pass 1 keeps 2 000-char previews (> 4 000 chars), pass 2 keeps 256-char previews (> 512),
 * and pass 3 emits zero-preview placeholders (> 256) up to `limit` (4 MiB by default).
 * Duplicate strings share one token within a pass; deterministic callers get stable
 * cross-request tokens. Untouched placeholders are rehydrated byte-for-byte by
 * `rehydrateModelRequestPayload` after plugins finish.
 *
 * Kept free of module-scope imports so its source can be embedded in `cindy-bridge-source.ts`.
 */
export function compactModelRequestForPlugin(
  request: Record<string, unknown>,
  makeToken: (text: string, disambiguator?: number) => string,
  limit = 4_194_304,
): CompactedModelRequest {
  const compactTrigger = Math.min(limit, 1_048_576);
  const initialChars = JSON.stringify(request)?.length ?? 0;
  if (initialChars <= compactTrigger) return { request, keptTexts: new Map() };

  const prefix = '__cindy_retained__:';
  const passes = [
    { threshold: 4_000, previewChars: 2_000, totalPreviewBudget: 196_608, targetLimit: compactTrigger },
    { threshold: 512, previewChars: 256, totalPreviewBudget: 65_536, targetLimit: compactTrigger },
    { threshold: 256, previewChars: 0, totalPreviewBudget: 0, targetLimit: limit },
  ];

  for (const pass of passes) {
    const keptTexts = new Map<string, string>();
    const retained: ModelRequestRetainedItem[] = [];
    let previewRemaining = pass.totalPreviewBudget;

    const visit = (node: unknown): unknown => {
      if (typeof node === 'string') {
        if (node.length <= pass.threshold) return node;
        let disambiguator = 0;
        let token = makeToken(node, disambiguator);
        while (keptTexts.has(token) && keptTexts.get(token) !== node) {
          disambiguator += 1;
          token = makeToken(node, disambiguator);
        }
        if (!keptTexts.has(token)) {
          keptTexts.set(token, node);
          const take = Math.min(pass.previewChars, previewRemaining);
          const preview = take > 0 ? node.slice(0, take) : '';
          previewRemaining = Math.max(0, previewRemaining - preview.length);
          retained.push({ token, chars: node.length, preview });
        }
        return prefix + token;
      }
      if (Array.isArray(node)) {
        const out = new Array(node.length);
        for (let i = 0; i < node.length; i++) out[i] = visit(node[i]);
        return out;
      }
      if (node && typeof node === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          out[k] = visit(v);
        }
        return out;
      }
      return node;
    };

    const compacted = visit(request) as Record<string, unknown>;
    const frameChars = JSON.stringify({ request: compacted, retained })?.length ?? 0;
    if (frameChars <= pass.targetLimit) {
      return { request: compacted, ...(retained.length ? { retained } : {}), keptTexts };
    }
  }

  throw new Error('Model request exceeds the transport budget');
}

/**
 * Restore `__cindy_retained__:<token>` string placeholders that survived plugin transforms
 * back to the exact original strings minted for THIS request. Unknown tokens are left as
 * literal strings so plugins can never resolve tokens belonging to another request/session.
 *
 * Kept free of module-scope imports so its source can be embedded in `cindy-bridge-source.ts`.
 */
export function rehydrateModelRequestPayload(
  value: unknown,
  resolveToken: (token: string) => string | undefined,
): unknown {
  const prefix = '__cindy_retained__:';
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      if (node.length === prefix.length + 16 && node.startsWith(prefix)) {
        const token = node.slice(prefix.length);
        if (/^[0-9a-f]{16}$/.test(token)) {
          const original = resolveToken(token);
          if (original !== undefined) return original;
        }
      }
      return node;
    }
    if (Array.isArray(node)) {
      let changed = false;
      const out = new Array(node.length);
      for (let i = 0; i < node.length; i++) {
        const next = visit(node[i]);
        if (next !== node[i]) changed = true;
        out[i] = next;
      }
      return changed ? out : node;
    }
    if (node && typeof node === 'object') {
      let changed = false;
      const entries = Object.entries(node as Record<string, unknown>);
      const out: Record<string, unknown> = {};
      for (const [k, v] of entries) {
        const next = visit(v);
        if (next !== v) changed = true;
        out[k] = next;
      }
      return changed ? out : node;
    }
    return node;
  };
  return visit(value);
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
export function assertToolLifecycleVerdict(
  event: ToolLifecycleEvent,
  verdict: ToolLifecycleVerdict,
  /**
   * State the verdict applies to. `bodyReplaced` is the chain's own record that an
   * earlier plugin already supplied `content`; `result` is the body it applies to.
   */
  context: { result?: unknown; bodyReplaced?: boolean } = {},
): void {
  if (event.phase === 'call' && 'result' in verdict || event.phase === 'result' && ('input' in verdict || verdict.decision === 'ask')) {
    throw new Error('Tool hook action is unavailable in this phase');
  }
  if (event.engine === 'claude-code' && 'input' in verdict) throw new Error('Claude plugin hooks do not rewrite tool input');
  if (event.engine === 'pi' && (verdict.decision === 'ask' || verdict.additionalContext !== undefined)) {
    throw new Error('Pi tool hooks do not support ask or additionalContext');
  }
  if (event.engine === 'claude-code' && event.isError && 'result' in verdict) throw new Error('Claude PostToolUseFailure cannot replace a result');
  if ('result' in verdict && !canRewriteToolResult(event.engine)) {
    throw new Error(`${event.engine} cannot replace a tool result`);
  }
  // Claude ignores a non-object updatedToolOutput and keeps the original result, so a
  // string or array would be a silent no-op: reject it instead of pretending it applied.
  if (event.engine === 'claude-code' && 'result' in verdict) {
    const replaced = verdict.result;
    if (!replaced || typeof replaced !== 'object' || Array.isArray(replaced)) {
      throw new Error('Claude plugin hooks replace a tool result with the native tool output object');
    }
  }
  if ('result' in verdict && event.engine !== 'claude-code') {
    const result = verdict.result as Record<string, unknown> | null;
    if (!result || typeof result !== 'object' || Array.isArray(result)
      || result.content !== undefined && !Array.isArray(result.content)
      || result.isError !== undefined && typeof result.isError !== 'boolean') throw new Error('Invalid Pi tool_result replacement');
    // A previewed result stands for text the host never held: a rewrite that leaves
    // `content` out would replace a 10 MB body with the 4 000-char preview. Only the
    // chain knows whether an earlier plugin already replaced that body (state, not the
    // text's shape), so ask it instead of re-reading the string.
    if (event.retained && result.content === undefined && context.bodyReplaced !== true) {
      throw new Error('Previewed tool result was rewritten without content');
    }
  }
}
