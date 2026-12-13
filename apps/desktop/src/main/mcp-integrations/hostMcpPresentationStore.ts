import {
  ACP_MCP_RECEIPT_MAX_TEXT_CHARS,
  clipMcpToolResultText,
  createMcpToolResultBucket,
  hasHostPresentationTokens,
  parseAcpMcpToolName,
  preservesHostPresentationTokens,
} from '@cindy/maker-core';

const MAX_TRACKED_SESSIONS = 128;
const MAX_ENTRIES_PER_SESSION = 64;
const MAX_RECEIPT_CHARS = 16 * 1024 * 1024;
const RECEIPT_TTL_MS = 5 * 60 * 1000;

interface ToolUseReceipt {
  fullText: string;
  recordedAt: number;
}

interface SessionPresentationStore {
  byToolUseId: Map<string, ToolUseReceipt>;
  bucket: ReturnType<typeof createMcpToolResultBucket>;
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
let sweep: ReturnType<typeof setInterval> | undefined;

function retainedChars(store: SessionPresentationStore): number {
  let chars = store.bucket.retainedChars();
  for (const receipt of store.byToolUseId.values()) chars += receipt.fullText.length;
  return chars;
}

function enforceRetention(): void {
  let total = 0;
  for (const store of storesBySession.values()) total += retainedChars(store);
  for (const [id, store] of storesBySession) {
    if (total <= MAX_RECEIPT_CHARS) break;
    total -= retainedChars(store);
    clearHostMcpPresentationReceipts(id);
  }
  if (sweep || !storesBySession.size) return;
  sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, store] of storesBySession) {
      pruneToolUseMap(store.byToolUseId, now);
      cleanupEmptyStore(id, store);
    }
    if (!storesBySession.size) {
      clearInterval(sweep);
      sweep = undefined;
    }
  }, RECEIPT_TTL_MS);
  sweep.unref?.();
}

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
      store.byToolUseId.delete(entry.toolUseId);
      store.byToolUseId.set(entry.toolUseId, { fullText: storedText, recordedAt: now });
      pruneToolUseMap(store.byToolUseId, now);
      enforceRetention();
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
    enforceRetention();
  } catch {
  }
}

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

export function clearHostMcpPresentationReceipts(sessionId: string): void {
  const store = storesBySession.get(sessionId);
  if (!store) return;
  store.byToolUseId.clear();
  store.bucket.clear();
  storesBySession.delete(sessionId);
}

export function __resetHostMcpPresentationReceiptsForTesting(): void {
  for (const store of storesBySession.values()) {
    store.byToolUseId.clear();
    store.bucket.clear();
  }
  if (sweep) clearInterval(sweep);
  sweep = undefined;
  storesBySession.clear();
}
