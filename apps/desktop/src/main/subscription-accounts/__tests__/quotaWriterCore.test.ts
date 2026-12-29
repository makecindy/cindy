import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-subscription-writer-'));
const scope = { owner: 'owner-a' as string | null, boundaryPending: false };

vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (name: string) => path.join(tmpDir, scope.owner ?? 'signed-out', name),
  getActiveAppSession: () => ({ dataOwnerId: scope.owner }),
  activeOwnerScopeKey: () => scope.owner ?? 'signed-out',
  isAppSessionBoundaryPending: () => scope.boundaryPending,
}));

const writer = await import('../quotaWriterCore.js');
const barrier = await import('../../provider-group/writeBarrierCore.js');

afterEach(() => {
  scope.owner = 'owner-a';
  scope.boundaryPending = false;
});
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const unavailable = /Subscription writer unavailable/;
const lockFile = () => path.join(tmpDir, scope.owner ?? 'signed-out', 'subscription-dispatch.lock');

describe('subscription writer', () => {
  it('shares one Desktop writer across concurrent mutations and releases the lock afterwards', async () => {
    const first = await writer.acquireSubscriptionWriter('desktop', () => {});
    const second = await writer.acquireSubscriptionWriter('desktop', () => {});
    expect(fs.existsSync(lockFile())).toBe(true);
    await expect(writer.acquireSubscriptionWriter('host', () => {})).rejects.toThrow(unavailable);
    first.release();
    second.assertCurrent();
    await second.releaseAndDrain();
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(() => second.assertCurrent()).toThrow(unavailable);
  });

  it('keeps the Host writer exclusive and lets Desktop in once it drains', async () => {
    const host = await writer.acquireSubscriptionWriter('host', () => {});
    await expect(writer.acquireSubscriptionWriter('host', () => {})).rejects.toThrow(unavailable);
    await expect(writer.acquireSubscriptionWriter('desktop', () => {})).rejects.toThrow(unavailable);
    await host.releaseAndDrain();
    const desktop = await writer.acquireSubscriptionWriter('desktop', () => {});
    await desktop.releaseAndDrain();
  });

  it('waits for a writer that is still closing instead of failing', async () => {
    const host = await writer.acquireSubscriptionWriter('host', () => {});
    host.release();
    const desktop = await writer.acquireSubscriptionWriter('desktop', () => {});
    await host.drained;
    desktop.assertCurrent();
    await desktop.releaseAndDrain();
  });

  it('invalidates a lease when the owner changes or the session boundary starts', async () => {
    const lease = await writer.acquireSubscriptionWriter('desktop', () => {});
    scope.owner = 'owner-b';
    expect(() => lease.assertCurrent()).toThrow(unavailable);
    scope.owner = 'owner-a';
    scope.boundaryPending = true;
    expect(() => lease.assertCurrent()).toThrow(unavailable);
    await expect(writer.acquireSubscriptionWriter('desktop', () => {})).rejects.toThrow(unavailable);
    scope.boundaryPending = false;
    await lease.releaseAndDrain();
  });

  it('runs the caller check before and during the lease', async () => {
    let stale = false;
    const check = () => { if (stale) throw new Error('[PRECONDITION_FAILED] caller changed'); };
    const lease = await writer.acquireSubscriptionWriter('host', check);
    stale = true;
    expect(() => lease.assertCurrent()).toThrow('caller changed');
    await expect(writer.acquireSubscriptionWriter('host', check)).rejects.toThrow('caller changed');
    await lease.releaseAndDrain();
  });

  it('creates a missing owner directory before taking the lock', async () => {
    scope.owner = 'owner-new';
    expect(fs.existsSync(path.dirname(lockFile()))).toBe(false);
    await expect(writer.withDesktopSubscriptionWriter(async () => 'saved')).resolves.toBe('saved');
    expect(fs.existsSync(path.dirname(lockFile()))).toBe(true);
  });

  it('runs signed-out mutations without an owner lease', async () => {
    scope.owner = null;
    const mutate = writer.desktopSubscriptionMutation(async (value: string) => value.toUpperCase());
    await expect(mutate('local')).resolves.toBe('LOCAL');
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('refuses a Desktop mutation that finishes after its owner changed', async () => {
    await expect(writer.withDesktopSubscriptionWriter(async () => {
      scope.owner = 'owner-b';
      return 'late';
    })).rejects.toThrow(unavailable);
    scope.owner = 'owner-a';
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('holds the Desktop barrier until the writer lock is released', async () => {
    const lease = await writer.acquireSubscriptionWriter('desktop', () => {});
    const freeze = barrier.freezeDesktopProviders();
    await expect(writer.acquireSubscriptionWriter('desktop', () => {})).rejects.toThrow(/Provider writer not drained/);
    await expect(writer.withDesktopSubscriptionWriter(async () => 'blocked')).rejects.toThrow(/Provider writer not drained/);
    let drained = false;
    const draining = freeze.drain(new AbortController().signal, () => {}).then(() => { drained = true; });
    for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
    expect(drained).toBe(false);
    await lease.releaseAndDrain();
    await draining;
    expect(fs.existsSync(lockFile())).toBe(false);
    const host = await writer.acquireSubscriptionWriter('host', () => {});
    await host.releaseAndDrain();
    freeze.resume();
    await expect(writer.withDesktopSubscriptionWriter(async () => 'open')).resolves.toBe('open');
  });
});
