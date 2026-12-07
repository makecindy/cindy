import { expect, it, vi } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { emptySharingState, type SharingState } from '@cindy/device-link-sharing/repositories';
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
