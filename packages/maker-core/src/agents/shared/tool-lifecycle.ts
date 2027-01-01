import { createHash, randomUUID } from 'node:crypto';

export interface ToolLifecycleEvent {
  engine: 'claude-code' | 'codex' | 'pi';
  phase: 'call' | 'result';
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  retained?: { token: string; chars: number };
}

export interface ToolLifecycleVerdict {
  decision?: 'deny' | 'ask';
  reason?: string;
  input?: Record<string, unknown>;
  result?: unknown;
  additionalContext?: string;
  degraded?: boolean;
}

const TOOL_RESULT_REWRITE: Readonly<Record<ToolLifecycleEvent['engine'], 'patch' | 'replace' | false>> = {
  'pi': 'patch',
  'claude-code': 'replace',
  codex: false,
};

export function canRewriteToolResult(engine: ToolLifecycleEvent['engine']): boolean {
  return TOOL_RESULT_REWRITE[engine] !== false;
}

export function toolResultReplacementMode(
  engine: ToolLifecycleEvent['engine'],
): 'patch' | 'replace' {
  return TOOL_RESULT_REWRITE[engine] === 'replace' ? 'replace' : 'patch';
}

export function mergeToolResult(base: unknown, patch: unknown, mode: 'patch' | 'replace' = 'patch'): unknown {
  if (mode === 'replace') return patch;
  const plain = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  if (!plain(patch) || !plain(base)) return patch;
  return { ...base, ...patch };
}

export interface ToolResultLengthFilter {
  minChars?: number;
  maxChars?: number;
}

export function parseToolResultLengthFilter(raw: string | undefined): ToolResultLengthFilter | undefined {
  if (!raw) return undefined;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'minChars' && key !== 'maxChars') return undefined;
  }
  const { minChars, maxChars } = record;
  if (minChars === undefined && maxChars === undefined) return undefined;
  if (minChars !== undefined && (typeof minChars !== 'number' || !Number.isSafeInteger(minChars) || minChars < 0)) return undefined;
  if (maxChars !== undefined && (typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars < 0)) return undefined;
  if (minChars !== undefined && maxChars !== undefined && minChars > maxChars) return undefined;
  return {
    ...(minChars !== undefined ? { minChars } : {}),
    ...(maxChars !== undefined ? { maxChars } : {}),
  };
}

export function toolResultTextLength(engine: ToolLifecycleEvent['engine'], result: unknown): number | undefined {
  if (typeof result === 'string') return result.length;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const record = result as Record<string, unknown>;
  const textBlocksLength = (content: unknown): number | undefined => {
    if (typeof content === 'string') return content.length;
    if (!Array.isArray(content)) return undefined;
    let total = 0;
    for (let i = 0; i < content.length; i += 1) {
      const block = content[i];
      if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'text'
        || typeof (block as { text?: unknown }).text !== 'string') return undefined;
      total += (block as { text: string }).text.length;
      if (i > 0) total += 1;
    }
    return total;
  };
  if (engine === 'pi') {
    return 'content' in record ? textBlocksLength(record.content) : undefined;
  }
  if (engine === 'claude-code') {
    if (record.isImage === true) return undefined;
    if (typeof record.stdout === 'string' && typeof record.stderr === 'string') {
      if (record.stderr.length > 0) return undefined;
      for (const key in record) {
        if (Object.prototype.hasOwnProperty.call(record, key)
          && key !== 'stdout' && key !== 'stderr' && key !== 'interrupted'
          && key !== 'isImage' && key !== 'returnCodeInterpretation' && key !== 'noOutputExpected') {
          return undefined;
        }
      }
      return record.stdout.length;
    }
    if ('content' in record) {
      for (const key in record) {
        if (Object.prototype.hasOwnProperty.call(record, key)
          && key !== 'content' && key !== 'isError' && key !== 'is_error' && key !== 'details') {
          return undefined;
        }
      }
      return textBlocksLength(record.content);
    }
  }
  return undefined;
}

export function toolResultLengthMatches(
  length: number | undefined,
  filter: ToolResultLengthFilter | undefined,
): boolean {
  if (!filter || length === undefined) return true;
  if (filter.minChars !== undefined && length < filter.minChars) return false;
  if (filter.maxChars !== undefined && length > filter.maxChars) return false;
  return true;
}

export interface ToolLifecycleControl {
  enabled(sessionId: string, phase?: ToolLifecycleEvent['phase']): boolean;
  resultFilter?(sessionId: string): ToolResultLengthFilter | undefined;
  run(sessionId: string, event: ToolLifecycleEvent, signal?: AbortSignal): Promise<ToolLifecycleVerdict>;
}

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

export const TOOL_LIFECYCLE_PREVIEW_CHARS = 4_000;
export const TOOL_LIFECYCLE_PAYLOAD_LIMIT = 1_048_576;
export const TOOL_LIFECYCLE_FRAME_LIMIT = 8_388_608;
export const MODEL_REQUEST_PAYLOAD_LIMIT = 4_194_304;
export const MODEL_REQUEST_USAGE = Symbol('cindy.model-request-usage');
export const MODEL_REQUEST_SOURCE = Symbol('cindy.model-request-source');
export const MODEL_SUBAGENT_USAGE = Symbol('cindy.model-subagent-usage');
export const CLAUDE_SUBAGENT_PROMPT_ESTIMATE = Symbol('cindy.claude-subagent-prompt-estimate');
export interface ClaudeSubagentPromptEstimate {
  requestCoverageConfirmed?: true;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  cacheCreate1hTokens: number;
}
export interface SubagentUsageOrigin {
  childId: string;
  includedInTurnTotal?: boolean;
}
export type ModelRequestSource =
  | { agent: 'codex'; threadId: string; turnId: string }
  | { agent: 'claude-code'; messageId: string };

export function createModelRequestIdentity() {
  return { requestId: randomUUID(), requestStartedAt: Date.now() };
}

export type ModelRequestIdentity = ReturnType<typeof createModelRequestIdentity>;

export interface ToolLifecycleRetained {
  token: string;
  chars: number;
}

export interface ToolLifecyclePluginPayload {
  data: unknown;
  retained?: ToolLifecycleRetained;
  keptText?: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function lifecyclePayloadForPlugin(
  data: unknown,
  limit = 1_048_576,
  sessionId = '',
  digestHex: (text: string) => string = sha256Hex,
  frameLimit = 8_388_608,
  tokenSeed = '',
): ToolLifecyclePluginPayload {
  const chars = JSON.stringify(data)?.length ?? 0;
  if (chars <= limit) return { data };
  const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  const result = record?.result;
  const resultRecord = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : null;
  const content = resultRecord && 'content' in resultRecord ? resultRecord.content : result;
  const keptText = retainedToolResultText(content);
  const previewText = keptText.slice(0, 4_000);
  const extras: unknown[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') continue;
      extras.push(block);
    }
  }
  const previewContent: unknown = Array.isArray(content) || extras.length > 0
    ? [{ type: 'text', text: previewText }, ...extras]
    : previewText;
  let preview: Record<string, unknown> | string = typeof data === 'string' ? previewText : {
    ...record,
    result: resultRecord && 'content' in resultRecord
      ? { ...resultRecord, content: previewContent }
      : previewContent,
  };
  if (typeof preview !== 'string' && (JSON.stringify(preview)?.length ?? 0) > limit) {
    const boundedResult = preview.result as Record<string, unknown> | undefined;
    if (boundedResult && 'details' in boundedResult) {
      preview = { ...preview, result: { ...boundedResult, details: undefined } };
    }
    const trimmedInput = shrinkLongestString(preview.input, 4_000);
    if (trimmedInput) preview = { ...preview, input: trimmedInput };
    if ((JSON.stringify(preview)?.length ?? 0) > limit) throw new Error('Tool result exceeds the transport budget');
  }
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

export function assertToolLifecycleVerdict(
  event: ToolLifecycleEvent,
  verdict: ToolLifecycleVerdict,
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
    if (event.retained && result.content === undefined && context.bodyReplaced !== true) {
      throw new Error('Previewed tool result was rewritten without content');
    }
  }
}
