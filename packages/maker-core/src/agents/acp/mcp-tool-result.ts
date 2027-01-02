import { sliceDetachedString } from '@cindy/maker-shared/detached-string';
import { isProcessMediaUrl, type NativeToolMedia } from '@cindy/maker-shared/tool-process-media';
import { projectToolResultPresentation } from '@cindy/maker-shared/tool-result-compaction';
import type { AgentEvent } from '../../types/events.js';
import type {
  McpToolResultQuery,
  McpToolResultReceipt,
  TakeMcpToolResult,
} from '../base-agent.js';

export const ACP_MCP_RECEIPT_MAX_TEXT_CHARS = 200_000;
export const ACP_MCP_INVOCATION_ID_META_KEY = 'cindy/acpInvocationId';
const DEFAULT_MAX_RECEIPTS = 64;
const DEFAULT_RECEIPT_TTL_MS = 5 * 60 * 1000;
const MAX_SEEN_INVOCATION_IDS = 4_096;
const MAX_SEEN_LEGACY_DISCARD_KEYS = 4_096;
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
  'xdt_delivered_files', 'xdt_saved_files', 'xdt_image_urls',
  'xdt_video_urls',
  'xdt_audio_urls',
  'xdt_audio_tracks',
  '_xdt_audio_tracks',
  'xdt_media_produced',
  '_xdt_model_files',
] as const;
const HOST_PRESENTATION_TOKEN_RE =
  /xdt_(?:card_id|anchor_card_id|card_turn_end|delivered_files|saved_files|image_url|video_url|audio_url|image_urls|video_urls|audio_urls|audio_tracks|media_produced|images_in_card|audio_in_card)|_xdt_(?:render_image|audio_tracks|model_files|actions)/;

export interface ParsedAcpMcpToolName {
  serverName: string;
  toolName: string;
}

export interface RecordedMcpToolResult {
  serverName: string;
  toolName: string;
  invocationId?: string;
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

function normalizeInvocationId(value: unknown): string | null {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : null;
}

export function readAcpMcpInvocationId(meta: unknown): string | null | undefined {
  if (!isPlainRecord(meta) || !Object.hasOwn(meta, ACP_MCP_INVOCATION_ID_META_KEY)) return undefined;
  return normalizeInvocationId(meta[ACP_MCP_INVOCATION_ID_META_KEY]);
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

export function hasHostPresentationTokens(text: string): boolean {
  return extractHostPresentationTokens(text) !== null;
}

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

export function resolveHostMcpReceipt(
  engineText: string,
  receipt: McpToolResultReceipt,
  status: 'done' | 'failed' | 'interrupted',
): { useText: boolean; recoveredFailure: boolean } {
  const useText = shouldUseHostMcpReceipt(engineText, receipt, status);
  const recoveredFailure = status === 'done' && receipt.isError &&
    (useText || sameMcpResultText(engineText, receipt.fullText));
  return { useText, recoveredFailure };
}

function sameMcpResultText(engineText: string, hostText: string): boolean {
  if (engineText === hostText) return true;
  const engine = parsePresentationJsonEnvelope(engineText);
  const host = engine && parsePresentationJsonEnvelope(hostText);
  if (!engine || !host) return false;
  const canonical = canonicalizeJson(engine.outer);
  return canonical !== '' && canonical === canonicalizeJson(host.outer);
}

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
  return `${sliceDetachedString(text, maxChars)}\n…`;
}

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

function secondaryDeviceSuffix(input: Record<string, unknown>): string {
  const device = typeof input.device === 'string' ? input.device.trim() : '';
  return device ? `:dev:${device}` : '';
}

function secondaryTargetKey(toolName: string, input: unknown): string | null {
  if (!isPlainRecord(input)) return null;
  const deviceSuffix = secondaryDeviceSuffix(input);
  if (toolName === 'ghost_call') {
    const ghostId = typeof input.ghost_id === 'string' ? input.ghost_id : '';
    const innerTool = typeof input.tool === 'string' ? input.tool : '';
    if (!ghostId || !innerTool) {
      return deviceSuffix ? `ghost_call${deviceSuffix}` : null;
    }
    const ns = input.namespace === null
      ? 'null'
      : typeof input.namespace === 'string'
        ? `s:${input.namespace}`
        : '';
    return `ghost_call:${ghostId}:${ns}:${innerTool}${deviceSuffix}`;
  }
  if (toolName === 'ghost_info' || toolName === 'ghost_manual') {
    const ghostId = typeof input.ghost_id === 'string' ? input.ghost_id : '';
    if (ghostId) return `${toolName}:${ghostId}${deviceSuffix}`;
    return deviceSuffix ? `${toolName}${deviceSuffix}` : null;
  }
  if ((toolName === 'ghost_list' || toolName === 'ghost_market_search') && deviceSuffix) {
    return `${toolName}${deviceSuffix}`;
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
  invocationId?: string;
  inputKey: string | null;
  targetKey: string | null;
  hasDeviceTarget: boolean;
  fullText: string;
  isError: boolean;
  processMedia?: NativeToolMedia[];
  mediaBytes: number;
  recordedAt: number;
}

export function createMcpToolResultBucket(
  opts: CreateMcpToolResultBucketOptions = {},
): McpToolResultBucket & { retainedChars(): number } {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_RECEIPTS;
  const ttlMs = opts.ttlMs ?? DEFAULT_RECEIPT_TTL_MS;
  const maxTextChars = opts.maxTextChars ?? ACP_MCP_RECEIPT_MAX_TEXT_CHARS;
  const maxTotalMediaBytes = opts.maxTotalMediaBytes ?? DEFAULT_MAX_BUCKET_MEDIA_BYTES;
  const now = opts.now ?? Date.now;
  const inputKeyFor = opts.exactInputOnly
    ? (input: unknown) => canonicalizeJson(input ?? {})
    : canonicalizeMcpToolInput;
  const entries: StoredReceipt[] = [];
  const seenInvocationIds = new Map<string, number>();
  const discardedLegacyKeys = new Set<string>();
  let discardAllLegacyReceipts = false;
  let totalMediaBytes = 0;

  const prune = (ts: number): void => {
    while (entries.length > 0 && ts - entries[0]!.recordedAt > ttlMs) {
      const expired = entries.shift()!;
      totalMediaBytes -= expired.mediaBytes;
    }
    for (const [invocationId, recordedAt] of seenInvocationIds) {
      if (ts - recordedAt > ttlMs) seenInvocationIds.delete(invocationId);
    }
  };

  const rememberInvocationId = (invocationId: string, ts: number): void => {
    if (seenInvocationIds.has(invocationId)) return;
    if (seenInvocationIds.size >= MAX_SEEN_INVOCATION_IDS) {
      const oldest = seenInvocationIds.keys().next().value;
      if (oldest !== undefined) seenInvocationIds.delete(oldest);
    }
    seenInvocationIds.set(invocationId, ts);
  };

  const removeAt = (index: number): StoredReceipt => {
    const [hit] = entries.splice(index, 1);
    totalMediaBytes -= hit!.mediaBytes;
    return hit!;
  };

  const consumeAt = (index: number): McpToolResultReceipt => {
    const hit = removeAt(index);
    return {
      fullText: hit.fullText,
      isError: hit.isError,
      ...(hit.processMedia?.length ? { processMedia: hit.processMedia } : {}),
    };
  };

  return {
    record(entry: RecordedMcpToolResult): void {
      if (!entry.serverName || !entry.toolName) return;
      const ts = now();
      prune(ts);
      const invocationId = entry.invocationId === undefined ? undefined : normalizeInvocationId(entry.invocationId);
      if (invocationId === null) return;
      if (invocationId) {
        if (seenInvocationIds.has(invocationId)) {
          const duplicate = entries.findIndex((candidate) => candidate.invocationId === invocationId);
          if (duplicate >= 0) removeAt(duplicate);
          return;
        }
        rememberInvocationId(invocationId, ts);
      }
      const { processMedia, mediaBytes } = clipReceiptProcessMedia(
        entry.processMedia,
        Math.min(MAX_RECEIPT_PROCESS_MEDIA_BYTES, maxTotalMediaBytes),
      );
      if (entry.fullText.length === 0 && !entry.isError && !processMedia?.length) return;
      const inputKey = invocationId ? null : inputKeyFor(entry.input);
      if (!invocationId && !inputKey) return;
      const legacyKey = !invocationId ? JSON.stringify([entry.serverName, entry.toolName, inputKey]) : null;
      if (!invocationId && (discardAllLegacyReceipts || discardedLegacyKeys.has(legacyKey!))) return;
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
        ...(invocationId ? { invocationId } : {}),
        inputKey,
        targetKey: invocationId || opts.exactInputOnly ? null : secondaryTargetKey(entry.toolName, entry.input),
        hasDeviceTarget: isPlainRecord(entry.input) && secondaryDeviceSuffix(entry.input).length > 0 && (
          entry.toolName === 'ghost_call'
          || entry.toolName === 'ghost_info'
          || entry.toolName === 'ghost_manual'
          || entry.toolName === 'ghost_list'
          || entry.toolName === 'ghost_market_search'
        ),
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
      if (query.invocationId !== undefined) {
        const invocationId = normalizeInvocationId(query.invocationId);
        if (!invocationId) return null;
        if (query.discard) {
          const index = entries.findIndex((entry) =>
            entry.invocationId === invocationId && entry.serverName === query.serverName && entry.toolName === query.toolName,
          );
          if (index >= 0) removeAt(index);
          rememberInvocationId(invocationId, ts);
          return null;
        }
        if (entries.length === 0) return null;
        const index = entries.findIndex((entry) =>
          entry.invocationId === invocationId && entry.serverName === query.serverName && entry.toolName === query.toolName,
        );
        return index >= 0 ? consumeAt(index) : null;
      }
      const inputKey = inputKeyFor(query.input);
      if (!inputKey) return null;
      const legacyKey = JSON.stringify([query.serverName, query.toolName, inputKey]);
      if (query.discard) {
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i]!;
          if (!entry.invocationId && entry.serverName === query.serverName && entry.toolName === query.toolName
            && entry.inputKey === inputKey) removeAt(i);
        }
        if (!discardedLegacyKeys.has(legacyKey)) {
          if (discardedLegacyKeys.size >= MAX_SEEN_LEGACY_DISCARD_KEYS) discardAllLegacyReceipts = true;
          else discardedLegacyKeys.add(legacyKey);
        }
        return null;
      }
      if (discardAllLegacyReceipts || discardedLegacyKeys.has(legacyKey) || entries.length === 0) return null;
      const exactIdx = entries.findIndex(
        (entry) =>
          !entry.invocationId &&
          entry.serverName === query.serverName &&
          entry.toolName === query.toolName &&
          entry.inputKey === inputKey,
      );
      if (exactIdx >= 0) return consumeAt(exactIdx);
      if (opts.exactInputOnly || query.requireExactInput) return null;

      const targetKey = secondaryTargetKey(query.toolName, query.input);
      if (targetKey !== null) {
        const targetIdx = entries.findIndex(
          (entry) =>
            !entry.invocationId &&
            entry.serverName === query.serverName &&
            entry.toolName === query.toolName &&
            entry.targetKey === targetKey,
        );
        if (targetIdx >= 0) return consumeAt(targetIdx);
        return null;
      }

      let candidateIdx = -1;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.invocationId || entry.serverName !== query.serverName || entry.toolName !== query.toolName) continue;
        const isGhostTool =
          entry.toolName === 'ghost_call'
          || entry.toolName === 'ghost_info'
          || entry.toolName === 'ghost_manual'
          || entry.toolName === 'ghost_list'
          || entry.toolName === 'ghost_market_search';
        if (isGhostTool && (entry.hasDeviceTarget || entry.targetKey !== null)) continue;
        if (candidateIdx >= 0) return null;
        candidateIdx = i;
      }
      return candidateIdx >= 0 ? consumeAt(candidateIdx) : null;
    },
    clear(): void {
      entries.length = 0;
      totalMediaBytes = 0;
      seenInvocationIds.clear();
      discardedLegacyKeys.clear();
      discardAllLegacyReceipts = false;
    },
    retainedChars() {
      prune(now());
      return entries.reduce((total, item) => total + (item.inputKey?.length ?? 0) + item.fullText.length, 0);
    },
    size(): number {
      prune(now());
      return entries.length;
    },
  };
}

export function createAcpMcpResultBackfiller(opts: {
  takeMcpToolResult: TakeMcpToolResult;
  serverNames?: readonly string[];
  maxTextChars?: number;
}): (event: AgentEvent) => AgentEvent {
  const maxTextChars = opts.maxTextChars ?? ACP_MCP_RECEIPT_MAX_TEXT_CHARS;
  const openTools = new Map<string, McpToolResultQuery>();
  const failedByBackfill = new Set<string>();

  function remember(key: string, name: unknown, input: unknown, rawInvocationId?: unknown): void {
    const tool = typeof name === 'string' && parseAcpMcpToolName(name, opts.serverNames);
    if (!tool) {
      openTools.delete(key);
      return;
    }
    const invocationId = rawInvocationId === undefined ? undefined : normalizeInvocationId(rawInvocationId);
    if (rawInvocationId !== undefined && invocationId === null) {
      openTools.delete(key);
      return;
    }
    if (openTools.size >= MAX_TRACKED_REMOTE_TOOLS && !openTools.has(key)) {
      const oldest = openTools.keys().next().value;
      if (oldest !== undefined) openTools.delete(oldest);
    }
    openTools.set(key, { ...tool, input, ...(invocationId ? { invocationId } : {}) });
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
        const key = JSON.stringify([entry.childId, entry.toolCallId]);
        if (entry.toolPhase === 'start' && typeof entry.toolInputJson === 'string') {
          try {
            remember(key, entry.toolName, JSON.parse(entry.toolInputJson), entry.mcpInvocationId);
          } catch {
            openTools.delete(key);
          }
        } else if (entry.toolPhase === 'end') {
          const receipt = take(key, entry.isError === true || Boolean(entry.content));
          if (!receipt || typeof entry.content !== 'string') return entry;
          const status = entry.isError === true ? 'failed' : 'done';
          const { useText, recoveredFailure } = resolveHostMcpReceipt(entry.content, receipt, status);
          if (useText || recoveredFailure) {
            return {
              ...entry,
              ...(useText ? { content: clipMcpToolResultText(receipt.fullText, maxTextChars) } : {}),
              isError: status === 'failed' || recoveredFailure,
            };
          }
        }
        return entry;
      });
      return { ...event, data: { ...data, subagentTranscript: transcript } };
    }

    if (event.type === 'tool_use') {
      if (typeof data.toolUseId === 'string' && data.toolUseId) {
        remember(JSON.stringify([data.toolUseId]), data.mcpToolName ?? data.toolName, data.input, data.mcpInvocationId);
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
      const receipt = take(JSON.stringify([toolUseId]), data.isError === true || Boolean(data.fullText));
      if (!receipt || typeof data.fullText !== 'string') {
        return safeEvent;
      }
      const status = data.isError === true ? 'failed' : 'done';
      const { useText, recoveredFailure } = resolveHostMcpReceipt(data.fullText, receipt, status);
      const attachMedia = shouldAttachHostMcpProcessMedia(portableMedia.length, receipt, status);
      if (!useText && !attachMedia && !recoveredFailure) return safeEvent;
      if (recoveredFailure) {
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
          ...(useText ? { fullText: clipMcpToolResultText(receipt.fullText, maxTextChars) } : {}),
          ...(useText || recoveredFailure ? { isError: status === 'failed' || recoveredFailure } : {}),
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
