import type { UsageSnapshot } from '@cindy/maker-core';

export interface SessionLastLiveUsage {
  contextTokens: number;
  contextWindow: number;
  capturedAtMs: number;
}

export interface SessionZeroUsageFailure {
  sdkSessionId: string;
  recordedAtMs: number;
}

const lastLiveUsageBySession = new Map<string, SessionLastLiveUsage>();
const zeroUsageFailureBySession = new Map<string, SessionZeroUsageFailure>();

function positiveOrZero(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function hasPositiveTokenUsage(usage: unknown): boolean {
  if (!usage || typeof usage !== 'object') return false;
  const record = usage as Record<string, unknown>;
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheCreationTokens']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return true;
  }
  return false;
}

export function rememberSessionLastLiveUsage(
  sessionId: string,
  usage: Pick<UsageSnapshot, 'contextTokens' | 'contextWindow'> | undefined | null,
): void {
  if (!sessionId || !usage) return;
  const contextTokens = positiveOrZero(usage.contextTokens);
  const contextWindow = positiveOrZero(usage.contextWindow);
  if (contextTokens === null || contextWindow === null) return;
  lastLiveUsageBySession.set(sessionId, {
    contextTokens,
    contextWindow,
    capturedAtMs: Date.now(),
  });
  if (contextTokens > 0) {
    zeroUsageFailureBySession.delete(sessionId);
  }
}

export function rememberSessionZeroUsageFailure(
  sessionId: string,
  sdkSessionId: string | null | undefined,
  usage: Pick<UsageSnapshot, 'contextTokens'> | undefined | null,
  eventUsage?: unknown,
): void {
  if (!sessionId || !sdkSessionId || !usage) return;
  const contextTokens = positiveOrZero(usage.contextTokens);
  if (contextTokens !== 0) {
    if (contextTokens !== null && contextTokens > 0) zeroUsageFailureBySession.delete(sessionId);
    return;
  }
  if (hasPositiveTokenUsage(eventUsage)) {
    zeroUsageFailureBySession.delete(sessionId);
    return;
  }
  const previous = lastLiveUsageBySession.get(sessionId);
  if (previous && previous.contextTokens > 0) return;
  zeroUsageFailureBySession.set(sessionId, {
    sdkSessionId,
    recordedAtMs: Date.now(),
  });
}

export function hasSessionZeroUsageFailure(
  sessionId: string,
  sdkSessionId: string | null | undefined,
): boolean {
  if (!sessionId || !sdkSessionId) return false;
  const recorded = zeroUsageFailureBySession.get(sessionId);
  if (!recorded || recorded.sdkSessionId !== sdkSessionId) return false;
  const lastLive = lastLiveUsageBySession.get(sessionId);
  return !(lastLive && lastLive.contextTokens > 0);
}

export function forgetSessionZeroUsageFailure(sessionId: string): void {
  zeroUsageFailureBySession.delete(sessionId);
}

export function getSessionLastLiveUsage(sessionId: string): SessionLastLiveUsage | undefined {
  return lastLiveUsageBySession.get(sessionId);
}

export function forgetSessionLastLiveUsage(sessionId: string): void {
  lastLiveUsageBySession.delete(sessionId);
  zeroUsageFailureBySession.delete(sessionId);
}

export function _resetSessionLastLiveUsageForTests(): void {
  lastLiveUsageBySession.clear();
  zeroUsageFailureBySession.clear();
}
