import { expect, it, vi } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { createSharingRepositories, emptySharingState, type SharingState } from '@cindy/device-link-sharing/repositories';
import { createSharedTaskService, SHARED_TASK_EXTENDED_GUESTS_CAPABILITY } from '@cindy/device-link-sharing/shared-tasks';
import { providerShareMembershipsValid } from '@cindy/agent-net-protocol';
import { AppError } from '@cindy/device-link-sharing/errors';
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

it('lists only the account\'s current provider memberships across every network without a network identity', async () => {
  const state: SharingState = emptySharingState();
  const person = { displayName: 'Unit person', avatarUrl: null, region: 'global' as const };
  const roots: Record<string, string> = { 'network-a': 'A'.repeat(43), 'network-b': 'Q'.repeat(43) };
  const rows: [string, string | null, string, 'active' | 'paused' | 'removed' | 'left', 'active' | 'deleted'][] = [
    ['share-a', 'network-a', 'guest-account', 'active', 'active'], ['share-b', 'network-b', 'x:cn:guest-account', 'active', 'active'],
    ['share-paused', 'network-b', 'guest-account', 'paused', 'active'], ['share-left', 'network-a', 'guest-account', 'left', 'active'],
    ['share-removed', 'network-a', 'guest-account', 'removed', 'active'], ['share-deleted', 'network-a', 'guest-account', 'active', 'deleted'],
    ['share-other', 'network-a', 'other-account', 'active', 'active'], ['share-unbound', null, 'guest-account', 'active', 'active'],
    ['share-gone', 'network-gone', 'guest-account', 'active', 'active']];
  for (const [shareId, networkId, guestKey, memberStatus, status] of rows) {
    if (networkId) state.bindings.push({ kind: 'provider-share', resourceId: shareId, networkId });
    state.shares.push({ shareId, ownerAccountId: 'owner-account', hostDeviceId: 'host', providerId: shareId, providerLabel: shareId,
      deviceName: 'Unit host', owner: person, status, createdAt: 1,
      members: [{ memberId: 'member-' + shareId, guestKey, guest: person, status: memberStatus, version: 1, deviceIds: ['accepting-computer'], joinedAt: 1 }] });
  }
  let account = { accountId: 'guest-account', deviceId: 'second-computer' };
  const admitted: unknown[] = [];
  const sharing = createAgentNetSharing({
    authenticate: async () => { throw new Error('Membership lookup must not need a network identity'); },
    authenticateAccount: async () => account,
    providers: { hostCapability: 'provider-share-v1', identityCards: {
      verify: async () => { throw new Error('unused'); }, inspect: async () => { throw new Error('unused'); },
    } } }, {
    storage: { read: () => structuredClone(state), transaction: async () => { throw new Error('Membership lookup is read-only'); } },
    hostStatus: () => { throw new Error('Membership lookup must not probe hosts'); }, now: Date.now, requests: () => [],
    saveRequest: async () => undefined, changed: () => { throw new Error('Membership lookup must not announce changes'); },
    member: async () => { throw new Error('unused'); }, grant: () => { throw new Error('unused'); },
    rootPublicKey: networkId => { if (!roots[networkId]) throw new Error('NETWORK_UNKNOWN'); return roots[networkId]; },
    remember: () => undefined, admit: actor => { admitted.push(actor); },
  });
  const call = (method = 'GET', body = Buffer.alloc(0)) => sharing.handle({ method, url: '/api/agent-net/sharing/provider-shares/memberships', headers: {} } as IncomingMessage, body);
  const found = await call();
  expect(found).toEqual({ memberships: [{ shareId: 'share-a', networkId: 'network-a', rootPublicKey: roots['network-a'] },
    { shareId: 'share-paused', networkId: 'network-b', rootPublicKey: roots['network-b'] }] });
  expect(providerShareMembershipsValid(found)).toBe(true);
  expect(admitted).toEqual([account]);
  account = { accountId: 'x:cn:guest-account', deviceId: 'peer-computer' };
  expect(await call()).toEqual({ memberships: [{ shareId: 'share-b', networkId: 'network-b', rootPublicKey: roots['network-b'] }] });
  await expect(call('POST')).rejects.toMatchObject({ statusCode: 404 });
  await expect(call('GET', Buffer.from('{}'))).rejects.toMatchObject({ statusCode: 400 });
  account = { accountId: '', deviceId: 'second-computer' };
  await expect(call()).rejects.toMatchObject({ statusCode: 401 });
});

it('keeps the membership path behind ordinary network identity when account lookup is not configured', async () => {
  const authenticate = vi.fn(async () => { throw new AppError('AUTH_REQUIRED', 401, 'Unit auth rejected'); });
  const sharing = createAgentNetSharing({ authenticate, providers: { hostCapability: 'provider-share-v1', identityCards: {
    verify: async () => { throw new Error('unused'); }, inspect: async () => { throw new Error('unused'); },
  } } }, {
    storage: { read: () => emptySharingState(), transaction: async () => { throw new Error('unused'); } },
    hostStatus: () => ({ online: false, capabilities: [] }), now: Date.now, requests: () => [], saveRequest: async () => undefined,
    changed: () => undefined, member: async () => { throw new Error('unused'); }, grant: () => { throw new Error('unused'); },
    rootPublicKey: () => 'unit-root', remember: () => undefined,
  });
  await expect(sharing.handle({ method: 'GET', url: '/api/agent-net/sharing/provider-shares/memberships', headers: {} } as IncomingMessage, Buffer.alloc(0)))
    .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(authenticate).toHaveBeenCalledOnce();
});

it('round-trips optional sessionSource and host-only retention through self-hosted shared-tasks endpoints', async () => {
  let state: SharingState = emptySharingState();
  const sharing = createAgentNetSharing({
    sharedTaskOfflineRetention: true,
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
  expect(detail).toMatchObject({ offlineRetention: { minutes: 0, permanent: false } });
  const save = (permanent: unknown) => sharing.handle(
    { method: 'POST', url: `/api/agent-net/sharing/shared-tasks/${createNew.sharedTaskId}/offline-retention`, headers: {} } as IncomingMessage,
    Buffer.from(JSON.stringify({ minutes: 30, permanent })),
  );
  await expect(save('true')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  expect(await save(true)).toMatchObject({ offlineRetention: { minutes: 30, permanent: true } });
  expect(await save(false)).toMatchObject({ offlineRetention: { minutes: 30, permanent: false } });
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

  const extraDevice = await service.join({ accountId: 'guest-1', deviceId: 'dev-1-phone' }, invitation, 'Guest 1');
  expect(extraDevice).toMatchObject({ memberId: joinedMembers[0], status: 'joined', created: false });

  await expect(service.join({ accountId: 'guest-11', deviceId: 'dev-11' }, invitation, 'Guest 11'))
    .rejects.toMatchObject({ code: 'SHARED_TASK_GUEST_LIMIT', statusCode: 409, message: 'Shared task guest limit reached' });

  await service.depart({ accountId: 'guest-10', deviceId: 'dev-10' }, created.sharedTaskId);
  const eleventh = await service.join({ accountId: 'guest-11', deviceId: 'dev-11' }, invitation, 'Guest 11');
  expect(eleventh).toMatchObject({ status: 'joined', created: true });

  await service.depart(owner, created.sharedTaskId, joinedMembers[0]);
  const twelfth = await service.join({ accountId: 'guest-12', deviceId: 'dev-12' }, invitation, 'Guest 12');
  expect(twelfth).toMatchObject({ status: 'joined', created: true });

  const detail = await service.get(owner, created.sharedTaskId);
  expect(detail.guests).toHaveLength(10);
});

it('gates shared-task guest limit by host capability and projects snapshots for legacy callers', async () => {
  let state: SharingState = emptySharingState();
  let actor = { accountId: 'owner-account', deviceId: 'host-dev', networkId: 'net-1' };
  const caps = new Map<string, string[]>([['host-dev', ['shared-task-v2']]]);
  const sharing = createAgentNetSharing({
    authenticate: async () => actor,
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
    hostStatus: (deviceId) => ({ online: true, capabilities: caps.get(deviceId) ?? [] }),
    now: () => 1_700_000_000_000,
    requests: () => [],
    saveRequest: async () => undefined,
    changed: () => undefined,
    member: async () => ({ networkId: 'net-1', deviceId: 'host-dev', subject: 'owner-account' }),
    grant: () => { throw new Error('unused'); },
    rootPublicKey: () => 'test-root-key',
    remember: () => undefined,
  });

  const call = (method: string, path: string, body?: unknown) => sharing.handle(
    { method, url: `/api/agent-net/sharing/shared-tasks${path}`, headers: {} } as IncomingMessage,
    body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)),
  );

  const created = await call('POST', '', { sessionId: 'sess-compat', title: 'Compat task' }) as { sharedTaskId: string };
  expect(await call('GET', `/${created.sharedTaskId}`)).not.toHaveProperty('offlineRetention');
  const { invitation } = await call('POST', `/${created.sharedTaskId}/invites`, {}) as { invitation: string };

  for (let i = 1; i <= 2; i++) {
    actor = { accountId: `guest-${i}`, deviceId: `dev-${i}`, networkId: 'net-1' };
    await call('POST', '/join', { invitation, displayName: `Guest ${i}` });
  }
  actor = { accountId: 'guest-3', deviceId: 'dev-3', networkId: 'net-1' };
  await expect(call('POST', '/join', { invitation, displayName: 'Guest 3' }))
    .rejects.toMatchObject({ code: 'SHARED_TASK_GUEST_LIMIT', statusCode: 409 });

  caps.set('host-dev', ['shared-task-v2', SHARED_TASK_EXTENDED_GUESTS_CAPABILITY]);
  for (let i = 3; i <= 5; i++) {
    actor = { accountId: `guest-${i}`, deviceId: `dev-${i}`, networkId: 'net-1' };
    await call('POST', '/join', { invitation, displayName: `Guest ${i}` });
  }

  actor = { accountId: 'guest-5', deviceId: 'dev-5', networkId: 'net-1' };
  const guestDetail = await call('GET', `/${created.sharedTaskId}`) as { guests: { accountId: string }[] };
  expect(guestDetail.guests).toHaveLength(1);
  expect(guestDetail.guests[0].accountId).toBe('guest-5');

  actor = { accountId: 'owner-account', deviceId: 'old-phone', networkId: 'net-1' };
  const oldPhoneDetail = await call('GET', `/${created.sharedTaskId}`) as { guests: { accountId: string }[] };
  expect(oldPhoneDetail.guests).toHaveLength(3);

  caps.set('new-phone', ['shared-task-v2', SHARED_TASK_EXTENDED_GUESTS_CAPABILITY]);
  actor = { accountId: 'owner-account', deviceId: 'new-phone', networkId: 'net-1' };
  const newPhoneDetail = await call('GET', `/${created.sharedTaskId}`) as { guests: { accountId: string }[] };
  expect(newPhoneDetail.guests).toHaveLength(5);

  actor = { accountId: 'owner-account', deviceId: 'host-dev', networkId: 'net-1' };
  const hostDetail = await call('GET', `/${created.sharedTaskId}`) as { guests: { accountId: string }[] };
  expect(hostDetail.guests).toHaveLength(5);
});
