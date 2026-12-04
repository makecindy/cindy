/**
 * Host MCP tool-result backfill helpers for ACP and cross-harness engines.
 *
 * External agent harnesses can omit `content`/`rawOutput` on `tool_call_update`
 * (e.g. Antigravity CLI `agy acp` on short MCP outputs) OR wrap/truncate large
 * MCP responses into non-JSON prose / file-spillover notices (e.g. Antigravity's
 * truncation preview, Claude Code's `<persisted-output>`, Codex's token
 * truncation), destroying Host-injected presentation tokens (`xdt_card_id`,
 * `xdt_anchor_card_id`, `xdt_card_turn_end`, `xdt_media_produced`, etc.).
 *
 * This module is the single source of truth shared by `codexHttpBridge` (recording
 * Host MCP `tools/call` receipts), `AcpUpdateTranslator` (local ACP recovery),
 * `startRemote` (device-hosted ACP recovery), and `hostMcpPresentationStore`
 * (cross-engine recovery for Codex / Claude Code / Pi).
 */

import { isProcessMediaUrl, type NativeToolMedia } from '@cindy/maker-shared/tool-process-media';
import { projectToolResultPresentation } from '@cindy/maker-shared/tool-result-compaction';
import type { AgentEvent } from '../../types/events.js';
import type {
  McpToolResultQuery,
  McpToolResultReceipt,
  TakeMcpToolResult,
} from '../base-agent.js';

export const ACP_MCP_RECEIPT_MAX_TEXT_CHARS = 200_000;
const DEFAULT_MAX_RECEIPTS = 64;
const DEFAULT_RECEIPT_TTL_MS = 5 * 60 * 1000;
const MAX_TRACKED_REMOTE_TOOLS = 512;
const MAX_RECEIPT_PROCESS_MEDIA_ITEMS = 8;
const MAX_RECEIPT_PROCESS_MEDIA_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_BUCKET_MEDIA_BYTES = 16 * 1024 * 1024;

const HOST_PRESENTATION_CARD_ID_KEYS = ['xdt_card_id', 'xdt_anchor_card_id'] as const;
const HOST_PRESENTATION_BOOLEAN_KEYS = [
  'xdt_card_turn_end',
  '_xdt_render_image',
  'xdt_images_in_card',
  'xdt_audio_in_card',
] as const;
const HOST_PRESENTATION_STRING_KEYS = [
  'xdt_image_url',
  'xdt_video_url',
  'xdt_audio_url',
] as const;
const HOST_PRESENTATION_ARRAY_KEYS = [
  'xdt_image_urls',
  'xdt_video_urls',
  'xdt_audio_urls',
  'xdt_audio_tracks',
  '_xdt_audio_tracks',
  'xdt_media_produced',
  '_xdt_model_files',
] as const;
const HOST_PRESENTATION_TOKEN_RE =
  /xdt_(?:card_id|anchor_card_id|card_turn_end|image_url|video_url|audio_url|image_urls|video_urls|audio_urls|audio_tracks|media_produced|images_in_card|audio_in_card)|_xdt_(?:render_image|audio_tracks|model_files|actions)/;

export interface ParsedAcpMcpToolName {
  serverName: string;
  toolName: string;
}

export interface RecordedMcpToolResult {
  serverName: string;
  toolName: string;
  input?: unknown;
  fullText: string;
  isError: boolean;
  processMedia?: NativeToolMedia[];
}

export interface McpToolResultBucket {
  record(entry: RecordedMcpToolResult): void;
  take: TakeMcpToolResult;
  clear(): void;
  size(): number;
}

export interface CreateMcpToolResultBucketOptions {
  maxEntries?: number;
  ttlMs?: number;
  maxTextChars?: number;
  maxTotalMediaBytes?: number;
  now?: () => number;
  exactInputOnly?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parsePresentationJsonEnvelope(
  text: string,
): { outer: Record<string, unknown>; merged: Record<string, unknown> } | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainRecord(parsed)) return null;
    return { outer: parsed, merged: projectToolResultPresentation(parsed) };
  } catch {
    return null;
  }
}

/**
 * Extracts Host presentation tokens (card pairing, turn-end placement, media
 * references, and suppression flags) from a structured JSON tool result.
 * Returns `null` when `text` is not a valid JSON object or carries no tokens.
 */
export function extractHostPresentationTokens(text: string): Record<string, unknown> | null {
  if (typeof text !== 'string' || !HOST_PRESENTATION_TOKEN_RE.test(text)) return null;
  const parsed = parsePresentationJsonEnvelope(text);
  if (!parsed) return null;
  const { merged } = parsed;
  const tokens: Record<string, unknown> = {};
  for (const key of HOST_PRESENTATION_BOOLEAN_KEYS) {
    if (typeof merged[key] === 'boolean') tokens[key] = merged[key];
  }
  for (const key of HOST_PRESENTATION_CARD_ID_KEYS) {
    const value = merged[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 128) tokens[key] = value;
  }
  for (const key of HOST_PRESENTATION_STRING_KEYS) {
    const value = merged[key];
    if (typeof value === 'string' && value.length > 0) tokens[key] = value;
  }
  for (const key of HOST_PRESENTATION_ARRAY_KEYS) {
    const value = merged[key];
    if (Array.isArray(value) && value.length > 0) tokens[key] = value;
  }
  const actions = merged._xdt_actions;
  if (isPlainRecord(actions) && typeof actions.provider === 'string' &&
      typeof actions.jobId === 'string' && Array.isArray(actions.buttons) && actions.buttons.length > 0) {
    tokens._xdt_actions = actions;
  }
  return Object.keys(tokens).length > 0 ? tokens : null;
}

/** Fast check for whether a tool result JSON carries Host presentation tokens. */
export function hasHostPresentationTokens(text: string): boolean {
  return extractHostPresentationTokens(text) !== null;
}

/**
 * Returns `true` when `candidateText` preserves every Host presentation token
 * carried by `authoritativeText` (or when `authoritativeText` carries none).
 *
 * Engine-agnostic: catches Antigravity truncation notices, Claude Code
 * `<persisted-output>` wrappers, Codex token truncations, and any future
 * harness that mangles JSON or drops presentation fields without hardcoding
 * engine-specific wording.
 */
export function preservesHostPresentationTokens(
  candidateText: string,
  authoritativeText: string,
): boolean {
  const expected = extractHostPresentationTokens(authoritativeText);
  if (!expected) return true;
  const actual = extractHostPresentationTokens(candidateText);
  if (!actual) return false;
  for (const [key, expectedValue] of Object.entries(expected)) {
    const actualValue = actual[key];
    if (typeof expectedValue === 'boolean') {
      if (actualValue !== expectedValue) return false;
    } else if (typeof expectedValue === 'string') {
      if (typeof actualValue !== 'string' || actualValue.length === 0) return false;
    } else if (Array.isArray(expectedValue)) {
      if (!Array.isArray(actualValue) || actualValue.length < expectedValue.length) return false;
    } else if (key === '_xdt_actions') {
      if (!actualValue || canonicalizeJson(actualValue) !== canonicalizeJson(expectedValue)) return false;
    }
  }
  return true;
}

/**
 * Decides whether a Host MCP receipt should replace the engine's reported
 * `tool_result` text:
 * - Interrupted calls preserve the interruption; failed calls only backfill
 *   when the engine omitted the error text and the Host also reports an error.
 * - Empty successful engine outputs backfill from the Host receipt.
 * - Non-empty outputs that broke JSON or dropped Host presentation tokens
 *   recover from the authoritative Host receipt.
 * - Intact non-empty outputs (including native JSON carrying its own tokens or
 *   plain responses with no presentation tokens) pass through unchanged.
 */
export function shouldUseHostMcpReceipt(
  engineText: string,
  receipt: McpToolResultReceipt,
  status: 'done' | 'failed' | 'interrupted' = 'done',
): boolean {
  if (status === 'interrupted') return false;
  if (status === 'failed') return engineText.length === 0 && receipt.isError;
  if (engineText.length === 0) return true;
  return !preservesHostPresentationTokens(engineText, receipt.fullText);
}

/**
 * Decides whether Host MCP `processMedia` (native image/video content blocks)
 * should be attached to an ACP `tool_result_full` whose engine output omitted
 * or offloaded media blocks (for example Antigravity replacing MCP images with
 * `[Resource offloaded to file:///...]`).
 */
export function shouldAttachHostMcpProcessMedia(
  existingMediaCount: number,
  receipt: McpToolResultReceipt,
  status: 'done' | 'failed' | 'interrupted' = 'done',
): boolean {
  if (existingMediaCount > 0 || !receipt.processMedia?.length) return false;
  if (status === 'interrupted') return false;
  if (status === 'failed') return receipt.isError;
  return true;
}

/**
 * Clips tool output to `maxChars` without destroying JSON or dropping Host
 * presentation tokens when the payload exceeds the receipt buffer limit.
 */
export function clipMcpToolResultText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tokens = extractHostPresentationTokens(text);
  if (tokens) {
    const parsed = parsePresentationJsonEnvelope(text);
    const compacted: Record<string, unknown> = {};
    const fits = (): boolean => JSON.stringify(compacted).length <= maxChars;
    const trySet = (key: string, value: unknown): boolean => {
      compacted[key] = value;
      if (fits()) return true;
      delete compacted[key];
      return false;
    };
    // Priority: booleans & card IDs first, then single media URLs, then arrays.
    for (const key of HOST_PRESENTATION_BOOLEAN_KEYS) {
      if (key in tokens) trySet(key, tokens[key]);
    }
    for (const key of HOST_PRESENTATION_CARD_ID_KEYS) {
      if (key in tokens) trySet(key, tokens[key]);
    }
    for (const key of HOST_PRESENTATION_STRING_KEYS) {
      if (key in tokens) trySet(key, tokens[key]);
    }
    for (const key of HOST_PRESENTATION_ARRAY_KEYS) {
      const value = tokens[key];
      if (!Array.isArray(value)) continue;
      if (!trySet(key, value)) {
        const kept: unknown[] = [];
        for (const item of value) {
          kept.push(item);
          compacted[key] = kept;
          if (!fits()) {
            kept.pop();
            break;
          }
        }
        if (kept.length > 0) compacted[key] = kept;
        else delete compacted[key];
      }
    }
    if ('_xdt_actions' in tokens) trySet('_xdt_actions', tokens._xdt_actions);
    if (parsed && typeof parsed.outer.ok === 'boolean') trySet('ok', parsed.outer.ok);
    trySet('truncated', true);
    if (Object.keys(compacted).some((k) => k !== 'ok' && k !== 'truncated')) {
      const baseLen = JSON.stringify({ ...compacted, preview: '' }).length;
      if (baseLen <= maxChars) {
        const previewBudget = Math.min(2048, Math.floor((maxChars - baseLen) / 6));
        if (previewBudget > 0) {
          trySet('preview', text.slice(0, previewBudget));
        }
      }
      const serialized = JSON.stringify(compacted);
      if (serialized.length <= maxChars) return serialized;
    }
  }
  return `${text.slice(0, maxChars)}\n…`;
}

/**
 * Parses an ACP tool display/wire name into `{ serverName, toolName }`.
 *
 * Supports:
 * - `mcp__<server>__<tool>` (Cindy / Claude / normalized Antigravity MCP format)
 * - `mcp:<server>:<tool>`
 * - `mcp_<sanitizedServer>_<tool>` when `serverNames` is provided (un-normalized ACP agents)
 * - `<sanitizedServer>___<tool>` when `serverNames` is provided
 */
export function parseAcpMcpToolName(
  rawName: string,
  serverNames?: readonly string[],
): ParsedAcpMcpToolName | null {
  if (typeof rawName !== 'string' || rawName.length === 0) return null;
  const sortedServers = serverNames?.length
    ? [...new Set(serverNames.filter((s) => typeof s === 'string' && s.length > 0))]
        .sort((a, b) => b.length - a.length)
    : [];

  if (rawName.startsWith('mcp__')) {
    const rest = rawName.slice(5);
    for (const server of sortedServers) {
      const prefix = `${server}__`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        return { serverName: server, toolName: rest.slice(prefix.length) };
      }
    }
    const sep = rest.indexOf('__');
    if (sep > 0 && sep + 2 < rest.length) {
      return { serverName: rest.slice(0, sep), toolName: rest.slice(sep + 2) };
    }
    return null;
  }

  if (rawName.startsWith('mcp:')) {
    const rest = rawName.slice(4);
    for (const server of sortedServers) {
      const prefix = `${server}:`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        return { serverName: server, toolName: rest.slice(prefix.length) };
      }
    }
    const sep = rest.indexOf(':');
    if (sep > 0 && sep + 1 < rest.length) {
      return { serverName: rest.slice(0, sep), toolName: rest.slice(sep + 1) };
    }
    return null;
  }

  if (rawName.startsWith('mcp_') && sortedServers.length > 0) {
    for (const server of sortedServers) {
      const prefix = `mcp_${server.replace(/[^A-Za-z0-9_]/g, '_')}_`;
      if (rawName.startsWith(prefix) && rawName.length > prefix.length) {
        return { serverName: server, toolName: rawName.slice(prefix.length) };
      }
    }
  }

  // Match only a mounted server. Long names truncated with a hash cannot be
  // recovered from the wire name and are intentionally not supported here.
  for (const server of sortedServers) {
    const prefix = `${server.replace(/[^A-Za-z0-9_-]/g, '_')}___`;
    if (rawName.startsWith(prefix) && rawName.length > prefix.length) {
      return { serverName: server, toolName: rawName.slice(prefix.length) };
    }
  }

  return null;
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => (item === undefined ? null : canonicalizeValue(item, seen)));
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(record).sort()) {
      const prop = record[key];
      if (prop === undefined) continue;
      sorted[key] = canonicalizeValue(prop, seen);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

/**
 * Produces a stable JSON key for matching an ACP `tool_use` input against the
 * HTTP MCP `tools/call` arguments.
 *
 * Strips Antigravity's injected top-level `toolSummary` field (which `agy-mcp.js`
 * strips from ACP `rawInput` while `agy` still sends it over HTTP MCP) and
 * normalizes `undefined`/`null` to `{}`.
 */
export function canonicalizeMcpToolInput(value: unknown): string {
  let root: unknown = value;
  if (root === undefined || root === null) {
    root = {};
  } else if (isPlainRecord(root) && 'toolSummary' in root) {
    const { toolSummary: _summary, ...rest } = root;
    root = rest;
  }
  return canonicalizeJson(root);
}

function canonicalizeJson(value: unknown): string {
  try {
    return JSON.stringify(canonicalizeValue(value, new WeakSet())) ?? '';
  } catch {
    return '';
  }
}

/**
 * Extracts a secondary routing key for gateway tools (`ghost_call`, `call_tool`,
 * `run_tool`, `describe_tool`, `ghost_info`, `ghost_manual`) so minor argument
 * normalization drift still matches safely without cross-matching different targets.
 */
function secondaryTargetKey(toolName: string, input: unknown): string | null {
  if (!isPlainRecord(input)) return null;
  if (toolName === 'ghost_call') {
    const ghostId = typeof input.ghost_id === 'string' ? input.ghost_id : '';
    const innerTool = typeof input.tool === 'string' ? input.tool : '';
    if (!ghostId || !innerTool) return null;
    const ns = input.namespace === null
      ? 'null'
      : typeof input.namespace === 'string'
        ? `s:${input.namespace}`
        : '';
    return `ghost_call:${ghostId}:${ns}:${innerTool}`;
  }
  if (toolName === 'ghost_info' || toolName === 'ghost_manual') {
    const ghostId = typeof input.ghost_id === 'string' ? input.ghost_id : '';
    return ghostId ? `${toolName}:${ghostId}` : null;
  }
  if (toolName === 'call_tool' || toolName === 'run_tool' || toolName === 'describe_tool') {
    const innerName = typeof input.name === 'string' ? input.name : '';
    return innerName ? `${toolName}:${innerName}` : null;
  }
  return null;
}

export function isPortableAcpToolMedia(item: unknown): item is NativeToolMedia {
  if (!isPlainRecord(item) || (item.kind !== 'image' && item.kind !== 'video') || item.path != null) return false;
  if (item.data != null && typeof item.data !== 'string') return false;
  if (item.url != null) {
    return typeof item.url === 'string' && (
      isProcessMediaUrl(item.url) || /^data:(?:image|video)\/[a-zA-Z0-9.+-]+;base64,/.test(item.url)
    );
  }
  return typeof item.data === 'string' && item.data.length > 0;
}

function measureNativeToolMediaBytes(item: NativeToolMedia): number {
  return (item.data?.length ?? 0) + (item.url?.length ?? 0);
}

function clipReceiptProcessMedia(
  items: readonly NativeToolMedia[] | undefined,
  maxBytes: number,
): { processMedia?: NativeToolMedia[]; mediaBytes: number } {
  if (!Array.isArray(items) || items.length === 0 || maxBytes <= 0) return { mediaBytes: 0 };
  const kept: NativeToolMedia[] = [];
  let mediaBytes = 0;
  for (const item of items) {
    if (kept.length >= MAX_RECEIPT_PROCESS_MEDIA_ITEMS) break;
    if (!isPortableAcpToolMedia(item)) continue;
    const size = measureNativeToolMediaBytes(item);
    if (size === 0 || mediaBytes + size > maxBytes) continue;
    kept.push(item);
    mediaBytes += size;
  }
  return kept.length > 0 ? { processMedia: kept, mediaBytes } : { mediaBytes: 0 };
}

interface StoredReceipt {
  serverName: string;
  toolName: string;
  inputKey: string;
  targetKey: string | null;
  fullText: string;
  isError: boolean;
  processMedia?: NativeToolMedia[];
  mediaBytes: number;
  recordedAt: number;
}

/**
 * Bounded, session-scoped FIFO store for Host MCP `tools/call` outputs.
 *
 * Entries expire lazily on `record` / `take` (no timers) and are discarded when
 * the owning ACP session closes.
 */
export function createMcpToolResultBucket(
  opts: CreateMcpToolResultBucketOptions = {},
): McpToolResultBucket {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_RECEIPTS;
  const ttlMs = opts.ttlMs ?? DEFAULT_RECEIPT_TTL_MS;
  const maxTextChars = opts.maxTextChars ?? ACP_MCP_RECEIPT_MAX_TEXT_CHARS;
  const maxTotalMediaBytes = opts.maxTotalMediaBytes ?? DEFAULT_MAX_BUCKET_MEDIA_BYTES;
  const now = opts.now ?? Date.now;
  const inputKeyFor = opts.exactInputOnly
    ? (input: unknown) => canonicalizeJson(input ?? {})
    : canonicalizeMcpToolInput;
  const entries: StoredReceipt[] = [];
  let totalMediaBytes = 0;

  const prune = (ts: number): void => {
    while (entries.length > 0 && ts - entries[0]!.recordedAt > ttlMs) {
      const expired = entries.shift()!;
      totalMediaBytes -= expired.mediaBytes;
    }
  };

  const consumeAt = (index: number): McpToolResultReceipt => {
    const [hit] = entries.splice(index, 1);
    totalMediaBytes -= hit!.mediaBytes;
    return {
      fullText: hit!.fullText,
      isError: hit!.isError,
      ...(hit!.processMedia?.length ? { processMedia: hit!.processMedia } : {}),
    };
  };

  return {
    record(entry: RecordedMcpToolResult): void {
      if (!entry.serverName || !entry.toolName) return;
      const { processMedia, mediaBytes } = clipReceiptProcessMedia(
        entry.processMedia,
        Math.min(MAX_RECEIPT_PROCESS_MEDIA_BYTES, maxTotalMediaBytes),
      );
      if (entry.fullText.length === 0 && !entry.isError && !processMedia?.length) return;
      const inputKey = inputKeyFor(entry.input);
      if (!inputKey) return;
      const ts = now();
      prune(ts);
      while (entries.length >= maxEntries) {
        const evicted = entries.shift()!;
        totalMediaBytes -= evicted.mediaBytes;
      }
      if (mediaBytes > 0) {
        for (let i = 0; i < entries.length && totalMediaBytes + mediaBytes > maxTotalMediaBytes; ) {
          const existing = entries[i]!;
          if (existing.mediaBytes > 0) {
            totalMediaBytes -= existing.mediaBytes;
            existing.processMedia = undefined;
            existing.mediaBytes = 0;
            if (existing.fullText.length === 0 && !existing.isError) {
              entries.splice(i, 1);
              continue;
            }
          }
          i += 1;
        }
      }
      entries.push({
        serverName: entry.serverName,
        toolName: entry.toolName,
        inputKey,
        targetKey: opts.exactInputOnly ? null : secondaryTargetKey(entry.toolName, entry.input),
        fullText: clipMcpToolResultText(entry.fullText, maxTextChars),
        isError: entry.isError,
        ...(processMedia ? { processMedia } : {}),
        mediaBytes,
        recordedAt: ts,
      });
      totalMediaBytes += mediaBytes;
    },
    take(query: McpToolResultQuery): McpToolResultReceipt | null {
      const ts = now();
      prune(ts);
      if (entries.length === 0) return null;
      const inputKey = inputKeyFor(query.input);
      if (!inputKey) return null;
      // 1. Exact match on (serverName, toolName, canonical input), oldest first.
      const exactIdx = entries.findIndex(
        (entry) =>
          entry.serverName === query.serverName &&
          entry.toolName === query.toolName &&
          entry.inputKey === inputKey,
      );
      if (exactIdx >= 0) return consumeAt(exactIdx);
      if (opts.exactInputOnly || query.requireExactInput) return null;

      // 2. Gateway target-identity fallback (same ghost_id+tool or inner tool name).
      const targetKey = secondaryTargetKey(query.toolName, query.input);
      if (targetKey !== null) {
        const targetIdx = entries.findIndex(
          (entry) =>
            entry.serverName === query.serverName &&
            entry.toolName === query.toolName &&
            entry.targetKey === targetKey,
        );
        if (targetIdx >= 0) return consumeAt(targetIdx);
        return null;
      }

      // 3. Unambiguous same-tool fallback for non-gateway tools when only one receipt
      // for (serverName, toolName) is pending.
      let candidateIdx = -1;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.serverName !== query.serverName || entry.toolName !== query.toolName) continue;
        if (candidateIdx >= 0) return null;
        candidateIdx = i;
      }
      return candidateIdx >= 0 ? consumeAt(candidateIdx) : null;
    },
    clear(): void {
      entries.length = 0;
      totalMediaBytes = 0;
    },
    size(): number {
      prune(now());
      return entries.length;
    },
  };
}

/**
 * Stateful `AgentEvent` mapper used on the controller side of a device-hosted ACP
 * session: remembers open `tool_use` inputs and backfills empty `tool_result_full`
 * payloads from the task owner's Host MCP receipt bucket.
 */
export function createAcpMcpResultBackfiller(opts: {
  takeMcpToolResult: TakeMcpToolResult;
  serverNames?: readonly string[];
  maxTextChars?: number;
}): (event: AgentEvent) => AgentEvent {
  const maxTextChars = opts.maxTextChars ?? ACP_MCP_RECEIPT_MAX_TEXT_CHARS;
  const openTools = new Map<string, McpToolResultQuery>();
  const failedByBackfill = new Set<string>();

  function remember(key: string, name: unknown, input: unknown): void {
    const tool = typeof name === 'string' && parseAcpMcpToolName(name, opts.serverNames);
    if (!tool) {
      openTools.delete(key);
      return;
    }
    if (openTools.size >= MAX_TRACKED_REMOTE_TOOLS && !openTools.has(key)) {
      const oldest = openTools.keys().next().value;
      if (oldest !== undefined) openTools.delete(oldest);
    }
    openTools.set(key, { ...tool, input });
  }

  function take(key: string, requireExactInput: boolean): McpToolResultReceipt | null {
    const query = openTools.get(key);
    openTools.delete(key);
    return query ? opts.takeMcpToolResult({ ...query, requireExactInput }) : null;
  }

  return (event: AgentEvent): AgentEvent => {
    const data = isPlainRecord(event.data) ? event.data : null;
    if (!data) return event;

    if (event.type === 'agent_task_update' && data.provider === 'acp' && Array.isArray(data.subagentTranscript)) {
      const transcript = data.subagentTranscript.map(entry => {
        if (!isPlainRecord(entry) || entry.role !== 'tool' ||
            typeof entry.childId !== 'string' || typeof entry.toolCallId !== 'string') return entry;
        // Each child translator owns its tool IDs; siblings and the parent can reuse them.
        const key = JSON.stringify([entry.childId, entry.toolCallId]);
        if (entry.toolPhase === 'start' && typeof entry.toolInputJson === 'string') {
          try {
            remember(key, entry.toolName, JSON.parse(entry.toolInputJson));
          } catch {
            openTools.delete(key);
          }
        } else if (entry.toolPhase === 'end') {
          const receipt = take(key, entry.isError === true || Boolean(entry.content));
          if (
            receipt &&
            typeof entry.content === 'string' &&
            shouldUseHostMcpReceipt(entry.content, receipt, entry.isError === true ? 'failed' : 'done')
          ) {
            return {
              ...entry,
              content: clipMcpToolResultText(receipt.fullText, maxTextChars),
              isError: entry.isError === true || receipt.isError,
            };
          }
        }
        return entry;
      });
      return { ...event, data: { ...data, subagentTranscript: transcript } };
    }

    if (event.type === 'tool_use') {
      if (typeof data.toolUseId === 'string' && data.toolUseId) {
        remember(JSON.stringify([data.toolUseId]), data.mcpToolName ?? data.toolName, data.input);
      }
      return event;
    }

    if (event.type === 'tool_result_full') {
      const { processMedia, ...resultData } = data;
      const portableMedia = Array.isArray(processMedia) ? processMedia.filter(isPortableAcpToolMedia) : [];
      const safeData = Array.isArray(processMedia) && portableMedia.length !== processMedia.length
        ? { ...resultData, ...(portableMedia.length ? { processMedia: portableMedia } : {}) }
        : data;
      const safeEvent = safeData === data ? event : { ...event, data: safeData };
      const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : '';
      // Retire even a native-output or interrupted call's receipt.
      const receipt = take(JSON.stringify([toolUseId]), data.isError === true || Boolean(data.fullText));
      if (!receipt || typeof data.fullText !== 'string') {
        return safeEvent;
      }
      const status = data.isError === true ? 'failed' : 'done';
      const useText = shouldUseHostMcpReceipt(data.fullText, receipt, status);
      const attachMedia = shouldAttachHostMcpProcessMedia(portableMedia.length, receipt, status);
      if (!useText && !attachMedia) {
        return safeEvent;
      }
      const nextIsError = useText ? (data.isError === true || receipt.isError) : data.isError === true;
      if (useText && receipt.isError && data.isError !== true) {
        if (failedByBackfill.size >= MAX_TRACKED_REMOTE_TOOLS) {
          const oldest = failedByBackfill.values().next().value;
          if (oldest !== undefined) failedByBackfill.delete(oldest);
        }
        failedByBackfill.add(toolUseId);
      }
      return {
        ...event,
        data: {
          ...safeData,
          ...(useText
            ? {
                fullText: clipMcpToolResultText(receipt.fullText, maxTextChars),
                isError: nextIsError,
              }
            : {}),
          ...(attachMedia ? { processMedia: receipt.processMedia } : {}),
        },
      };
    }

    if (event.type === 'tool_result' && failedByBackfill.size > 0) {
      const ids = Array.isArray(data.toolUseIds)
        ? data.toolUseIds.filter((id): id is string => typeof id === 'string')
        : [];
      let flipped = false;
      for (const id of ids) {
        if (failedByBackfill.delete(id)) flipped = true;
      }
      if (flipped && data.summary === 'done') {
        return { ...event, data: { ...data, summary: 'failed' } };
      }
    }

    return event;
  };
}
