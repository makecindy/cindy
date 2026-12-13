import { describe, expect, it } from 'vitest';
import type { ModelGroupCandidate } from '../../../shared/modelGroups.js';
import { beginRouteObservation, observeRouteEvent, routeQualityPenalty } from '../routeQuality.js';
import { pickModelGroupCandidate } from '../pick.js';

const source: ModelGroupCandidate = { agentKind: 'codex', providerId: 'a', model: 'gpt' };
const other: ModelGroupCandidate = { ...source, providerId: 'b' };
const failed = { type: 'error', sessionTurnGeneration: 1, data: { errorStatus: 503 } } as const;
const done = { type: 'done', sessionTurnGeneration: 1, data: {} } as const;

describe('local source quality', () => {
  it('steers automatic peers away from an outage without promoting reserves or changing ordered routes', () => {
    const session = {};
    beginRouteObservation(session, 1, 'outage', source, 0);
    observeRouteEvent(session, failed, false, 1000);
    const select = (strategy: 'expiring' | 'order', backup: ModelGroupCandidate, now = 1000) => {
      const candidates = [source, backup];
      return pickModelGroupCandidate({ id: 'r', name: 'test', strategy, candidates }, candidates.map(candidate => ({
        modelName: 'GPT', sourceName: candidate.providerId, windows: null, available: true,
        qualityPenalty: routeQualityPenalty('outage', candidate, now),
      })), { now }).index;
    };
    expect(select('expiring', other)).toBe(1);
    expect(select('expiring', { ...other, tier: 'secondary' })).toBe(0);
    expect(select('order', other)).toBe(0);
    expect(select('expiring', other, 2_000_000)).toBe(0);
  });

  it('ignores late generations, background work and errors unrelated to upstream health', () => {
    const session = {};
    beginRouteObservation(session, 2, 'late', source, 0);
    observeRouteEvent(session, failed, false, 10);
    observeRouteEvent(session, { ...failed, sessionTurnGeneration: 2, turnScope: 'background' }, false, 20);
    observeRouteEvent(session, { ...failed, sessionTurnGeneration: 2, data: { errorStatus: 401 } }, false, 30);
    expect(routeQualityPenalty('late', source, 30)).toBe(0);
  });

  it('scores slow first output and recovered retries, not a long tool run after timely output', () => {
    const run = (scope: string, startMs: number, retry: boolean) => {
      const session = {};
      beginRouteObservation(session, 1, scope, source, 0);
      if (retry) observeRouteEvent(session, { ...failed, data: { willRetry: true, retryAttempt: 2 } }, false, 100);
      observeRouteEvent(session, { type: 'tool_use', sessionTurnGeneration: 1, data: {} }, false, startMs);
      observeRouteEvent(session, done, true, 100_000);
      return routeQualityPenalty(scope, source, 100_000);
    };
    expect(run('slow', 40_000, false)).toBeGreaterThan(0);
    expect(run('retry', 1000, true)).toBeGreaterThan(0);
    expect(run('fast', 1000, false)).toBe(0);
  });

  it('isolates local owners, models, engines and remote sources and recovers after a successful turn', () => {
    const session = {};
    beginRouteObservation(session, 1, 'local', source, 0);
    observeRouteEvent(session, { ...failed, data: { reason: 'upstream_response_idle_timeout' } }, false, 1000);
    const outage = routeQualityPenalty('local', source, 1000);
    expect(outage).toBeGreaterThan(0);
    expect(routeQualityPenalty('others', source, 1000)).toBe(0);
    expect(routeQualityPenalty('local', { ...source, agentDeviceId: 'remote' }, 1000)).toBe(0);
    expect(routeQualityPenalty('local', { ...source, agentKind: 'pi' }, 1000)).toBe(0);
    expect(routeQualityPenalty('local', { ...source, model: 'other' }, 1000)).toBe(0);
    beginRouteObservation(session, 2, 'local', source, 2000);
    observeRouteEvent(session, { type: 'thinking', sessionTurnGeneration: 2, data: { text: 'ok' } }, false, 2100);
    observeRouteEvent(session, { ...done, sessionTurnGeneration: 2 }, true, 2500);
    expect(routeQualityPenalty('local', source, 2500)).toBeLessThan(outage * 0.6);
  });
});
