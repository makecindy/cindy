import { expect, it, vi } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { createSharingRepositories, emptySharingState, type SharingState } from '@cindy/device-link-sharing/repositories';
import { createSharedTaskService } from '@cindy/device-link-sharing/shared-tasks';
import { createAgentNetSharing, sameAccount } from '../sharing.js';

it('accepts a peer-region account only for its own network on a shared relay', () => {
  expect(sameAccount({ subject: 'abc' }, 'abc')).toBe(true);
  expect(sameAccount({ subject: 'abc', tenant: true }, 'x:global:abc')).toBe(true);
  expect(sameAccount({ subject: 'abc', tenant: true }, 'x:cn:abc')).toBe(true);
  expect(sameAccount({ subject: 'abc' }, 'x:global:abc')).toBe(false);
  expect(sameAccount({ subject: 'abc', tenant: true }, 'x:global:abd')).toBe(false);
  expect(sameAccount({ subject: 'abc', tenant: true }, 'x:eu:abc')).toBe(false);
});

it('filters received providers by network before querying each host once per request', async () => {
  const state: SharingState = emptySharingState();
  const person = { displayName: 'Unit person', avatarUrl: null, region: 'global' as const };
  for (const [shareId, networkId] of [['share-b', 'network-b'], ['share-a1', 'network-a'], ['share-a2', 'network-a']]) {
    state.bindings.push({ kind: 'provider-share', resourceId: shareId, networkId });
    state.shares.push({ shareId, ownerAccountId: 'owner-account', hostDeviceId: 'same-host', providerId: shareId,
      providerLabel: shareId, deviceName: 'Unit host', owner: person, status: 'active', createdAt: Date.now(),
      members: [{ memberId: 'member-' + shareId, guestKey: 'guest-account', guest: person, status: 'active',
        version: 1, deviceIds: ['visitor'], joinedAt: Date.now() }] });
  }
  let networkId = 'network-a';
  const hostStatus = vi.fn(async (_device: string, network: string) => ({ online: network === 'network-a', capabilities: ['provider-share-v1'] }));
  const sharing = createAgentNetSharing({ authenticate: async () => ({ accountId: 'guest-account', deviceId: 'visitor', networkId }),
    providers: { hostCapability: 'provider-share-v1', identityCards: {
      verify: async () => { throw new Error('No identity card on received list'); },
      inspect: async () => { throw new Error('No identity card on received list'); },
    } } }, {
    storage: { read: () => structuredClone(state), transaction: async work => work(structuredClone(state)) },
    hostStatus, now: Date.now, requests: () => [], saveRequest: async () => undefined, changed: () => undefined,
    member: async () => { throw new Error('No host proof on received list'); },
    grant: () => { throw new Error('No transport grant on received list'); },
    rootPublicKey: () => { throw new Error('Fixture authenticator owns identity'); }, remember: () => undefined,
  });
  const request = { method: 'GET', url: '/api/agent-net/sharing/provider-shares/received', headers: {} } as IncomingMessage;
  const received = await sharing.handle(request, Buffer.alloc(0)) as { shares: { shareId: string; hostOnline: boolean; hostCapable: boolean }[] };
  expect(received.shares).toMatchObject([{ shareId: 'share-a1', hostOnline: true, hostCapable: true },
    { shareId: 'share-a2', hostOnline: true, hostCapable: true }]);
  expect(hostStatus.mock.calls).toEqual([['same-host', 'network-a']]);
  networkId = 'network-b';
  expect(await sharing.handle(request, Buffer.alloc(0))).toMatchObject({ shares: [{ shareId: 'share-b', hostOnline: false, hostCapable: false }] });
  expect(hostStatus.mock.calls).toEqual([['same-host', 'network-a'], ['same-host', 'network-b']]);
});

it('round-trips optional sessionSource through self-hosted shared-tasks endpoints', async () => {
  let state: SharingState = emptySharingState();
  const sharing = createAgentNetSharing({
    authenticate: async () => ({ accountId: 'owner-account', deviceId: 'host-dev', networkId: 'net-1' }),
    providers: {
      hostCapability: 'provider-share-v1',
      identityCards: {
        verify: async () => { throw new Error('unused'); },
        inspect: async () => { throw new Error('unused'); },
      },
    },
  }, {
    storage: {
      read: () => structuredClone(state),
      transaction: async work => {
        const draft = structuredClone(state);
        const result = await work(draft);
        state = draft;
        return result;
      },
    },
    hostStatus: () => ({ online: true, capabilities: [] }),
    now: Date.now,
    requests: () => [],
    saveRequest: async () => undefined,
    changed: () => undefined,
    member: async () => ({ networkId: 'net-1', deviceId: 'host-dev', subject: 'owner-account' }),
    grant: () => { throw new Error('unused'); },
    rootPublicKey: () => 'test-root-key',
    remember: () => undefined,
  });

  const createNew = await sharing.handle(
    { method: 'POST', url: '/api/agent-net/sharing/shared-tasks', headers: {} } as IncomingMessage,
    Buffer.from(JSON.stringify({ sessionId: 'sess-new', title: 'Tagged task', sessionSource: 'desktop' })),
  ) as { sharedTaskId: string };
  const createLegacy = await sharing.handle(
    { method: 'POST', url: '/api/agent-net/sharing/shared-tasks', headers: {} } as IncomingMessage,
    Buffer.from(JSON.stringify({ sessionId: 'sess-old', title: 'Legacy task' })),
  ) as { sharedTaskId: string };

  const listed = await sharing.handle(
    { method: 'GET', url: '/api/agent-net/sharing/shared-tasks', headers: {} } as IncomingMessage,
    Buffer.alloc(0),
  ) as { sharedTasks: Array<{ sharedTaskId: string; sessionSource?: string | null }> };
  const byId = new Map(listed.sharedTasks.map(item => [item.sharedTaskId, item]));
  expect(byId.get(createNew.sharedTaskId)?.sessionSource).toBe('desktop');
  expect('sessionSource' in (byId.get(createLegacy.sharedTaskId) ?? {})).toBe(false);

  const detail = await sharing.handle(
    { method: 'GET', url: `/api/agent-net/sharing/shared-tasks/${createNew.sharedTaskId}`, headers: {} } as IncomingMessage,
    Buffer.alloc(0),
  ) as { sessionSource?: string | null };
  expect(detail.sessionSource).toBe('desktop');
});

it('admits up to 10 guests per shared task, rejects the 11th, and frees slots after leave or removal', async () => {
  let state: SharingState = emptySharingState();
  const repo = createSharingRepositories({
    read: () => structuredClone(state),
    transaction: async work => {
      const draft = structuredClone(state);
      const result = await work(draft);
      state = draft;
      return result;
    },
  }, 'net-1');
  const service = createSharedTaskService(repo.tasks, () => 1_700_000_000_000);
  const owner = { accountId: 'owner-account', deviceId: 'host-dev' };
  const created = await service.create(owner, 'sess-10-guests', 'Team task');
  const { invitation } = await service.invite(owner, created.sharedTaskId);

  const joinedMembers: string[] = [];
  for (let i = 1; i <= 10; i++) {
    const joined = await service.join({ accountId: `guest-${i}`, deviceId: `dev-${i}` }, invitation, `Guest ${i}`);
    expect(joined).toMatchObject({ sharedTaskId: created.sharedTaskId, status: 'joined', created: true });
    joinedMembers.push(joined.memberId);
  }

  // An already-joined guest can still attach another device while at capacity.
  const extraDevice = await service.join({ accountId: 'guest-1', deviceId: 'dev-1-phone' }, invitation, 'Guest 1');
  expect(extraDevice).toMatchObject({ memberId: joinedMembers[0], status: 'joined', created: false });

  // The 11th distinct guest is rejected with SHARED_TASK_GUEST_LIMIT.
  await expect(service.join({ accountId: 'guest-11', deviceId: 'dev-11' }, invitation, 'Guest 11'))
    .rejects.toMatchObject({ code: 'SHARED_TASK_GUEST_LIMIT', statusCode: 409, message: 'Shared task guest limit reached' });

  // Leaving frees a slot for a new guest.
  await service.depart({ accountId: 'guest-10', deviceId: 'dev-10' }, created.sharedTaskId);
  const eleventh = await service.join({ accountId: 'guest-11', deviceId: 'dev-11' }, invitation, 'Guest 11');
  expect(eleventh).toMatchObject({ status: 'joined', created: true });

  // Removing a guest frees a slot for another new guest.
  await service.depart(owner, created.sharedTaskId, joinedMembers[0]);
  const twelfth = await service.join({ accountId: 'guest-12', deviceId: 'dev-12' }, invitation, 'Guest 12');
  expect(twelfth).toMatchObject({ status: 'joined', created: true });

  const detail = await service.get(owner, created.sharedTaskId);
  expect(detail.guests).toHaveLength(10);
});
