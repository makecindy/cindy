/**
 * hostMcpPresentationStore.ts
 * ---------------------------------------------------------------------------
 * Cross-harness Host MCP presentation receipt store (zero Electron deps,
 * shared by Desktop and Node Host `apps/host`).
 *
 * Background:
 * External agent engines (Antigravity ACP, Claude Code `<persisted-output>`,
 * Codex token truncation, Pi, or future harnesses) treat model-facing
 * `tool_result` text as a lossy channel and may truncate, middle-elide, or
 * spill large MCP responses to disk. When a Host-executed MCP call produced
 * presentation tokens (`xdt_card_id`, `xdt_anchor_card_id`, `xdt_card_turn_end`,
 * `xdt_*_url*`, `xdt_media_produced`, `_xdt_*`), mangling that JSON breaks both
 * live card rendering and 8KB DB compaction.
 *
 * Design:
 * - Recording happens inside the Host at MCP execution time:
 *   1. `codexHttpBridge.ts` (HTTP MCP bridge: Codex, Pi, Remote Claude Code)
 *   2. `ghost.ts` via `onGhostToolResult` (in-process Claude Code `ghost_call`,
 *      keyed by exact `_meta["claudecode/toolUseId"]`)
 *   (ACP sessions continue to use their dedicated full-receipt bucket in
 *   `packages/maker-core/src/agents/acp/mcp-tool-result.ts` so empty AND
 *   truncated ACP outputs recover before leaving the ACP translator/backfiller.)
 * - Only responses carrying Host presentation tokens are stored (ordinary
 *   non-card / non-media calls pay only a fast regex check and zero allocations).
 * - Recovery runs in `messagePersistBroadcaster.onToolResultFullEvent` (shared
 *   by Desktop and Node Host), before media-ref commit, 8KB DB capping, and
 *   renderer / device-link broadcast. Matched receipts are always retired so a
 *   later identical call can never consume a stale receipt.
 */

import {
  ACP_MCP_RECEIPT_MAX_TEXT_CHARS,
  clipMcpToolResultText,
  createMcpToolResultBucket,
  hasHostPresentationTokens,
  parseAcpMcpToolName,
  preservesHostPresentationTokens,
  type McpToolResultBucket,
} from '@cindy/maker-core';

const MAX_TRACKED_SESSIONS = 128;
const MAX_ENTRIES_PER_SESSION = 64;
const RECEIPT_TTL_MS = 5 * 60 * 1000;

interface ToolUseReceipt {
  fullText: string;
  recordedAt: number;
}

interface SessionPresentationStore {
  byToolUseId: Map<string, ToolUseReceipt>;
  bucket: McpToolResultBucket;
}

export interface RecordHostMcpPresentationInput {
  sessionId: string;
  toolUseId?: string;
  serverName: string;
  toolName: string;
  input?: unknown;
  fullText: string;
  isError?: boolean;
}

export interface RecoverHostMcpPresentationInput {
  sessionId: string;
  toolUseId?: string;
  toolName?: string;
  mcpToolName?: string;
  input?: unknown;
  content: string;
  isError?: boolean;
}

const storesBySession = new Map<string, SessionPresentationStore>();

function pruneToolUseMap(map: Map<string, ToolUseReceipt>, now: number): void {
  for (const [id, entry] of map) {
    if (now - entry.recordedAt > RECEIPT_TTL_MS) {
      map.delete(id);
    }
  }
  while (map.size > MAX_ENTRIES_PER_SESSION) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function getOrCreateSessionStore(sessionId: string): SessionPresentationStore {
  const existing = storesBySession.get(sessionId);
  if (existing) {
    // Refresh insertion order for bounded session LRU.
    storesBySession.delete(sessionId);
    storesBySession.set(sessionId, existing);
    return existing;
  }
  while (storesBySession.size >= MAX_TRACKED_SESSIONS) {
    const oldest = storesBySession.keys().next().value;
    if (oldest === undefined) break;
    storesBySession.delete(oldest);
  }
  const created: SessionPresentationStore = {
    byToolUseId: new Map(),
    bucket: createMcpToolResultBucket({
      maxEntries: MAX_ENTRIES_PER_SESSION,
      ttlMs: RECEIPT_TTL_MS,
      maxTextChars: ACP_MCP_RECEIPT_MAX_TEXT_CHARS,
      exactInputOnly: true,
    }),
  };
  storesBySession.set(sessionId, created);
  return created;
}

function cleanupEmptyStore(sessionId: string, store: SessionPresentationStore): void {
  if (store.byToolUseId.size === 0 && store.bucket.size() === 0) {
    if (storesBySession.get(sessionId) === store) {
      storesBySession.delete(sessionId);
    }
  }
}

/**
 * Records an authoritative Host MCP response when it carries Cindy presentation
 * tokens (`xdt_card_id`, `xdt_card_turn_end`, `xdt_media_produced`, etc.).
 * Fast no-op for non-presentation calls or error responses. Never throws.
 */
export function recordHostMcpPresentationReceipt(
  entry: RecordHostMcpPresentationInput,
): void {
  try {
    if (!entry.sessionId || entry.isError === true || !entry.fullText) return;
    if (!hasHostPresentationTokens(entry.fullText)) return;
    const storedText = clipMcpToolResultText(entry.fullText, ACP_MCP_RECEIPT_MAX_TEXT_CHARS);
    const store = getOrCreateSessionStore(entry.sessionId);
    if (typeof entry.toolUseId === 'string' && entry.toolUseId.length > 0) {
      const now = Date.now();
      pruneToolUseMap(store.byToolUseId, now);
      store.byToolUseId.delete(entry.toolUseId);
      store.byToolUseId.set(entry.toolUseId, { fullText: storedText, recordedAt: now });
      return;
    }
    if (!entry.serverName || !entry.toolName) return;
    store.bucket.record({
      serverName: entry.serverName,
      toolName: entry.toolName,
      input: entry.input,
      fullText: storedText,
      isError: false,
    });
  } catch {
    // Recording is best-effort; never disrupt tool execution.
  }
}

/**
 * Checks whether an incoming engine `tool_result_full` lost Host presentation
 * tokens (e.g. engine truncation or `<persisted-output>` spillover) and, if so,
 * returns the authoritative Host receipt text.
 *
 * Always retires the matching receipt even when `content` is intact or `isError`
 * is true, so a subsequent identical call cannot consume a stale receipt.
 * Returns `null` when no replacement is needed.
 */
export function recoverHostMcpPresentationResult(
  query: RecoverHostMcpPresentationInput,
): string | null {
  try {
    if (!query.sessionId) return null;
    const store = storesBySession.get(query.sessionId);
    if (!store) return null;

    const now = Date.now();
    if (typeof query.toolUseId === 'string' && query.toolUseId.length > 0) {
      const exact = store.byToolUseId.get(query.toolUseId);
      if (exact) {
        store.byToolUseId.delete(query.toolUseId);
        pruneToolUseMap(store.byToolUseId, now);
        cleanupEmptyStore(query.sessionId, store);
        if (now - exact.recordedAt > RECEIPT_TTL_MS) return null;
        if (query.isError === true) return null;
        return preservesHostPresentationTokens(query.content, exact.fullText)
          ? null
          : exact.fullText;
      }
    }

    const parsed =
      (query.mcpToolName ? parseAcpMcpToolName(query.mcpToolName) : null) ??
      (query.toolName ? parseAcpMcpToolName(query.toolName) : null);
    if (!parsed) return null;

    const hit = store.bucket.take({
      serverName: parsed.serverName,
      toolName: parsed.toolName,
      input: query.input,
    });
    cleanupEmptyStore(query.sessionId, store);
    if (!hit) return null;
    if (query.isError === true) return null;
    return preservesHostPresentationTokens(query.content, hit.fullText)
      ? null
      : hit.fullText;
  } catch {
    return null;
  }
}

/** Releases all retained Host MCP presentation receipts for a closed/cleared session. */
export function clearHostMcpPresentationReceipts(sessionId: string): void {
  const store = storesBySession.get(sessionId);
  if (!store) return;
  store.byToolUseId.clear();
  store.bucket.clear();
  storesBySession.delete(sessionId);
}

/** Test-only reset for cross-test isolation. */
export function __resetHostMcpPresentationReceiptsForTesting(): void {
  for (const store of storesBySession.values()) {
    store.byToolUseId.clear();
    store.bucket.clear();
  }
  storesBySession.clear();
}
