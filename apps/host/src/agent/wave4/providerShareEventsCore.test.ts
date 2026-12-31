import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderShareInvitation, ProviderShareOwned, ProviderShareReceived, ProviderShareRequestItem, ProviderShareRequestState } from '@cindy/device-link';
import { PROVIDER_SHARE_IPC } from '../../../../desktop/src/shared/providerShare.ts';
import type { ProviderShareApprovalWindows } from '../../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import type { ProviderShareReshareRecord } from '../../../../desktop/src/main/device-link/providerShareReshareStore.ts';
import type { ProviderShareHostPush } from '../../../../desktop/src/main/host-window-adapters/providerShareWindowPushCore.ts';
import { createShareEvents, type ShareEventsReceived } from './providerShareEventsCore.ts';

const NOW = Date.parse('2026-12-23T00:00:00.000Z');
const LINK = 'a'.repeat(64);
const OWNER_A = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
const OWNER_B = { dataOwnerId: 'owner-b', ownerGeneration: 4 };
const person = (displayName: string) => ({ displayName, avatarUrl: null, region: 'cn' as const });

function request(requestId: string, linkId?: string): ProviderShareRequestItem {
  return { ...person(`Guest ${requestId}`), requestId, pairingCode: '4321', createdAt: '2026-12-22T23:00:00.000Z',
    expiresAt: '2026-12-23T23:00:00.000Z', ...(linkId ? { linkId } : {}) };
}

function share(shareId: string, providerId: string, requests: ProviderShareRequestItem[] = []): ProviderShareOwned {
  return { shareId, providerId, providerLabel: `Label ${providerId}`, hostDeviceId: 'device-1', createdAt: '2026-12-01T00:00:00.000Z',
    members: [{ ...person('Mia'), memberId: 'member-1', status: 'active', joinedAt: '2026-12-02T00:00:00.000Z' }], requests };
}

function received(shareId: string): ProviderShareReceived {
  return { shareId, memberId: 'me', providerId: 'anthropic', providerLabel: 'Claude', hostDeviceId: 'device-9', deviceName: 'Studio',
    owner: person('Ada'), status: 'active', hostOnline: true, hostCapable: true };
}

function harness(options: { limit?: number } = {}) {
  const state = {
    generation: 'share-runtime:1' as string | null,
    owner: OWNER_A as typeof OWNER_A | null,
    owned: null as ProviderShareOwned[] | null,
    received: null as ShareEventsReceived | null,
    windows: { quietUntil: {}, watches: [] } as ProviderShareApprovalWindows | null,
    failPublish: 0,
    onPublish: undefined as (() => void) | undefined,
  };
  const pushes: { channel: string; push: ProviderShareHostPush; owner: unknown }[] = [];
  const owned = new Set<() => void>(), receivedListeners = new Set<() => void>();
  const events = createShareEvents({
    generation: () => state.generation,
    ownerStamp: () => state.owner,
    owned: () => state.owned,
    received: () => state.received,
    onOwnedChanged(listener) { owned.add(listener); return () => { owned.delete(listener); }; },
    onReceivedChanged(listener) { receivedListeners.add(listener); return () => { receivedListeners.delete(listener); }; },
    windows: () => state.windows,
    publish(channel, push, owner) {
      if (state.failPublish > 0) { state.failPublish--; throw new Error('publish failed'); }
      pushes.push({ channel, push: structuredClone(push), owner });
      state.onPublish?.();
    },
    now: () => NOW,
    epoch: 'epoch-1',
    ...(options.limit ? { limit: options.limit } : {}),
  });
  const take = () => pushes.splice(0).map(({ channel, push }) => [channel, push.event, push.notice ?? null] as const);
  const fireOwned = () => { for (const listener of [...owned]) listener(); };
  const fireReceived = () => { for (const listener of [...receivedListeners]) listener(); };
  return { state, events, pushes, take, fireOwned, fireReceived, listeners: { owned, received: receivedListeners } };
}

test('first sight of each request announces it once, quiet windows keep it silent and the owned change follows', () => {
  const h = harness();
  h.state.windows = { quietUntil: { openai: NOW + 60_000, gemini: NOW - 1 }, quietLinks: [{ providerId: 'anthropic', linkId: LINK, until: NOW + 1 }], watches: [] };
  h.state.owned = [
    share('s-1', 'anthropic', [request('r-1'), request('r-2', LINK)]),
    share('s-2', 'openai', [request('r-3')]),
    share('s-3', 'gemini', [request('r-4')]),
  ];
  h.events.start();
  const label = (id: string) => ({ shareId: id, providerId: ({ 's-1': 'anthropic', 's-2': 'openai', 's-3': 'gemini' } as Record<string, string>)[id],
    providerLabel: `Label ${({ 's-1': 'anthropic', 's-2': 'openai', 's-3': 'gemini' } as Record<string, string>)[id]}` });
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.REQUESTED, { request: request('r-1'), share: label('s-1') },
      { kind: 'request', name: 'Guest r-1', provider: 'Label anthropic', providerId: 'anthropic' }],
    [PROVIDER_SHARE_IPC.REQUESTED, { request: request('r-2', LINK), share: label('s-1'), quiet: true }, null],
    [PROVIDER_SHARE_IPC.REQUESTED, { request: request('r-3'), share: label('s-2'), quiet: true }, null],
    [PROVIDER_SHARE_IPC.REQUESTED, { request: request('r-4'), share: label('s-3') },
      { kind: 'request', name: 'Guest r-4', provider: 'Label gemini', providerId: 'gemini' }],
    [PROVIDER_SHARE_IPC.OWNED_CHANGED, null, null],
  ]);
  assert.deepEqual(h.events.quietRequestIds().sort(), ['r-2', 'r-3']);
  h.fireOwned();
  assert.deepEqual(h.take(), [], 'an unchanged roster announces nothing');
  h.state.owned = [share('s-1', 'anthropic', [request('r-1')]), share('s-2', 'openai', [request('r-3')]), share('s-3', 'gemini', [request('r-4')])];
  h.fireOwned();
  assert.deepEqual(h.take(), [[PROVIDER_SHARE_IPC.OWNED_CHANGED, null, null]]);
  assert.deepEqual(h.events.quietRequestIds(), ['r-3'], 'a quiet request that is no longer pending is forgotten');
});

test('retiring a generation clears the windows once and the next generation re-sends without re-announcing seen requests', () => {
  const h = harness();
  h.state.owned = [share('s-1', 'anthropic', [request('r-1')])];
  h.state.received = { list: [received('x-1')], confirmed: true, sequence: 1 };
  h.events.start();
  h.take();
  h.state.generation = null;
  h.fireOwned();
  h.fireReceived();
  assert.deepEqual(h.take(), [[PROVIDER_SHARE_IPC.OWNED_CHANGED, null, null], [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], null]],
    'a disconnect or hold clears the old views once, like the desktop stop path');
  h.state.generation = 'share-runtime:2';
  h.fireOwned();
  h.fireReceived();
  assert.deepEqual(h.take(), [[PROVIDER_SHARE_IPC.OWNED_CHANGED, null, null], [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [received('x-1')], null]],
    'an unchanged list is sent again for the new generation');
  h.state.owned = [share('s-1', 'anthropic', [request('r-1'), request('r-9')])];
  h.fireOwned();
  assert.deepEqual(h.take().map(([channel, event]) => [channel, (event as { request?: { requestId: string } } | null)?.request?.requestId ?? null]), [
    [PROVIDER_SHARE_IPC.REQUESTED, 'r-9'], [PROVIDER_SHARE_IPC.OWNED_CHANGED, null],
  ]);
});

test('an observation that outlives its generation stops publishing and leaves the rest for the next generation', () => {
  const h = harness();
  h.state.owned = [share('s-1', 'anthropic', [request('r-1'), request('r-2')])];
  h.state.onPublish = () => { h.state.generation = 'share-runtime:2'; h.state.onPublish = undefined; };
  h.events.start();
  assert.deepEqual(h.take().map(([channel]) => channel),
    [PROVIDER_SHARE_IPC.REQUESTED, PROVIDER_SHARE_IPC.OWNED_CHANGED, PROVIDER_SHARE_IPC.RECEIVED_CHANGED]);
  h.fireOwned();
  assert.deepEqual(h.take().map(([channel, event]) => [channel, (event as { request?: { requestId: string } } | null)?.request?.requestId ?? null]), [
    [PROVIDER_SHARE_IPC.REQUESTED, 'r-2'], [PROVIDER_SHARE_IPC.OWNED_CHANGED, null],
  ]);
});

test('a failed publish does not stop the pass, is not counted as seen and the sequence keeps growing within one epoch', () => {
  const h = harness();
  const sent = () => h.pushes.splice(0).map(item => [item.channel,
    (item.push.event as { request?: { requestId: string } } | null)?.request?.requestId ?? null, item.push.epoch, item.push.seq, item.push.v, item.owner]);
  h.state.owned = [share('s-1', 'anthropic', [request('r-1'), request('r-2')])];
  h.state.failPublish = 1;
  h.events.start();
  assert.deepEqual(sent(), [
    [PROVIDER_SHARE_IPC.REQUESTED, 'r-2', 'epoch-1', 2, 1, OWNER_A], [PROVIDER_SHARE_IPC.OWNED_CHANGED, null, 'epoch-1', 3, 1, OWNER_A],
  ], 'later requests and the owned change still go out after one failed publish');
  h.fireOwned();
  assert.deepEqual(sent(), [[PROVIDER_SHARE_IPC.REQUESTED, 'r-1', 'epoch-1', 4, 1, OWNER_A]], 'the failed request is retried on the next owned change');
  h.state.owned = [share('s-1', 'anthropic', [request('r-1'), request('r-2')]), share('s-2', 'openai')];
  h.state.failPublish = 1;
  h.fireOwned();
  assert.deepEqual(sent(), []);
  h.fireOwned();
  assert.deepEqual(sent(), [[PROVIDER_SHARE_IPC.OWNED_CHANGED, null, 'epoch-1', 6, 1, OWNER_A]], 'a failed owned change is sent again');
  h.state.windows = { quietUntil: {}, watches: [{ hostDeviceId: 'remote-1', providerId: 'anthropic', until: NOW + 1000 }] };
  const observe = h.events.watchedObserver();
  const remote = [{ shareId: 's-9', providerId: 'anthropic', providerLabel: 'Claude', requests: [request('w-1'), request('w-2')] }];
  h.state.failPublish = 1;
  observe('remote-1', remote);
  observe('remote-1', remote);
  assert.deepEqual(sent().map(([channel, requestId, , seq]) => [channel, requestId, seq]), [
    [PROVIDER_SHARE_IPC.REQUESTED, 'w-2', 8], [PROVIDER_SHARE_IPC.REQUESTED, 'w-1', 9],
  ], 'a failed watched request does not hide the next one and is retried on the next remote read');
});

test('switching accounts drops the previous owner state and stamps events with the new owner', () => {
  const h = harness();
  h.state.windows = { quietUntil: { anthropic: NOW + 1000 }, watches: [] };
  h.state.owned = [share('s-1', 'anthropic', [request('r-1')])];
  h.events.start();
  h.take();
  assert.deepEqual(h.events.quietRequestIds(), ['r-1']);
  h.state.owner = OWNER_B;
  h.state.generation = 'share-runtime:7';
  h.state.windows = { quietUntil: {}, watches: [] };
  assert.deepEqual(h.events.quietRequestIds(), []);
  assert.equal(h.pushes.length, 0, 'the previous account gets no clearing events after a switch');
  h.fireOwned();
  assert.deepEqual(h.pushes.map(item => [item.channel, item.owner, item.push.notice?.kind ?? null]), [
    [PROVIDER_SHARE_IPC.REQUESTED, OWNER_B, 'request'], [PROVIDER_SHARE_IPC.OWNED_CHANGED, OWNER_B, null],
  ]);
  h.pushes.length = 0;
  const signedInAgain = { dataOwnerId: 'owner-b', ownerGeneration: 5 };
  h.state.owner = signedInAgain;
  h.state.generation = 'share-runtime:8';
  h.fireOwned();
  assert.deepEqual(h.pushes.map(item => [item.channel, item.owner, item.push.notice?.kind ?? null]), [
    [PROVIDER_SHARE_IPC.REQUESTED, signedInAgain, 'request'], [PROVIDER_SHARE_IPC.OWNED_CHANGED, signedInAgain, null],
  ], 'a new data owner generation of the same account starts its own first-seen state');
  h.pushes.length = 0;
  h.state.owner = { dataOwnerId: null, ownerGeneration: 5 } as unknown as typeof OWNER_A;
  h.fireOwned();
  assert.equal(h.pushes.length, 0, 'no owner means no events');
});

test('the received list is published after a completed refresh, never as an unknown empty list, and once per state', () => {
  const h = harness();
  h.events.start();
  h.state.received = { list: [received('x-1')], confirmed: true, sequence: 0 };
  h.fireReceived();
  h.state.received = { list: [], confirmed: false, sequence: 1 };
  h.fireReceived();
  assert.deepEqual(h.take(), []);
  h.state.received = { list: [received('x-1')], confirmed: false, sequence: 2 };
  h.fireReceived();
  h.fireReceived();
  h.state.received = { ...h.state.received, confirmed: true, sequence: 3 };
  h.fireReceived();
  h.state.received = { list: [], confirmed: true, sequence: 4 };
  h.fireReceived();
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [received('x-1')], null],
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [received('x-1')], null],
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], null],
  ]);
});

test('settled requests reach the windows once and only while the generation and account that sent them are current', () => {
  const h = harness();
  h.events.start();
  const preview = { shareId: 'x-1', providerId: 'anthropic', providerLabel: 'Claude', deviceName: 'Studio', owner: person('Ada'),
    state: 'used' as const, expiresAt: '2026-12-24T00:00:00.000Z' };
  const settle = (requestId: string, status: ProviderShareRequestState['status'], shareId?: string): ProviderShareRequestState =>
    ({ requestId, status, pairingCode: '4321', expiresAt: '2026-12-24T00:00:00.000Z', ...(shareId ? { shareId, memberId: 'me' } : {}) });
  let current = true;
  const guest = h.events.guestEventsFor(() => current);
  guest.settled(settle('q-1', 'approved', 'x-1'), preview);
  guest.settled(settle('q-1', 'approved', 'x-1'), preview);
  guest.settled(settle('q-2', 'approved', 'x-2'), null);
  guest.settled(settle('q-3', 'rejected'), preview);
  guest.settled(settle('q-4', 'withdrawn'), preview);
  current = false;
  guest.settled(settle('q-5', 'rejected'), preview);
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.SETTLED, { state: settle('q-1', 'approved', 'x-1'), preview }, { kind: 'approved', name: 'Ada', provider: 'Claude' }],
    [PROVIDER_SHARE_IPC.SETTLED, { state: settle('q-2', 'approved', 'x-2'), preview: null }, { kind: 'approved', name: '', provider: '' }],
    [PROVIDER_SHARE_IPC.SETTLED, { state: settle('q-3', 'rejected'), preview }, { kind: 'rejected', name: 'Ada', provider: 'Claude' }],
    [PROVIDER_SHARE_IPC.SETTLED, { state: settle('q-4', 'withdrawn'), preview }, null],
  ]);
  const previous = h.events.guestEventsFor(() => true);
  h.state.owner = OWNER_B;
  h.state.generation = 'share-runtime:2';
  previous.settled(settle('q-6', 'approved', 'x-1'), preview);
  h.state.owner = null;
  const orphan = h.events.guestEventsFor(() => true);
  h.state.owner = OWNER_B;
  orphan.settled(settle('q-7', 'rejected'), preview);
  assert.deepEqual(h.take(), [], 'a result from the previous account or from no account never reaches the new one');
  h.events.guestEventsFor(() => true).settled(settle('q-8', 'rejected'), preview);
  assert.deepEqual(h.pushes.map(item => [item.channel, item.owner]), [[PROVIDER_SHARE_IPC.SETTLED, OWNER_B]],
    'the new account still gets its own results');
});

test('reshare requests refresh the owned view, notify once per record and name the member and provider', () => {
  const h = harness();
  h.state.owned = [share('s-1', 'anthropic')];
  h.events.start();
  h.take();
  const record = (id: string, shareId = 's-1'): ProviderShareReshareRecord => ({ id, key: `k-${id}`, name: `Task ${id}`, avatar: null,
    state: 'pending' as ProviderShareReshareRecord['state'], requestedAt: NOW, shareId, memberId: 'member-1', deviceId: 'device-2' });
  assert.equal(h.events.reshare.requested([record('a'), record('b')]), true);
  assert.equal(h.events.reshare.requested([record('a')]), false);
  assert.equal(h.events.reshare.requested([record('c', 's-404')]), true);
  assert.equal(h.events.reshare.changed(), true);
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.OWNED_CHANGED, null, null],
    [PROVIDER_SHARE_IPC.RESHARE_REQUESTED, null, { kind: 'reshare', owner: 'Mia', name: 'Task a', provider: 'Label anthropic', providerId: 'anthropic' }],
    [PROVIDER_SHARE_IPC.OWNED_CHANGED, null, null],
    [PROVIDER_SHARE_IPC.OWNED_CHANGED, null, null],
    [PROVIDER_SHARE_IPC.RESHARE_REQUESTED, null, null],
    [PROVIDER_SHARE_IPC.OWNED_CHANGED, null, null],
  ]);
});

test('requests on a watched remote link are announced once, listed until they disappear and can be forgotten', () => {
  const h = harness();
  h.state.windows = { quietUntil: {}, watches: [
    { hostDeviceId: 'remote-1', providerId: 'anthropic', linkId: LINK, until: NOW + 1000 },
    { hostDeviceId: 'remote-1', providerId: 'openai', until: NOW - 1 },
  ] };
  h.events.start();
  const observe = h.events.watchedObserver();
  const remote = [
    { shareId: 's-9', providerId: 'anthropic', providerLabel: 'Claude', requests: [request('w-1', LINK), request('w-2')] },
    { shareId: 's-8', providerId: 'openai', providerLabel: 'GPT', requests: [request('w-3')] },
  ];
  observe('remote-1', remote);
  observe('remote-1', remote);
  observe('remote-2', remote);
  const item = { request: request('w-1', LINK), share: { shareId: 's-9', providerId: 'anthropic', providerLabel: 'Claude' }, hostDeviceId: 'remote-1' };
  assert.deepEqual(h.take(), [[PROVIDER_SHARE_IPC.REQUESTED, item, { kind: 'watched-request', name: 'Guest w-1', provider: 'Claude' }]]);
  assert.deepEqual(h.events.watchedRequests(), [item]);
  observe('remote-1', [{ ...remote[0], requests: [] }]);
  assert.deepEqual(h.events.watchedRequests(), []);
  observe('remote-1', remote);
  assert.deepEqual(h.take(), [], 'a request seen once is not announced again');
  h.state.windows = { quietUntil: {}, watches: [{ hostDeviceId: 'remote-1', providerId: 'anthropic', until: NOW + 1000 }] };
  observe('remote-1', remote);
  assert.deepEqual(h.events.watchedRequests().map(entry => entry.request.requestId), ['w-2']);
  h.events.forgetWatched('w-2');
  assert.deepEqual(h.events.watchedRequests(), []);
  h.take();
  const stale = h.events.watchedObserver();
  h.state.generation = 'share-runtime:2';
  h.events.quietRequestIds();
  h.take();
  stale('remote-1', [{ ...remote[0], requests: [request('w-9')] }]);
  h.events.watchedObserver()('remote-1', [{ ...remote[0], requests: [request('w-10')] }]);
  assert.deepEqual(h.take().map(([, event]) => (event as { request: { requestId: string } }).request.requestId), ['w-10'],
    'a remote read started in the previous generation is dropped');
});

test('stopping and starting again for the same account re-sends the lists without announcing seen requests, and another account starts over', () => {
  const h = harness();
  h.state.owned = [share('s-1', 'anthropic', [request('r-1')])];
  h.state.received = { list: [received('x-1')], confirmed: true, sequence: 1 };
  h.events.start();
  h.take();
  h.events.stop();
  h.state.owned = [share('s-1', 'anthropic', [request('r-1'), request('r-2')])];
  h.events.start();
  assert.deepEqual(h.take().map(([channel, event]) => [channel, (event as { request?: { requestId: string } } | null)?.request?.requestId]), [
    [PROVIDER_SHARE_IPC.REQUESTED, 'r-2'], [PROVIDER_SHARE_IPC.OWNED_CHANGED, undefined], [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, undefined],
  ]);
  h.events.stop();
  h.state.owner = OWNER_B;
  h.events.start();
  assert.deepEqual(h.take().filter(([channel]) => channel === PROVIDER_SHARE_IPC.REQUESTED)
    .map(([, event]) => (event as { request: { requestId: string } }).request.requestId), ['r-1', 'r-2']);
});

test('seen sets are bounded and stopping detaches every subscription', () => {
  const h = harness({ limit: 2 });
  h.state.owned = [share('s-1', 'anthropic', [request('r-1'), request('r-2'), request('r-3')])];
  h.events.start();
  h.take();
  h.state.owned = [share('s-1', 'anthropic', [request('r-1')])];
  h.fireOwned();
  assert.deepEqual(h.take().map(([channel]) => channel), [PROVIDER_SHARE_IPC.REQUESTED, PROVIDER_SHARE_IPC.OWNED_CHANGED],
    'the oldest id falls out of a full seen set');
  h.events.stop();
  assert.equal(h.listeners.owned.size + h.listeners.received.size, 0);
  h.state.owned = [share('s-1', 'anthropic', [request('r-7')])];
  assert.equal(h.events.reshare.changed(), false);
  h.events.guestEventsFor(() => true).settled({ requestId: 'q', status: 'rejected', pairingCode: '1', expiresAt: '' }, null);
  assert.equal(h.pushes.length, 0);
});

test('invitation-only changes emit RECEIVED_CHANGED with single or aggregated notices, deduplicate across reconnects and propagate revocations', () => {
  const h = harness();
  const invite = (memberId: string, ownerName: string, providerLabel: string, invitedAt = '2026-12-29T00:00:00.000Z'): ProviderShareInvitation => ({
    shareId: `share-${memberId}`,
    memberId,
    providerId: 'anthropic',
    providerLabel,
    hostDeviceId: 'device-9',
    deviceName: 'Studio',
    owner: person(ownerName),
    invitedAt,
    ownerPaused: false,
  });
  h.events.start();
  h.state.received = { list: [], invitations: [invite('m-1', 'Ada', 'Claude')], confirmed: true, sequence: 1 };
  h.state.failPublish = 1;
  h.fireReceived();
  assert.deepEqual(h.take(), [], 'failed publish does not mark invitation seen');

  h.fireReceived();
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], { kind: 'invitation', name: 'Ada', provider: 'Claude' }],
  ]);

  h.state.received = { list: [], invitations: [invite('m-1', 'Ada', 'Claude')], confirmed: true, sequence: 2 };
  h.fireReceived();
  assert.deepEqual(h.take(), [], 'unchanged invitations do not re-emit or re-notify');

  h.state.received = {
    list: [],
    invitations: [invite('m-1', 'Ada', 'Claude'), invite('m-2', 'Bob', 'GPT'), invite('m-3', 'Cara', 'Gemini')],
    confirmed: true,
    sequence: 3,
  };
  h.fireReceived();
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], { kind: 'invitation-multiple', name: '', provider: '', count: 2 }],
  ]);

  h.state.generation = 'share-runtime:2';
  h.fireReceived();
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.OWNED_CHANGED, null, null],
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], null],
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], null],
  ], 'reconnect refreshes the received view without re-notifying seen invitations');

  h.state.received = { list: [], invitations: [invite('m-1', 'Ada', 'Claude', '2026-12-29T01:00:00.000Z')], confirmed: true, sequence: 4 };
  h.fireReceived();
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], { kind: 'invitation', name: 'Ada', provider: 'Claude' }],
  ], 'a re-invitation with a newer invitedAt notifies again');

  h.state.received = { list: [], invitations: [], confirmed: true, sequence: 5 };
  h.fireReceived();
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], null],
  ], 'revoking the last invitation still propagates RECEIVED_CHANGED without a notice');

  h.state.owner = OWNER_B;
  h.state.generation = 'share-runtime:3';
  h.state.received = { list: [], invitations: [invite('m-1', 'Ada', 'Claude', '2026-12-29T01:00:00.000Z')], confirmed: true, sequence: 6 };
  h.fireReceived();
  assert.deepEqual(h.take(), [
    [PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], { kind: 'invitation', name: 'Ada', provider: 'Claude' }],
  ], 'account switch clears seen invitation memory');
});
