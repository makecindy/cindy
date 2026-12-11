import type { MediaToolResultPayload } from '@cindy/mcps';
import { createLogger } from '../logger.js';

const log = createLogger('mediaToolResultFallback');

interface PendingEntry extends MediaToolResultPayload {
  ts: number;
  consumed: boolean;
}

const TTL_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 50;

const pending: PendingEntry[] = [];

function sweep(): void {
  const cutoff = Date.now() - TTL_MS;
  for (let i = pending.length - 1; i >= 0; i--) {
    if (pending[i].consumed || pending[i].ts < cutoff) pending.splice(i, 1);
  }
  while (pending.length > MAX_ENTRIES) pending.shift();
}

export function recordMediaToolResult(payload: MediaToolResultPayload): void {
  try {
    sweep();
    pending.push({ ...payload, ts: Date.now(), consumed: false });
    log.debug('media tool result recorded', {
      keys: Object.keys(payload.args),
      bytes: payload.resultText.length,
      poolSize: pending.length,
    });
  } catch {
  }
}

function extractCallArgs(toolUseInput: unknown): Record<string, unknown> | null {
  if (!toolUseInput || typeof toolUseInput !== 'object') return null;
  const input = toolUseInput as Record<string, unknown>;
  const inner = input.args;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
    return inner as Record<string, unknown>;
  }
  return input;
}

function argsMatch(toolUseArgs: Record<string, unknown>, payloadArgs: Record<string, unknown>): boolean {
  const keys = Object.keys(payloadArgs);
  if (keys.length === 0) return false;
  let hits = 0;
  for (const k of keys) {
    if (!(k in toolUseArgs)) continue;
    if (JSON.stringify(toolUseArgs[k]) !== JSON.stringify(payloadArgs[k])) return false;
    hits++;
  }
  return hits > 0;
}

export function takeMediaToolResult(toolUseInput: unknown): string | null {
  const toolUseArgs = extractCallArgs(toolUseInput);
  if (!toolUseArgs) return null;
  for (let i = pending.length - 1; i >= 0; i--) {
    const entry = pending[i];
    if (entry.consumed || Date.now() - entry.ts > TTL_MS) continue;
    if (argsMatch(toolUseArgs, entry.args)) {
      entry.consumed = true;
      log.info('media tool result reclaimed for echo-less tool_use', {
        keys: Object.keys(entry.args),
        bytes: entry.resultText.length,
      });
      return entry.resultText;
    }
  }
  return null;
}

export function __resetMediaToolResultPoolForTesting(): void {
  pending.length = 0;
}
