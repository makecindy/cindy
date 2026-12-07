/**
 * Persisted ACP compaction watermarks (`owners/<account>/plugin-engine-briefing-watermarks.json`).
 *
 * Tracks only `{ peakContextTokens, contextWindow, briefingRefreshPending }` per ACP native session id
 * (no messages, prompts, file paths, or credentials), bounded to 512 LRU entries. Disk flushes are
 * milestone-gated (pending flag flips or >= 25k token progression) to avoid frequent disk writes while
 * still surviving 90-minute idle releases and app restarts so compacted sessions recover their durable
 * Cindy briefing on cold resume without busting KV cache on uncompacted sessions.
 */

import type { AcpContextWatermarkState, AcpContextWatermarkStore } from '@cindy/maker-core';
import { isOwnerBoundaryPending, ownerScopedPath } from '../ownerContext.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const WATERMARKS_FILE = 'plugin-engine-briefing-watermarks.json';
const MAX_ENTRIES = 512;
const MAX_SESSION_ID_LENGTH = 256;
const MAX_TOKENS = 10_000_000;
const FLUSH_MIN_PEAK_TOKENS = 25_000;
const FLUSH_DELTA_TOKENS = 25_000;

interface StoredEntry extends AcpContextWatermarkState {
  flushedPeakTokens: number;
  flushedPending: boolean;
}

const entries = new Map<string, StoredEntry>();
let loadedFile: string | null = null;

function defaultResolveFilePath(): string | null {
  try {
    if (isOwnerBoundaryPending()) return null;
    return ownerScopedPath(WATERMARKS_FILE);
  } catch {
    return null;
  }
}

function sanitizeTokens(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_TOKENS, Math.floor(value));
}

function sanitizeState(raw: unknown): AcpContextWatermarkState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const peakContextTokens = sanitizeTokens(rec.peakContextTokens);
  const contextWindow = sanitizeTokens(rec.contextWindow);
  const briefingRefreshPending = rec.briefingRefreshPending === true;
  if (peakContextTokens === 0 && contextWindow === 0 && !briefingRefreshPending) return null;
  return { peakContextTokens, contextWindow, briefingRefreshPending };
}

function load(resolveFilePath: () => string | null): boolean {
  const file = resolveFilePath();
  if (!file) return false;
  if (loadedFile === file) return true;
  loadedFile = file;
  entries.clear();
  try {
    const text = readAtomicFileSync(file);
    const parsed = text ? (JSON.parse(text) as { sessions?: unknown }) : null;
    const rawEntries = parsed?.sessions && typeof parsed.sessions === 'object'
      ? Object.entries(parsed.sessions as Record<string, unknown>)
      : [];
    for (const [id, value] of rawEntries.slice(-MAX_ENTRIES)) {
      if (!id || id.length > MAX_SESSION_ID_LENGTH) continue;
      const state = sanitizeState(value);
      if (!state) continue;
      entries.set(id, {
        ...state,
        flushedPeakTokens: state.peakContextTokens,
        flushedPending: state.briefingRefreshPending,
      });
    }
  } catch {
    // Unreadable or malformed: start empty; subsequent usage updates repopulate.
    entries.clear();
  }
  return true;
}

function save(): void {
  if (!loadedFile) return;
  try {
    const sessions: Record<string, AcpContextWatermarkState> = {};
    for (const [id, entry] of [...entries].slice(-MAX_ENTRIES)) {
      sessions[id] = {
        peakContextTokens: entry.peakContextTokens,
        contextWindow: entry.contextWindow,
        briefingRefreshPending: entry.briefingRefreshPending,
      };
    }
    atomicWriteFileSync(loadedFile, JSON.stringify({ version: 1, sessions }));
    for (const entry of entries.values()) {
      entry.flushedPeakTokens = entry.peakContextTokens;
      entry.flushedPending = entry.briefingRefreshPending;
    }
  } catch {
    // Best-effort cache only: a failed write never blocks ACP turns.
  }
}

function shouldFlush(previous: StoredEntry | undefined, next: AcpContextWatermarkState): boolean {
  if (!previous) {
    return next.briefingRefreshPending || next.peakContextTokens >= FLUSH_MIN_PEAK_TOKENS;
  }
  if (previous.flushedPending !== next.briefingRefreshPending) return true;
  if (next.peakContextTokens < previous.flushedPeakTokens) return true;
  return next.peakContextTokens >= FLUSH_MIN_PEAK_TOKENS
    && next.peakContextTokens - previous.flushedPeakTokens >= FLUSH_DELTA_TOKENS;
}

export function createPluginEngineContextWatermarkStore(options?: {
  resolveFilePath?: () => string | null;
}): AcpContextWatermarkStore {
  const resolveFilePath = options?.resolveFilePath ?? defaultResolveFilePath;
  return {
    read(nativeSessionId: string): AcpContextWatermarkState | undefined {
      if (!nativeSessionId || nativeSessionId.length > MAX_SESSION_ID_LENGTH) return undefined;
      if (!load(resolveFilePath)) return undefined;
      const found = entries.get(nativeSessionId);
      if (!found) return undefined;
      return {
        peakContextTokens: found.peakContextTokens,
        contextWindow: found.contextWindow,
        briefingRefreshPending: found.briefingRefreshPending,
      };
    },
    write(nativeSessionId: string, rawState: AcpContextWatermarkState): void {
      if (!nativeSessionId || nativeSessionId.length > MAX_SESSION_ID_LENGTH) return;
      if (!load(resolveFilePath)) return;
      const next = sanitizeState(rawState);
      if (!next) return;
      const previous = entries.get(nativeSessionId);
      const flush = shouldFlush(previous, next);
      entries.delete(nativeSessionId);
      entries.set(nativeSessionId, {
        ...next,
        flushedPeakTokens: previous?.flushedPeakTokens ?? 0,
        flushedPending: previous?.flushedPending ?? false,
      });
      if (entries.size > MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      if (flush) save();
    },
    delete(nativeSessionId: string): void {
      if (!nativeSessionId) return;
      if (!load(resolveFilePath)) return;
      if (entries.delete(nativeSessionId)) save();
    },
  };
}

/** Tests only: clear in-memory watermarks so reload semantics can be tested cleanly. */
export function resetPluginEngineContextWatermarkStoreForTests(): void {
  entries.clear();
  loadedFile = null;
}
