import type { ResponseObserver } from '@cindy/anthropic-compat-proxy';

import {
  parseClaudeUnifiedRateLimitHeaders,
  type ClaudeSubscriptionUsageSnapshot,
} from '../../shared/claudeSubscriptionUsage.js';

type ClaudeRateLimitHeadersListener = (
  snapshot: ClaudeSubscriptionUsageSnapshot,
  requestBearerToken: string | null,
) => boolean | void;

let _listener: ClaudeRateLimitHeadersListener | null = null;
export function setClaudeRateLimitHeadersListener(fn: ClaudeRateLimitHeadersListener): void {
  _listener = fn;
}

let _lastSignature: string | null = null;

let _lastUpstreamBase: string | null = null;
let _lastUpstreamIsAnthropic = false;

function isAnthropicDirectUpstream(upstreamBase: string): boolean {
  if (upstreamBase === _lastUpstreamBase) return _lastUpstreamIsAnthropic;
  let isAnthropic = false;
  try {
    isAnthropic = new URL(upstreamBase).hostname === 'api.anthropic.com';
  } catch {
    isAnthropic = false;
  }
  _lastUpstreamBase = upstreamBase;
  _lastUpstreamIsAnthropic = isAnthropic;
  return isAnthropic;
}

function snapshotSignature(s: ClaudeSubscriptionUsageSnapshot): string {
  return [
    s.fiveHour?.utilization ?? '',
    s.fiveHour?.resetsAt ?? '',
    s.sevenDay?.utilization ?? '',
    s.sevenDay?.resetsAt ?? '',
    s.rateLimitStatus ?? '',
  ].join('|');
}

export function resetClaudeRateLimitHeadersDedup(): void {
  _lastSignature = null;
}

function extractBearerToken(requestHeaders: Readonly<Record<string, string>>): string | null {
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (name.toLowerCase() !== 'authorization') continue;
    return typeof value === 'string' && value.startsWith('Bearer ')
      ? value.slice('Bearer '.length)
      : null;
  }
  return null;
}

export function recordClaudeRateLimitHeaders(input: {
  upstreamBase: string;
  responseHeaders: Readonly<Record<string, string>>;
  requestHeaders: Readonly<Record<string, string>>;
}): void {
  if (!isAnthropicDirectUpstream(input.upstreamBase)) return;
  const listener = _listener;
  if (!listener) return;

  const snapshot = parseClaudeUnifiedRateLimitHeaders(input.responseHeaders, Date.now());
  if (!snapshot) return;

  const requestBearerToken = extractBearerToken(input.requestHeaders);

  const signature = `${requestBearerToken ?? ''}|${snapshotSignature(snapshot)}`;
  if (signature === _lastSignature) return;

  try {
    const accepted = listener(snapshot, requestBearerToken) !== false;
    if (accepted) _lastSignature = signature;
  } catch {
  }
}

export function createClaudeRateLimitHeadersObserver(): ResponseObserver {
  return (ctx) => {
    recordClaudeRateLimitHeaders({
      upstreamBase: ctx.upstreamBase,
      responseHeaders: ctx.responseHeaders,
      requestHeaders: ctx.requestHeaders,
    });
    return undefined;
  };
}

export function composeResponseObservers(
  ...observers: ResponseObserver[]
): ResponseObserver {
  return (ctx) => {
    const sinks = observers
      .map((observer) => {
        try {
          return observer(ctx) ?? null;
        } catch {
          return null;
        }
      })
      .filter((sink): sink is NonNullable<typeof sink> => Boolean(sink));
    if (sinks.length === 0) return undefined;
    if (sinks.length === 1) return sinks[0];
    return {
      onData: (chunk) => {
        for (const sink of sinks) sink.onData?.(chunk);
      },
      onEnd: () => {
        for (const sink of sinks) sink.onEnd?.();
      },
      onError: (err) => {
        for (const sink of sinks) sink.onError?.(err);
      },
    };
  };
}
