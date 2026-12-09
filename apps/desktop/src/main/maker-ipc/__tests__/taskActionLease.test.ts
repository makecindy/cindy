import { describe, expect, it, vi } from 'vitest';
import { readTaskActionLeaseIds, TASK_ACTION_LEASE_MAX_IDS, TaskActionLeaseBook } from '../taskActionLease.js';

function book() {
  let at = 1_000;
  const waits: Array<{ resolve: () => void; release: () => void }> = [];
  const leases = new TaskActionLeaseBook(() => at, (_ms, wake) => new Promise<void>((resolve) => {
    const release = wake(resolve);
    waits.push({ resolve, release });
  }));
  return {
    leases,
    advance: (ms: number) => { at += ms; },
    timeout: () => { for (const wait of waits.splice(0)) { wait.release(); wait.resolve(); } },
  };
}

describe('task action lease on the receiving computer', () => {
  it('admits a fresh lease and keeps a stale one waiting until the sender renews it', async () => {
    const { leases, advance } = book();
    expect(leases.open('mac-a', 'r1')).toBe('opened');
    await expect(leases.assertCurrent('mac-a', 'r1')).resolves.toBeUndefined();
    advance(30_000);
    const pending = leases.assertCurrent('mac-a', 'r1');
    expect(leases.renew('mac-a', { renew: ['r1'], revoke: [] })).toEqual({ settled: [], unknown: [] });
    await expect(pending).resolves.toBeUndefined();
  });

  it('rejects a stale lease when no renewal arrives and rejects at once when the sender revokes it', async () => {
    const { leases, advance, timeout } = book();
    leases.open('mac-a', 'silent');
    leases.open('mac-a', 'revoked');
    advance(30_000);
    const silent = leases.assertCurrent('mac-a', 'silent');
    timeout();
    await expect(silent).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    const revoked = leases.assertCurrent('mac-a', 'revoked');
    leases.renew('mac-a', { renew: [], revoke: ['revoked'] });
    await expect(revoked).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await expect(leases.assertCurrent('mac-a', 'revoked')).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it('scopes receipts to the sending computer', async () => {
    const { leases } = book();
    leases.open('mac-a', 'r1');
    await expect(leases.assertCurrent('mac-b', 'r1')).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    expect(leases.renew('mac-b', { renew: ['r1'], revoke: ['r1'] })).toEqual({ settled: ['r1'], unknown: [] });
    await expect(leases.assertCurrent('mac-a', 'r1')).resolves.toBeUndefined();
  });

  it('remembers a revoke before admission and does not let a renewal reopen it', async () => {
    const { leases, advance } = book();
    leases.renew('mac-a', { renew: [], revoke: ['early'] });
    advance(65_000);
    expect(leases.renew('mac-a', { renew: ['early'], revoke: [] })).toEqual({ settled: ['early'], unknown: [] });
    expect(leases.open('mac-a', 'early')).toBe('revoked');
    await expect(leases.assertCurrent('mac-a', 'early')).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    expect(leases.open('mac-b', 'early')).toBe('opened');
    advance(70 * 60_000 - 65_000);
    expect(leases.renew('mac-a', { renew: ['early'], revoke: [] })).toEqual({ settled: [], unknown: ['early'] });
  });

  it('fails closed for new admissions if an early revoke cannot fit in the book', async () => {
    const { leases, advance } = book();
    expect(leases.open('mac-b', 'active')).toBe('opened');
    expect(leases.open('mac-b', 'settled')).toBe('opened');
    leases.settle('mac-b', 'settled');
    for (let index = 2; index < 1024; index++) expect(leases.open('mac-a', `queued-${index}`)).toBe('opened');
    leases.renew('mac-a', { renew: [], revoke: ['overflow'] });
    advance(10 * 60_000);
    leases.renew('mac-b', { renew: ['active'], revoke: [] });
    await expect(leases.assertCurrent('mac-b', 'active')).resolves.toBeUndefined();
    expect(leases.open('mac-a', 'overflow')).toBe('full');
    expect(leases.open('mac-b', 'unrelated')).toBe('opened');
    advance(60 * 60_000);
    expect(leases.open('mac-a', 'new')).toBe('opened');
  });

  it('reports settled deliveries so the sender can drop its receipt, and refuses a replay until retention ends', () => {
    const { leases, advance } = book();
    const dropped = vi.fn();
    leases.open('mac-a', 'r1', dropped);
    leases.settle('mac-a', 'r1');
    expect(leases.renew('mac-a', { renew: ['r1', 'gone'], revoke: [] })).toEqual({ settled: ['r1'], unknown: ['gone'] });
    expect(leases.renew('mac-a', { renew: ['r1'], revoke: [] })).toEqual({ settled: ['r1'], unknown: [] });
    expect(dropped).toHaveBeenCalledOnce();
    expect(leases.open('mac-a', 'r1')).toBe('duplicate');
    advance(10 * 60_000);
    expect(leases.renew('mac-a', { renew: ['r1'], revoke: [] })).toEqual({ settled: [], unknown: ['r1'] });
  });

  it('expires a lease after an hour even while renewals continue and purges settled ones after retention', async () => {
    const { leases, advance } = book();
    const dropped = vi.fn();
    leases.open('mac-a', 'long');
    leases.open('mac-a', 'done', dropped);
    leases.settle('mac-a', 'done');
    advance(10 * 60_000);
    expect(leases.open('mac-a', 'next')).toBe('opened');
    expect(dropped).toHaveBeenCalledOnce();
    advance(50 * 60_000);
    leases.renew('mac-a', { renew: ['long'], revoke: [] });
    await expect(leases.assertCurrent('mac-a', 'long')).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it('accepts only bounded receipt id lists from the wire', () => {
    expect(readTaskActionLeaseIds(undefined)).toEqual([]);
    expect(readTaskActionLeaseIds(['a', 'b'])).toEqual(['a', 'b']);
    expect(readTaskActionLeaseIds('a')).toBeNull();
    expect(readTaskActionLeaseIds([''])).toBeNull();
    expect(readTaskActionLeaseIds(['x'.repeat(129)])).toBeNull();
    expect(readTaskActionLeaseIds(Array.from({ length: TASK_ACTION_LEASE_MAX_IDS + 1 }, (_, i) => `r${i}`))).toBeNull();
  });
});
