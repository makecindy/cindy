import type { ProviderShareListing, ProviderShareOwned } from '@cindy/device-link';
import { describe, expect, it, vi } from 'vitest';

import { createProviderShareDeletionCleanup, type ProviderShareDeletionCleanupPorts } from '../providerShareDeletionCleanupCore.js';

function share(shareId: string, providerId: string, hostDeviceId = 'this-computer'): ProviderShareOwned {
  const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
  return {
    shareId, providerId, providerLabel: providerId, hostDeviceId, createdAt: '2026-12-01T00:00:00Z',
    members: [{ ...person, memberId: `${shareId}-member`, status: 'active', joinedAt: '2026-12-01T00:00:00Z' }],
    requests: [{ ...person, requestId: `${shareId}-request`, pairingCode: '1234', createdAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-02T00:00:00Z' }],
    links: [{ linkId: `${shareId}-link`, createdAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-02T00:00:00Z' }],
  };
}

function setup(shares: ProviderShareOwned[], deleted: string[]) {
  const pending = new Set(deleted);
  const state = { owner: 'a', online: true, incomplete: false };
  const removed: string[] = [];
  const drop = (id: string) => {
    if (!state.online) throw new Error('offline');
    removed.push(id);
    for (const item of shares) {
      item.members = item.members.filter(member => member.memberId !== id);
      item.requests = item.requests.filter(request => request.requestId !== id);
      item.links = item.links?.filter(link => link.linkId !== id);
    }
  };
  const ports = {
    captureCurrent: () => {
      const owner = state.owner;
      return () => { if (state.owner !== owner) throw new Error('account changed'); };
    },
    afterPolicyChanges: vi.fn(<T>(work: () => Promise<T>) => work()) as ProviderShareDeletionCleanupPorts['afterPolicyChanges'],
    pending: () => [...pending],
    deviceId: () => 'this-computer',
    listOwned: vi.fn(async () => {
      if (!state.online) throw new Error('offline');
      return Object.assign(structuredClone(shares), state.incomplete ? { authorityIncomplete: true as const } : {}) as ProviderShareListing<ProviderShareOwned>;
    }),
    revokeLink: vi.fn(async (id: string) => drop(id)),
    rejectRequest: vi.fn(async (id: string) => drop(id)),
    removeMember: vi.fn(async (id: string) => drop(id)),
    finish: vi.fn(async (id: string) => { pending.delete(id); }),
    warn: vi.fn(),
  } satisfies ProviderShareDeletionCleanupPorts;
  return { ports, pending, state, removed, cleanup: createProviderShareDeletionCleanup(ports) };
}

describe('sharing cleanup after a connection is deleted', () => {
  it('withdraws only this computer’s sharing of the deleted connection, links first', async () => {
    const f = setup([share('old', 'gone'), share('other', 'kept'), share('elsewhere', 'gone', 'other-computer')], ['gone']);
    await f.cleanup.run();
    expect(f.removed).toEqual(['old-link', 'old-request', 'old-member']);
    expect([...f.pending]).toEqual([]);
    expect(f.ports.warn).not.toHaveBeenCalled();
  });

  it('settles a connection that was never shared', async () => {
    const f = setup([share('other', 'kept')], ['gone']);
    await f.cleanup.run();
    expect(f.removed).toEqual([]);
    expect(f.ports.finish).toHaveBeenCalledExactlyOnceWith('gone');
  });

  it('stays pending while offline, reports it once and completes later', async () => {
    const f = setup([share('old', 'gone')], ['gone']);
    f.state.online = false;
    await f.cleanup.run();
    await f.cleanup.run();
    expect([...f.pending]).toEqual(['gone']);
    expect(f.ports.warn).toHaveBeenCalledOnce();
    f.state.online = true;
    await f.cleanup.run();
    expect([...f.pending]).toEqual([]);
  });

  it('does not settle on an incomplete listing but still withdraws what it can see', async () => {
    const f = setup([share('old', 'gone')], ['gone']);
    f.state.incomplete = true;
    await f.cleanup.run();
    expect(f.removed).toHaveLength(3);
    expect([...f.pending]).toEqual(['gone']);
    f.state.incomplete = false;
    await f.cleanup.run();
    expect([...f.pending]).toEqual([]);
  });

  it('keeps going past a refused step and retries it on the next run', async () => {
    const f = setup([share('old', 'gone')], ['gone']);
    f.ports.revokeLink.mockRejectedValueOnce(new Error('busy'));
    await f.cleanup.run();
    expect(f.removed).toEqual(['old-request', 'old-member']);
    expect([...f.pending]).toEqual(['gone']);
    await f.cleanup.run();
    expect(f.removed).toEqual(['old-request', 'old-member', 'old-link']);
    expect([...f.pending]).toEqual([]);
  });

  it('withdraws nothing when the deletion it waited for was rolled back', async () => {
    const f = setup([share('old', 'gone')], ['gone']);
    f.ports.afterPolicyChanges = async work => { f.pending.clear(); return work(); };
    await f.cleanup.run();
    expect(f.ports.listOwned).not.toHaveBeenCalled();
    expect(f.removed).toEqual([]);
  });

  it('stops as soon as the account changes', async () => {
    const f = setup([share('old', 'gone')], ['gone']);
    f.ports.revokeLink.mockImplementationOnce(async () => { f.state.owner = 'b'; });
    await f.cleanup.run();
    expect(f.ports.removeMember).not.toHaveBeenCalled();
    expect(f.ports.finish).not.toHaveBeenCalled();
  });

  it('runs again for a deletion that arrives while it is working', async () => {
    const f = setup([share('old', 'gone'), share('late', 'later')], ['gone']);
    f.ports.finish.mockImplementationOnce(async id => {
      f.pending.delete(id);
      f.pending.add('later');
      void f.cleanup.run();
    });
    await f.cleanup.run();
    expect(f.removed).toEqual(expect.arrayContaining(['old-member', 'late-member']));
    expect([...f.pending]).toEqual([]);
  });
});
