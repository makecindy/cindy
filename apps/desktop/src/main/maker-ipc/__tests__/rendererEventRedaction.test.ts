import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core';
import { readHostTurn } from '@cindy/maker-shared';
import { redactEventForRenderer } from '../rendererEventRedaction.js';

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
