import { describe, expect, it, vi } from 'vitest';
import { recoverOneVideoSettlement, type VideoSettlementRecoveryPorts } from '../gatewayVideoSettlementRecovery.js';
import type { GatewayVideoSettlementRecord } from '../gatewayVideoSettlementRecord.js';
import { VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS } from '../gatewayVideoSettlementPoll.js';

const createdAt = 1000;
const pending: GatewayVideoSettlementRecord = {
  binding: { owner: 'test-owner', model: 'test-video', taskId: 'video-1',
    gatewayOrigin: 'https://gateway.example', pollPath: '/v1/videos/video-1',
    createdAt, sessionId: 'original-task' },
  settlement: { ref: 'ref-1', currency: 'CNY', state: 'pending' },
  observedAt: createdAt, attempt: 0, nextCheckAt: 31_000,
};
function fixture(record = pending) {
  let now = 31_000;
  let ownerCurrent = true;
  const ports = {
    now: () => now,
    isCurrent: () => ownerCurrent,
    getNextDue: vi.fn(async () => record),
    fetch: vi.fn<VideoSettlementRecoveryPorts['fetch']>(async () => ({ projection: { mode: 'unknown' } })),
    observe: vi.fn<VideoSettlementRecoveryPorts['observe']>(async () => 'pending'),
    defer: vi.fn<VideoSettlementRecoveryPorts['defer']>(async () => undefined),
  };
  return { ports, setNow: (value: number) => { now = value; },
    changeOwner: () => { ownerCurrent = false; } };
}

describe('bounded video settlement recovery pass', () => {
  it('reschedules absent headers without inventing a zero charge or losing the original task', async () => {
    const { ports } = fixture();
    expect(await recoverOneVideoSettlement(ports)).toEqual({ processed: true });
    expect(ports.observe).toHaveBeenCalledExactlyOnceWith(pending, { mode: 'unknown' });
    expect(ports.defer).toHaveBeenCalledExactlyOnceWith(pending, { attempt: 1, nextCheckAt: 91_000 });
  });

  it('stops querying once the settlement is completed, even if the media itself could not be downloaded', async () => {
    const { ports } = fixture();
    const projection = { mode: 'final', settlement: { ...pending.settlement, state: 'complete',
      chargedAmount: '0', settlementId: 'id', outcome: 'timeout' } } as const;
    ports.fetch.mockResolvedValue({ projection });
    ports.observe.mockResolvedValue('complete');
    expect(await recoverOneVideoSettlement(ports)).toEqual({ processed: true });
    expect(ports.observe).toHaveBeenCalledExactlyOnceWith(pending, projection);
    expect(ports.defer).not.toHaveBeenCalled();
  });

  it('does not write an in-flight lookup result after the owner changes', async () => {
    const f = fixture();
    f.ports.fetch.mockImplementation(async () => { f.changeOwner(); return { projection: { mode: 'unknown' } }; });
    expect(await recoverOneVideoSettlement(f.ports)).toEqual({ processed: false });
    expect(f.ports.observe).not.toHaveBeenCalled();
    expect(f.ports.defer).not.toHaveBeenCalled();
  });

  it('retains pending but stops when the query age or attempts are exhausted', async () => {
    const aged = fixture();
    aged.setNow(createdAt + VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS);
    expect(await recoverOneVideoSettlement(aged.ports)).toEqual({ processed: true });
    expect(aged.ports.fetch).not.toHaveBeenCalled();
    expect(aged.ports.defer).toHaveBeenCalledWith(pending, { attempt: 0, nextCheckAt: null });
    const last = { ...pending, attempt: 9 };
    const f = fixture(last);
    await recoverOneVideoSettlement(f.ports);
    expect(f.ports.defer).toHaveBeenCalledWith(last, { attempt: 10, nextCheckAt: null });
  });

  it('honors a server retry deadline and does not retry an identity conflict', async () => {
    const { ports } = fixture();
    ports.fetch.mockResolvedValue({ projection: { mode: 'unknown' }, retryAt: 600_000 });
    expect(await recoverOneVideoSettlement(ports)).toEqual({ processed: true, retryAt: 600_000 });
    expect(ports.defer).toHaveBeenCalledWith(pending, { attempt: 1, nextCheckAt: 600_000 });
    ports.observe.mockResolvedValue('conflict');
    await recoverOneVideoSettlement(ports);
    expect(ports.defer).toHaveBeenLastCalledWith(pending, { attempt: 1, nextCheckAt: null });
  });
});
