import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareGuestPeer, providerShareHostPeer, sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import {
  createGroupDeviceAuthorization,
  GROUP_DEVICE_AUTHORIZATION_EXPIRED,
  type GroupDeviceAuthorizationContext,
  type GroupDeviceAuthorizationPorts,
  type GroupSessionAccess,
} from './deviceAuthorizationCore.ts';

function harness() {
  const state = {
    context: { controllerDeviceId: 'phone', channel: 'maker:send' } as GroupDeviceAuthorizationContext | undefined,
    access: 'ok' as 'ok' | 'throw',
    accessUnavailable: false,
    link: true,
    linkUnavailable: false,
    deadLinks: new Set<number>(),
    channelAllowed: true,
    session: 'ordinary' as GroupSessionAccess,
    sharedTask: false,
    accessCaptures: 0,
    linkCaptures: 0,
  };
  const ports: GroupDeviceAuthorizationPorts = {
    invokeContext: () => state.context,
    captureAccess() {
      state.accessCaptures++;
      if (state.accessUnavailable) return null;
      return () => { if (state.access === 'throw') throw new Error('access changed'); };
    },
    captureLink() {
      const index = ++state.linkCaptures;
      if (state.linkUnavailable) return null;
      let live = true;
      return () => live &&= state.link && !state.deadLinks.has(index);
    },
    channelAllowed: () => state.channelAllowed,
    sessionAccess: () => state.session,
    sharedTaskSessionActive: () => state.sharedTask,
  };
  const check = createGroupDeviceAuthorization(ports);
  const assertAuthorized = (peer: string, channel: string, sessionId: string, source = state.context) =>
    check(peer, channel, sessionId, source as GroupDeviceAuthorizationContext);
  const begin = () => {
    const source: GroupDeviceAuthorizationContext = { controllerDeviceId: 'phone', channel: 'maker:send' };
    state.context = source;
    assertAuthorized('phone', 'maker:send', 'session-1');
    state.context = undefined;
    return () => assertAuthorized('phone', 'maker:send', 'session-1', source);
  };
  return { state, check, assertAuthorized, begin };
}

const expired = new RegExp(GROUP_DEVICE_AUTHORIZATION_EXPIRED);

test('an authorized controller passes every checkpoint of one invoke and the baseline is taken once', () => {
  const { state, assertAuthorized } = harness();
  for (let round = 0; round < 5; round++) assertAuthorized('phone', 'maker:send', 'session-1');
  assert.equal(state.accessCaptures, 1);
  assert.equal(state.linkCaptures, 1);
});

test('visible and background sessions are accepted like an ordinary one', () => {
  for (const access of ['visible', 'background'] as const) {
    const { state, assertAuthorized } = harness();
    state.session = access;
    assertAuthorized('phone', 'maker:send', 'session-1');
    assertAuthorized('phone', 'maker:send', 'session-1');
  }
});

test('a session that is hidden from the sidebar while the turn runs keeps its authorization', () => {
  const { state, assertAuthorized } = harness();
  assertAuthorized('phone', 'maker:send', 'session-1');
  state.session = 'background';
  assertAuthorized('phone', 'maker:send', 'session-1');
  state.session = 'ordinary';
  assertAuthorized('phone', 'maker:send', 'session-1');
});

const staleChanges: [string, (state: ReturnType<typeof harness>['state']) => void][] = [
  ['the channel is no longer allowed', state => { state.channelAllowed = false; }],
  ['the device authorization changes', state => { state.access = 'throw'; }],
  ['the link is replaced', state => { state.link = false; }],
  ['the session becomes hidden', state => { state.session = 'hidden'; }],
  ['the session disappears', state => { state.session = 'missing'; }],
  ['the session joins a shared task', state => { state.sharedTask = true; }],
];

for (const [name, change] of staleChanges) {
  test(`the old authorization stops at the next checkpoint when ${name}`, () => {
    const { state, assertAuthorized } = harness();
    assertAuthorized('phone', 'maker:send', 'session-1');
    change(state);
    assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1'), expired);
  });
}

test('a lost authorization stays lost for the invoke after the state recovers', () => {
  const { state, assertAuthorized } = harness();
  assertAuthorized('phone', 'maker:send', 'session-1');
  state.access = 'throw';
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1'), expired);
  state.access = 'ok';
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1'), expired);
});

test('a new invoke after recovery takes a fresh baseline', () => {
  const { state, assertAuthorized } = harness();
  assertAuthorized('phone', 'maker:send', 'session-1');
  state.access = 'throw';
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1'), expired);
  state.access = 'ok';
  state.context = { controllerDeviceId: 'phone', channel: 'maker:send' };
  assertAuthorized('phone', 'maker:send', 'session-1');
  assert.equal(state.accessCaptures, 2);
});

test('each invoke keeps its own baseline', () => {
  const { state, assertAuthorized } = harness();
  const first = state.context;
  assertAuthorized('phone', 'maker:send', 'session-1');
  state.context = { controllerDeviceId: 'phone', channel: 'maker:send' };
  assertAuthorized('phone', 'maker:send', 'session-2');
  state.link = false;
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-2'), expired);
  state.link = true;
  state.context = first;
  assertAuthorized('phone', 'maker:send', 'session-1');
});

test('a checkpoint that runs after the invoke scope has ended keeps the turn baseline and still loses it on a change', () => {
  const { state, assertAuthorized } = harness();
  const source = state.context;
  assertAuthorized('phone', 'maker:send', 'session-1');
  state.context = undefined;
  assertAuthorized('phone', 'maker:send', 'session-1', source);
  assert.equal(state.accessCaptures, 1);
  state.link = false;
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1', source), expired);
});

test('a checkpoint outside any invoke scope for a turn that never started is refused', () => {
  const { state, assertAuthorized } = harness();
  state.context = undefined;
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1', { controllerDeviceId: 'phone', channel: 'maker:send' }), expired);
  assert.equal(state.accessCaptures, 0);
});

test('a revoked earlier invoke stays refused after a later invoke of the same controller, channel and session succeeds', () => {
  const { state, begin } = harness();
  const first = begin();
  state.access = 'throw';
  assert.throws(first, expired);
  state.access = 'ok';
  const second = begin();
  second();
  assert.throws(first, expired);
  second();
});

test('two interleaved invokes of the same controller, channel and session each answer for their own link only', () => {
  const { state, begin } = harness();
  const first = begin();
  const second = begin();
  for (let round = 0; round < 3; round++) { first(); second(); }
  state.deadLinks.add(2);
  assert.throws(second, expired);
  first();
  const third = begin();
  state.deadLinks.add(1);
  assert.throws(first, expired);
  third();
  assert.throws(second, expired);
});

test('a checkpoint without the original invoke object is refused, even when an invoke with the same fields is current', () => {
  const { state, check, assertAuthorized } = harness();
  const source = state.context!;
  assertAuthorized('phone', 'maker:send', 'session-1');
  for (const lost of [undefined, null, { ...source }, 'phone'] as unknown[]) {
    assert.throws(() => check('phone', 'maker:send', 'session-1', lost as GroupDeviceAuthorizationContext), expired, String(lost));
  }
  state.context = undefined;
  assert.throws(() => check('phone', 'maker:send', 'session-1', { ...source }), expired);
  assertAuthorized('phone', 'maker:send', 'session-1', source);
});

test('a reply check that runs in an outer or another invoke scope still answers for its own invoke only', () => {
  const { state, assertAuthorized } = harness();
  const outer: GroupDeviceAuthorizationContext = { controllerDeviceId: 'phone', channel: 'maker:send' };
  const inner: GroupDeviceAuthorizationContext = { ...outer };
  state.context = inner;
  assertAuthorized('phone', 'maker:send', 'session-1');
  state.context = outer;
  assertAuthorized('phone', 'maker:send', 'session-1', inner);
  assertAuthorized('phone', 'maker:send', 'session-1');
  assert.equal(state.linkCaptures, 2);
  state.deadLinks.add(1);
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1', inner), expired);
  assertAuthorized('phone', 'maker:send', 'session-1');
  state.context = undefined;
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1', inner), expired);
  assertAuthorized('phone', 'maker:send', 'session-1', outer);
});

test('the first call refuses when it cannot be judged', () => {
  const cases: [string, (state: ReturnType<typeof harness>['state']) => void][] = [
    ['there is no invoke context', state => { state.context = undefined; }],
    ['the device authorization cannot be captured', state => { state.accessUnavailable = true; }],
    ['the link cannot be captured', state => { state.linkUnavailable = true; }],
    ['the channel is not allowed', state => { state.channelAllowed = false; }],
    ['the session cannot be seen', state => { state.session = 'missing'; }],
    ['the context belongs to a shared task', state => { state.context = { controllerDeviceId: 'phone', channel: 'maker:send', sharedTask: {} }; }],
    ['the context names another controller', state => { state.context = { controllerDeviceId: 'tablet', channel: 'maker:send' }; }],
    ['the context names another channel', state => { state.context = { controllerDeviceId: 'phone', channel: 'maker:other' }; }],
  ];
  for (const [name, change] of cases) {
    const { state, assertAuthorized } = harness();
    change(state);
    assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1'), expired, name);
  }
  const { state, assertAuthorized } = harness();
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1', { controllerDeviceId: 'phone', channel: 'maker:send' }), expired, 'the source is not the current invoke');
  assert.equal(state.accessCaptures, 0);
});

test('shared-task, share-guest and malformed identities are refused before anything is captured', () => {
  const peers = ['', '  ', providerShareGuestPeer('share-1', 'member-1', 'device-1'), providerShareHostPeer('share-1', 'device-1'),
    sharedTaskGuestPeer('task-1', 'member-1', 'device-1'), sharedTaskHostPeer('task-1', 'device-1')];
  for (const peer of peers) {
    const { state, assertAuthorized } = harness();
    state.context = { controllerDeviceId: peer, channel: 'maker:send' };
    assert.throws(() => assertAuthorized(peer, 'maker:send', 'session-1'), expired, peer);
    assert.equal(state.accessCaptures, 0, peer);
  }
  for (const id of ['', 'a b', 'x'.repeat(129), '../x']) {
    const { state, assertAuthorized } = harness();
    assert.throws(() => assertAuthorized('phone', 'maker:send', id), expired, id);
    assert.equal(state.accessCaptures, 0, id);
  }
  const { state, assertAuthorized } = harness();
  assert.throws(() => assertAuthorized('phone', '', 'session-1'), expired);
  assert.equal(state.accessCaptures, 0);
});

test('a later call that changes controller, channel or session is refused', () => {
  const changed: [string, string, string][] = [['tablet', 'maker:send', 'session-1'], ['phone', 'maker:other', 'session-1'], ['phone', 'maker:send', 'session-2']];
  for (const args of changed) {
    const { assertAuthorized } = harness();
    assertAuthorized('phone', 'maker:send', 'session-1');
    assert.throws(() => assertAuthorized(...args), expired, args.join());
  }
});

test('an unexpected port failure becomes the same refusal with no detail leaked', () => {
  const { state, assertAuthorized } = harness();
  assertAuthorized('phone', 'maker:send', 'session-1');
  state.access = 'throw';
  assert.throws(() => assertAuthorized('phone', 'maker:send', 'session-1'), error => error instanceof Error && error.message === GROUP_DEVICE_AUTHORIZATION_EXPIRED);
});

test('the check is synchronous and returns nothing', () => {
  const { assertAuthorized } = harness();
  assert.equal(assertAuthorized('phone', 'maker:send', 'session-1'), undefined);
});
