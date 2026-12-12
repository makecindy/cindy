import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core';
import { readHostTurn } from '@cindy/maker-shared';
import {
  HOST_TURN_RUNTIME_CACHE_MAX_ENTRIES,
  getHostTurnRuntimeCacheSizeForTesting,
  hostTurnFor,
  redactEventForRenderer,
  resetHostTurnRuntimeCacheForTesting,
} from '../rendererEventRedaction.js';

function turnEvent(patch: Partial<AgentEvent>): AgentEvent {
  return { type: 'status', data: { isRunning: true }, sessionInstanceId: 'instance-1', sessionTurnGeneration: 3, ...patch };
}

describe('redactEventForRenderer host turn', () => {
  it('stamps an opaque runtime and the turn sequence without exposing the host identity', () => {
    const boundary = redactEventForRenderer(turnEvent({}));
    expect(readHostTurn(boundary)).toEqual(boundary.hostTurn);
    expect(boundary.hostTurn?.seq).toBe(3);
    expect(JSON.stringify(boundary)).not.toContain('instance-1');
    expect(boundary.sessionInstanceId).toBeUndefined();
    expect(boundary.sessionTurnGeneration).toBeUndefined();
    for (const type of ['done', 'error'] as const) {
      expect(redactEventForRenderer(turnEvent({ type })).hostTurn).toEqual(boundary.hostTurn);
    }
  });

  it('keeps the runtime across turns and changes it with the session instance', () => {
    const current = redactEventForRenderer(turnEvent({})).hostTurn;
    expect(redactEventForRenderer(turnEvent({ sessionTurnGeneration: 4 })).hostTurn)
      .toEqual({ runtime: current?.runtime, seq: 4 });
    expect(redactEventForRenderer(turnEvent({ sessionInstanceId: 'instance-2' })).hostTurn?.runtime)
      .not.toBe(current?.runtime);
  });

  it.each<Partial<AgentEvent>>([
    { type: 'text', data: { text: 'hi' } },
    { turnScope: 'background' },
    { sessionInstanceId: undefined },
    { sessionTurnGeneration: undefined },
    { sessionTurnGeneration: 0 },
  ])('leaves events outside a foreground turn unstamped: %j', (patch) => {
    expect('hostTurn' in redactEventForRenderer(turnEvent(patch))).toBe(false);
  });

  it('replaces a forwarded stamp with the local host turn', () => {
    const local = redactEventForRenderer(turnEvent({})).hostTurn;
    const forwarded = { runtime: 'forwarded', seq: 9 };
    expect(redactEventForRenderer(turnEvent({ hostTurn: forwarded })).hostTurn).toEqual(local);
    expect('hostTurn' in redactEventForRenderer(turnEvent({ hostTurn: forwarded, turnScope: 'background' }))).toBe(false);
  });
});

describe('hostTurnFor LRU digest cache', () => {
  beforeEach(() => {
    resetHostTurnRuntimeCacheForTesting();
  });

  it('matches SHA-256 base64url digest and caches static sessionInstanceId', () => {
    const instanceId = 'instance-cache-hit';
    const expected = createHash('sha256').update(instanceId).digest('base64url').slice(0, 22);

    const first = hostTurnFor(turnEvent({ sessionInstanceId: instanceId, sessionTurnGeneration: 1 }));
    const second = hostTurnFor(turnEvent({ sessionInstanceId: instanceId, sessionTurnGeneration: 2 }));

    expect(first).toEqual({ runtime: expected, seq: 1 });
    expect(second).toEqual({ runtime: expected, seq: 2 });
    expect(getHostTurnRuntimeCacheSizeForTesting()).toBe(1);
  });

  it('bounds cache growth at HOST_TURN_RUNTIME_CACHE_MAX_ENTRIES and preserves deterministic digests after eviction', () => {
    const firstId = 'instance-0';
    const expectedFirst = createHash('sha256').update(firstId).digest('base64url').slice(0, 22);
    expect(hostTurnFor(turnEvent({ sessionInstanceId: firstId }))?.runtime).toBe(expectedFirst);

    const total = HOST_TURN_RUNTIME_CACHE_MAX_ENTRIES + 40;
    for (let i = 1; i < total; i += 1) {
      const id = `instance-${i}`;
      const mark = hostTurnFor(turnEvent({ sessionInstanceId: id, sessionTurnGeneration: i }));
      expect(mark?.seq).toBe(i);
      expect(mark?.runtime).toHaveLength(22);
    }

    expect(getHostTurnRuntimeCacheSizeForTesting()).toBe(HOST_TURN_RUNTIME_CACHE_MAX_ENTRIES);
    expect(hostTurnFor(turnEvent({ sessionInstanceId: firstId }))?.runtime).toBe(expectedFirst);
    expect(getHostTurnRuntimeCacheSizeForTesting()).toBe(HOST_TURN_RUNTIME_CACHE_MAX_ENTRIES);
  });
});
