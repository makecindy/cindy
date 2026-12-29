import type { AgentEvent } from '@cindy/maker-core';
import type { ModelGroupCandidate } from '../../shared/modelGroups.js';
import { clearRouteSourceFailure } from './sourceCooldown.js';

type Source = Pick<ModelGroupCandidate, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'accountId'>;

interface Observation {
  generation: number;
  scope: string;
  source: Source;
  key: string | null;
  startedAt: number;
  firstOutputMs?: number;
  retries: number;
}

const recent = new Map<string, { penalty: number; at: number }>();
const active = new WeakMap<object, Observation>();
const MAX_SOURCES = 256;
const HALF_LIFE_MS = 5 * 60_000;
const MAX_PENALTY = 0.35;

function sourceKey(scope: string, source: Source): string {
  return JSON.stringify([scope, source.agentKind, source.providerId, source.model]);
}

function decayedPenalty(key: string, now: number): number {
  const sample = recent.get(key);
  if (!sample || now < sample.at || now - sample.at >= 6 * HALF_LIFE_MS) return 0;
  return sample.penalty * 2 ** ((sample.at - now) / HALF_LIFE_MS);
}

export function routeQualityPenalty(scope: string, candidate: Source, now: number): number {
  return candidate.agentDeviceId ? 0 : decayedPenalty(sourceKey(scope, candidate), now);
}

export function beginRouteObservation(
  session: object,
  generation: number,
  scope: string,
  source: Source,
  now = Date.now(),
): void {
  if (!source.providerId || !source.model) return;
  if (active.get(session)?.generation === generation) return;
  active.set(session, {
    scope,
    source,
    key: source.agentDeviceId ? null : sourceKey(scope, source),
    generation,
    startedAt: now,
    retries: 0,
  });
}

const upstreamFailures = new Set([
  'upstream-overload', 'acp-overloaded', 'provider_server_error', 'upstream_response_idle_timeout',
  'turn_no_event_timeout', 'codex_reconnect_stalled', 'upstream-stream-interrupted', 'upstream-server-error',
]);

export function observeRouteEvent(
  session: object,
  event: AgentEvent,
  successfulDone: boolean,
  now = Date.now(),
): void {
  const turn = active.get(session);
  if (!turn || turn.generation !== event.sessionTurnGeneration || event.turnScope === 'background') return;
  const data = event.data as Record<string, unknown> | null;
  if (event.type === 'error') {
    if (data?.isTerminal === false || (data?.isTerminal !== true && data?.willRetry === true)) {
      if (data.willRetry === true || data.retryProgressOnly === true) {
        const attempt = data.retryAttempt;
        turn.retries = Math.max(turn.retries, typeof attempt === 'number' && Number.isFinite(attempt) ? Math.max(1, attempt) : 1);
      }
      return;
    }
    active.delete(session);
    if (!(data?.sdkError === 'server_error' || (typeof data?.reason === 'string' && upstreamFailures.has(data.reason))
       || (typeof data?.errorStatus === 'number' && [500, 502, 503, 504, 529].includes(data.errorStatus)))) return;
  } else if (event.type === 'done') {
    if (!successfulDone) return;
    active.delete(session);
    clearRouteSourceFailure(turn.scope, turn.source);
    if (!turn.key || turn.firstOutputMs == null) return;
  } else {
    if (turn.firstOutputMs === undefined && (event.type === 'tool_use'
      || ((event.type === 'text' || event.type === 'thinking') && typeof data?.text === 'string' && data.text.trim()))) {
      turn.firstOutputMs = now - turn.startedAt;
    }
    return;
  }

  if (!turn.key) return;
  const slowStart = Math.min(0.12, Math.max(0, (turn.firstOutputMs ?? 0) - 10_000) / 250_000);
  const sample = event.type === 'error' ? MAX_PENALTY : slowStart + Math.min(2, turn.retries) * 0.08;
  const penalty = (decayedPenalty(turn.key, now) + sample) / 2;
  recent.delete(turn.key);
  if (penalty < 0.005) return;
  if (recent.size >= MAX_SOURCES) recent.delete(recent.keys().next().value!);
  recent.set(turn.key, { at: now, penalty });
}
