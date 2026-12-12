import type { PermissionMode } from '@cindy/maker-core';
import type { ResponseObserver, ResponseObserverCtx } from '@cindy/anthropic-compat-proxy';

const CLASSIFIER_SYSTEM_PREFIX = 'You are a security monitor for autonomous AI coding agents.';

export interface ClaudeAutoClassifierUnavailableSignal {
  sessionId: string;
  agentKind?: 'claude-code' | 'codex';
  status: number;
}

interface FallbackSession {
  agentKind: string;
  useCindyAutoReviewFallback?(): Promise<void>;
}

interface FallbackLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface ClaudeAutoPermissionFallbackDeps {
  getSession(sessionId: string): FallbackSession | undefined;
  getSessionMeta(sessionId: string): Promise<{ permissionMode?: PermissionMode } | null>;
  logger: FallbackLogger;
}

type UnavailableListener = (signal: ClaudeAutoClassifierUnavailableSignal) => void;
let unavailableListener: UnavailableListener = () => {};

export function setClaudeAutoClassifierUnavailableListener(listener: UnavailableListener): void {
  unavailableListener = listener;
}

export function notifyAutoPermissionClassifierUnavailable(
  signal: ClaudeAutoClassifierUnavailableSignal,
): void {
  unavailableListener(signal);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const ATTRIBUTION_SYSTEM_BLOCK_PREFIX = 'x-anthropic-billing-header:';

function classifierIdentityText(system: unknown): string | null {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return null;
  for (const block of system) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') {
      return null;
    }
    if (block.text.startsWith(ATTRIBUTION_SYSTEM_BLOCK_PREFIX)) continue;
    return block.text;
  }
  return null;
}

const CLASSIFIER_MAX_TOKENS_CEILING = 16384;

export function isClaudeAutoClassifierRequest(requestBody: Buffer): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(requestBody.toString('utf8'));
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  if (typeof parsed.max_tokens !== 'number' || parsed.max_tokens > CLASSIFIER_MAX_TOKENS_CEILING) {
    return false;
  }
  return classifierIdentityText(parsed.system)?.startsWith(CLASSIFIER_SYSTEM_PREFIX) === true;
}

const TRANSIENT_EPISODE_MS = 30_000;
const TRANSIENT_WINDOW_MS = 10 * 60_000;
const TRANSIENT_EPISODE_THRESHOLD = 3;
const TRANSIENT_TRACKER_MAX_SESSIONS = 256;

function isTransientClassifierStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

interface ClassifierObserverLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

interface ClassifierObserverCounters {
  classifierFailures: number;
  errorsMissingSessionHeader: number;
  errorsUnresolvedSession: number;
  errorsNotClassifier: number;
  recoveryMissingSessionHeader: number;
}

const OBSERVER_WARN_THROTTLE_MS = 60_000;

const OBSERVER_SNAPSHOT_INTERVAL_MS = 30 * 60_000;

export function createClaudeAutoClassifierFailureObserver(
  resolveSessionId: (sdkSessionId: string) => string | null,
  opts: { now?: () => number; logger?: ClassifierObserverLogger } = {},
): ResponseObserver {
  const now = opts.now ?? Date.now;
  const logger = opts.logger;
  const transientEpisodes = new Map<string, number[]>();
  const counters: ClassifierObserverCounters = {
    classifierFailures: 0,
    errorsMissingSessionHeader: 0,
    errorsUnresolvedSession: 0,
    errorsNotClassifier: 0,
    recoveryMissingSessionHeader: 0,
  };
  const lastLogAt = new Map<string, number>();
  const logThrottled = (
    level: 'warn' | 'info',
    reason: string,
    fields: Record<string, unknown>,
    intervalMs: number = OBSERVER_WARN_THROTTLE_MS,
  ): void => {
    if (!logger) return;
    const ts = now();
    const last = lastLogAt.get(reason);
    if (last !== undefined && ts - last < intervalMs) return;
    lastLogAt.set(reason, ts);
    logger[level](`auto classifier failure observer: ${reason}`, {
      ...fields,
      counters: { ...counters },
    });
  };
  const warnThrottled = (reason: string, fields: Record<string, unknown>): void =>
    logThrottled('warn', reason, fields);
  const infoThrottled = (reason: string, fields: Record<string, unknown>, intervalMs: number): void =>
    logThrottled('info', reason, fields, intervalMs);
  const snapshotTallies = (status: number): void => {
    infoThrottled(
      'classifier observation snapshot',
      { status },
      OBSERVER_SNAPSHOT_INTERVAL_MS,
    );
  };

  return (ctx: ResponseObserverCtx) => {
    if (ctx.status < 400) {
      if (transientEpisodes.size === 0) return undefined;
      const sdkSessionId = ctx.requestHeaders['x-claude-code-session-id'];
      if (!sdkSessionId) {
        if (ctx.status >= 200 && ctx.status < 300 && isClaudeAutoClassifierRequest(ctx.requestBody)) {
          counters.recoveryMissingSessionHeader += 1;
          warnThrottled('success response without session header; recovery reset skipped', {
            status: ctx.status,
            trackedSessions: transientEpisodes.size,
          });
        }
        return undefined;
      }
      const episodes = transientEpisodes.get(sdkSessionId);
      if (!episodes) return undefined;
      const ts = now();
      if (episodes.length === 0 || ts - episodes[episodes.length - 1] > TRANSIENT_WINDOW_MS) {
        transientEpisodes.delete(sdkSessionId);
        return undefined;
      }
      if (ctx.status >= 200 && ctx.status < 300 && isClaudeAutoClassifierRequest(ctx.requestBody)) {
        transientEpisodes.delete(sdkSessionId);
      }
      return undefined;
    }
    if (!isClaudeAutoClassifierRequest(ctx.requestBody)) {
      counters.errorsNotClassifier += 1;
      snapshotTallies(ctx.status);
      return undefined;
    }
    const sdkSessionId = ctx.requestHeaders['x-claude-code-session-id'];
    if (!sdkSessionId) {
      counters.errorsMissingSessionHeader += 1;
      warnThrottled('error response without session header; classifier failure unattributable', {
        status: ctx.status,
      });
      return undefined;
    }
    const sessionId = resolveSessionId(sdkSessionId);
    if (!sessionId) {
      counters.errorsUnresolvedSession += 1;
      warnThrottled('error response with unresolvable sdk session id', {
        status: ctx.status,
        sdkSessionId,
      });
      return undefined;
    }
    counters.classifierFailures += 1;
    snapshotTallies(ctx.status);

    if (isTransientClassifierStatus(ctx.status)) {
      const ts = now();
      let episodes = transientEpisodes.get(sdkSessionId);
      if (!episodes) {
        if (transientEpisodes.size >= TRANSIENT_TRACKER_MAX_SESSIONS) {
          for (const [key, starts] of transientEpisodes) {
            if (starts.length === 0 || ts - starts[starts.length - 1] > TRANSIENT_WINDOW_MS) {
              transientEpisodes.delete(key);
            }
          }
          if (transientEpisodes.size >= TRANSIENT_TRACKER_MAX_SESSIONS) {
            const oldest = transientEpisodes.keys().next().value;
            if (oldest !== undefined) transientEpisodes.delete(oldest);
          }
        }
        episodes = [];
        transientEpisodes.set(sdkSessionId, episodes);
      }
      while (episodes.length > 0 && ts - episodes[0] > TRANSIENT_WINDOW_MS) {
        episodes.shift();
      }
      if (episodes.length === 0 || ts - episodes[episodes.length - 1] >= TRANSIENT_EPISODE_MS) {
        episodes.push(ts);
      }
      if (episodes.length < TRANSIENT_EPISODE_THRESHOLD) return undefined;
    }

    transientEpisodes.delete(sdkSessionId);

    logger?.info('auto classifier failure escalated; notifying fallback coordinator', {
      sessionId,
      status: ctx.status,
      counters: { ...counters },
    });

    try {
      notifyAutoPermissionClassifierUnavailable({
        sessionId,
        agentKind: 'claude-code',
        status: ctx.status,
      });
    } catch {
    }
    return undefined;
  };
}

interface FallbackCounters {
  detected: number;
  switched: number;
  dedupedRetries: number;
  skippedNotAuto: number;
  skippedNonClaude: number;
  skippedUnsupported: number;
  failed: number;
}

export function createClaudeAutoPermissionFallbackCoordinator(
  deps: ClaudeAutoPermissionFallbackDeps,
): (signal: ClaudeAutoClassifierUnavailableSignal) => Promise<boolean> {
  const inFlight = new Set<string>();
  const counters: FallbackCounters = {
    detected: 0,
    switched: 0,
    dedupedRetries: 0,
    skippedNotAuto: 0,
    skippedNonClaude: 0,
    skippedUnsupported: 0,
    failed: 0,
  };

  return async (signal) => {
    const signalAgentKind = signal.agentKind ?? 'claude-code';
    counters.detected += 1;
    if (inFlight.has(signal.sessionId)) {
      counters.dedupedRetries += 1;
      return false;
    }
    inFlight.add(signal.sessionId);
    try {
      const before = await deps.getSessionMeta(signal.sessionId);
      if (before?.permissionMode !== 'auto') {
        counters.skippedNotAuto += 1;
        return false;
      }

      const session = deps.getSession(signal.sessionId);
      if (!session || session.agentKind !== signalAgentKind) {
        counters.skippedNonClaude += 1;
        return false;
      }
      if (!session.useCindyAutoReviewFallback) {
        counters.skippedUnsupported += 1;
        return false;
      }
      await session.useCindyAutoReviewFallback();
      counters.switched += 1;
      deps.logger.info('auto permission classifier unavailable; session kept on Auto with Cindy fallback', {
        sessionId: signal.sessionId,
        agentKind: signalAgentKind,
        status: signal.status,
        counters: { ...counters },
      });
      return true;
    } catch (error) {
      counters.failed += 1;
      deps.logger.warn('auto permission fallback failed', {
        sessionId: signal.sessionId,
        status: signal.status,
        error: error instanceof Error ? error.message : String(error),
        counters: { ...counters },
      });
      return false;
    } finally {
      inFlight.delete(signal.sessionId);
    }
  };
}
