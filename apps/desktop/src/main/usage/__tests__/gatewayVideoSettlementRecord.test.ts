import { describe, expect, it } from 'vitest';
import { planGatewayVideoSettlementWrite, type GatewayVideoSettlementBinding, type GatewayVideoSettlementRecord } from '../gatewayVideoSettlementRecord.js';
import type { GatewayVideoBillingProjection } from '../gatewayVideoSettlementHeader.js';

const binding: GatewayVideoSettlementBinding = {
  owner: 'cn:synthetic-owner-a', taskId: 'test-task', gatewayOrigin: 'https://gateway.example',
  pollPath: '/v1/videos/test-task', model: 'test-model', sessionId: 'original-session',
  userClientId: 'original-user-message', createdAt: 1000,
};
const pending = { mode: 'final', settlement: { ref: 'ref-1', currency: 'CNY', state: 'pending' } } as const satisfies GatewayVideoBillingProjection;
const complete = { mode: 'final', settlement: {
  ...pending.settlement, state: 'complete', chargedAmount: '0.00000000123456789',
  settlementId: 'id-1', outcome: 'succeeded',
} } as const satisfies GatewayVideoBillingProjection;
const previous: GatewayVideoSettlementRecord = {
  binding, settlement: pending.settlement, observedAt: 2000, attempt: 3, nextCheckAt: 3000,
};
const input = {
  previous: null, binding, incoming: pending, observedAt: 2000, nextCheckAt: 32000, allowRegistration: true,
};

describe('immutable original video settlement binding', () => {
  it('registers only a final response from the original creation action', () => {
    expect(planGatewayVideoSettlementWrite(input)).toEqual({
      kind: 'insert', record: { binding, settlement: pending.settlement, observedAt: 2000, attempt: 0, nextCheckAt: 32000 },
    });
    expect(planGatewayVideoSettlementWrite({ ...input, allowRegistration: false })).toEqual({ kind: 'ignore' });
    expect(planGatewayVideoSettlementWrite({ ...input, incoming: { mode: 'unknown' } })).toEqual({ kind: 'ignore' });
    expect(planGatewayVideoSettlementWrite({ ...input, incoming: { mode: 'legacy' } })).toEqual({ kind: 'ignore' });
  });

  it('registers an already complete creation exactly, without queuing a retry', () => {
    expect(planGatewayVideoSettlementWrite({ ...input, incoming: complete })).toEqual({
      kind: 'insert', record: { binding, settlement: complete.settlement, observedAt: 2000, attempt: 0, nextCheckAt: null },
    });
  });

  it('completes an existing binding without rebinding the charge to the later user turn or device', () => {
    expect(planGatewayVideoSettlementWrite({
      ...input, previous, binding: { ...binding, sessionId: 'other', userClientId: 'later' },
      incoming: complete, observedAt: 4000,
    })).toEqual({
      kind: 'complete', record: { ...previous, settlement: complete.settlement, observedAt: 4000, nextCheckAt: null },
    });
  });

  it.each([
    { binding: { ...binding, owner: 'cn:other-owner' }, reason: 'owner' },
    { binding: { ...binding, taskId: 'other-task' }, reason: 'task' },
    { binding: { ...binding, gatewayOrigin: 'https://other.example' }, reason: 'task' },
    { binding: { ...binding, pollPath: '/v1/videos/other-task' }, reason: 'task' },
  ] as const)('rejects a ref already bound to another owner or task: $reason', ({ binding, reason }) => {
    expect(planGatewayVideoSettlementWrite({ ...input, previous, binding, incoming: complete })).toEqual({
      kind: 'conflict', reason,
    });
  });

  it('rejects mismatched ref or frozen currency, even on a complete response', () => {
    expect(planGatewayVideoSettlementWrite({ ...input, previous,
      incoming: { mode: 'final', settlement: { ...complete.settlement, ref: 'other' } },
    })).toEqual({ kind: 'conflict', reason: 'ref' });
    expect(planGatewayVideoSettlementWrite({ ...input, previous,
      incoming: { mode: 'final', settlement: { ...complete.settlement, currency: 'USD' } },
    })).toEqual({ kind: 'conflict', reason: 'currency' });
  });

  it('ignores repeated complete, missing mode, and reordered pending; rejects contradictory complete', () => {
    const settled = { ...previous, settlement: complete.settlement, nextCheckAt: null };
    for (const incoming of [pending, complete, { mode: 'unknown' }, { mode: 'legacy' }] as const) {
      expect(planGatewayVideoSettlementWrite({ ...input, previous: settled, incoming })).toEqual({ kind: 'ignore' });
    }
    expect(planGatewayVideoSettlementWrite({ ...input, previous: settled,
      incoming: { mode: 'final', settlement: { ...complete.settlement, chargedAmount: '0' } },
    })).toEqual({ kind: 'conflict', reason: 'complete' });
  });
});
