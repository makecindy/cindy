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

const ENCRYPTED = 'encrypted';
const LEGACY = 'legacy';

function setup(shares: ProviderShareOwned[], deleted: string[], sources: Record<string, string> = {}) {
  const withdrawn = new Map(deleted.map(id => [id, new Set<string>()]));
  const state = { owner: 'a', online: true, reachable: [ENCRYPTED], failing: new Set<string>() };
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
  const blocked = () => [...withdrawn].flatMap(([providerId, done]) => state.reachable
    .filter(source => !done.has(source)).map(source => ({ providerId, source })));
  const ports = {
    captureCurrent: () => {
      const owner = state.owner;
      return () => { if (state.owner !== owner) throw new Error('account changed'); };
    },
    afterPolicyChanges: vi.fn(<T>(work: () => Promise<T>) => work()) as ProviderShareDeletionCleanupPorts['afterPolicyChanges'],
    blocked,
    deviceId: () => 'this-computer',
    listOwned: vi.fn(async () => {
      if (!state.online) throw new Error('offline');
      const sourceOf = (id: string) => sources[id] ?? ENCRYPTED;
      return { shares: structuredClone(shares).filter(item => state.reachable.includes(sourceOf(item.shareId))), sourceOf,
        confirmed: (source: string) => state.reachable.includes(source) && !state.failing.has(source) };
    }),
    revokeLink: vi.fn(async (id: string) => drop(id)),
    rejectRequest: vi.fn(async (id: string) => drop(id)),
    removeMember: vi.fn(async (id: string) => drop(id)),
    confirm: vi.fn(async (id: string, done: readonly string[]) => { done.forEach(source => withdrawn.get(id)?.add(source)); }),
    warn: vi.fn(),
  } satisfies ProviderShareDeletionCleanupPorts;
  return { ports, withdrawn, blocked, state, removed, cleanup: createProviderShareDeletionCleanup(ports) };
}

describe('sharing cleanup after a connection is deleted', () => {
  it('withdraws only this computer’s sharing of the deleted connection, links first', async () => {
    const f = setup([share('old', 'gone'), share('other', 'kept'), share('elsewhere', 'gone', 'other-computer')], ['gone']);
    await f.cleanup.run();
    expect(f.removed).toEqual(['old-link', 'old-request', 'old-member']);
    expect(f.blocked()).toEqual([]);
    expect(f.ports.warn).not.toHaveBeenCalled();
  });

  it('settles a connection that was never shared with one listing', async () => {
    const f = setup([share('other', 'kept')], ['gone']);
    await f.cleanup.run();
    expect(f.removed).toEqual([]);
    expect(f.ports.confirm).toHaveBeenCalledExactlyOnceWith('gone', [ENCRYPTED]);
    expect(f.ports.listOwned).toHaveBeenCalledOnce();
  });

  it('confirms only sources it could read, and withdraws the others when they are reachable again', async () => {
    const f = setup([share('old', 'gone')], ['gone'], { old: LEGACY });
    await f.cleanup.run();
    expect([...f.withdrawn.get('gone')!]).toEqual([ENCRYPTED]);
    expect(f.removed).toEqual([]);
    f.state.reachable = [ENCRYPTED, LEGACY];
    await f.cleanup.run();
    expect(f.removed).toEqual(['old-link', 'old-request', 'old-member']);
    expect([...f.withdrawn.get('gone')!]).toEqual([ENCRYPTED, LEGACY]);
  });

  it('leaves later sharing on a confirmed source alone while another source is withdrawn', async () => {
    const f = setup([share('new', 'gone'), share('old', 'gone')], ['gone'], { old: LEGACY });
    f.withdrawn.get('gone')!.add(ENCRYPTED);
    f.state.reachable = [ENCRYPTED, LEGACY];
    await f.cleanup.run();
    expect(f.removed).toEqual(['old-link', 'old-request', 'old-member']);
    expect(f.blocked()).toEqual([]);
  });

  it('does not confirm a source whose reading failed but still withdraws what it can see there', async () => {
    const f = setup([share('old', 'gone')], ['gone'], { old: LEGACY });
    f.state.reachable = [ENCRYPTED, LEGACY];
    f.state.failing.add(LEGACY);
    await f.cleanup.run();
    expect(f.removed).toHaveLength(3);
    expect(f.blocked()).toEqual([{ providerId: 'gone', source: LEGACY }]);
    f.state.failing.clear();
    await f.cleanup.run();
    expect(f.blocked()).toEqual([]);
  });

  it('spaces out periodic retries, reports once, and still runs at once when asked', async () => {
    const f = setup([share('old', 'gone')], ['gone']);
    f.state.online = false;
    for (let minute = 0; minute < 60; minute += 1) await f.cleanup.retry();
    expect(f.ports.listOwned).toHaveBeenCalledTimes(6);
    expect(f.ports.warn).toHaveBeenCalledOnce();
    f.state.online = true;
    await f.cleanup.run();
    expect(f.blocked()).toEqual([]);
  });

  it('keeps going past a refused step and retries it on the next run', async () => {
    const f = setup([share('old', 'gone')], ['gone']);
    f.ports.revokeLink.mockRejectedValueOnce(new Error('busy'));
    await f.cleanup.run();
    expect(f.removed).toEqual(['old-request', 'old-member']);
    expect(f.blocked()).toHaveLength(1);
    await f.cleanup.run();
    expect(f.removed).toEqual(['old-request', 'old-member', 'old-link']);
    expect(f.blocked()).toEqual([]);
  });

  it('withdraws nothing when the deletion it waited for was rolled back', async () => {
    const f = setup([share('old', 'gone')], ['gone']);
    f.ports.afterPolicyChanges = async work => { f.withdrawn.clear(); return work(); };
    await f.cleanup.run();
    expect(f.ports.listOwned).not.toHaveBeenCalled();
    expect(f.removed).toEqual([]);
  });

  it('stops as soon as the account changes', async () => {
    const f = setup([share('old', 'gone')], ['gone']);
    f.ports.revokeLink.mockImplementationOnce(async () => { f.state.owner = 'b'; });
    await f.cleanup.run();
    expect(f.ports.removeMember).not.toHaveBeenCalled();
    expect(f.ports.confirm).not.toHaveBeenCalled();
  });

  it('runs again for a deletion that arrives while it is working', async () => {
    const f = setup([share('old', 'gone'), share('late', 'later')], ['gone']);
    f.ports.confirm.mockImplementationOnce(async (id, done) => {
      done.forEach(source => f.withdrawn.get(id)!.add(source));
      f.withdrawn.set('later', new Set());
      void f.cleanup.run();
    });
    await f.cleanup.run();
    expect(f.removed).toEqual(expect.arrayContaining(['old-member', 'late-member']));
    expect(f.blocked()).toEqual([]);
  });
});
