import { describe, expect, it } from 'vitest';
import { parsePerformanceReplyReceipt } from '../performanceReplyReceipt';

describe('local final-layout receipt schema', () => {
  const final = { stage: 'final-layout', recordingId: 'fixture', sessionId: 'session',
    persistId: 'row', commitEpochMs: 1_700_000_000_000, rendererLagMs: 0 };
  it('preserves zero lag and the older ingress schema', () => {
    expect(parsePerformanceReplyReceipt(final, 'fixture')).toEqual(final);
    expect(parsePerformanceReplyReceipt(final, 'old-recording')).toBeNull();
    expect(parsePerformanceReplyReceipt(final, null)).toBeNull();
    const old = { stage: 'ingress', sessionId: 'session', persistId: 'row' };
    expect(parsePerformanceReplyReceipt(old)).toEqual(old);
  });
  it.each([
    { text: 'not allowed' }, { sessionTurnGeneration: 1 }, { turnAttemptToken: 1 },
    { recordingId: null }, { recordingId: 'x\ny' }, { commitEpochMs: Infinity },
    { rendererLagMs: -1 }, { rendererLagMs: 120001 },
  ])('rejects extra fields and invalid clocks or identity', patch => {
    expect(parsePerformanceReplyReceipt({ ...final, ...patch })).toBeNull();
  });
});
