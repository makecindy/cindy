import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { providerShareHostPeer, type InvokeResultPayload } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { parityRow } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { parseRemoteTargetUnavailable } from '../../../desktop/src/shared/hostRemoteTargets.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import type { GuardedDeviceRead } from '../device-link/guarded-read.ts';
import { createHostShareRevocation } from '../device-link/hostShareRevocationCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { parseTypedError } from '../typed-error.mjs';
import { createHostSharedModelSource, type SharedModelLink } from './shared-model-source.ts';

const MODEL = 'claude-opus';
const PROVIDER = {
  id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true, agents: ['claude-code'],
  auth: { method: 'oauth', native: 'claude' }, remoteInvocationEnabled: true,
  models: { 'claude-code': [{ id: MODEL, name: 'Opus', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
};
const code = (expected: string) => (error: unknown) => {
  assert.equal(parseTypedError(error)?.code, expected, String(error));
  return true;
};
let owners = 0;

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-model-source-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'shared-model-owner-' + ++owners, true);
  const state = {
    rows: [parityRow('a')] as Array<Record<string, unknown>>, offline: false, reads: [] as GuardedDeviceRead[], listed: 0,
    peerRegion: null as boolean | null, disabled: [] as string[], generation: 1, held: false, hold: 0, connected: true, allowed: true,
    reply: { ok: true, result: { providers: [PROVIDER] } } as InvokeResultPayload,
  };
  t.mock.method(hostOutbound, 'outboundFetch', async (_url: string, _request: RequestInit, beforeDispatch?: () => void) => {
    beforeDispatch?.();
    state.listed++;
    if (state.offline) throw new TypeError('fetch failed');
    return Response.json({ shares: state.rows });
  });
  const relay = new Set<() => void>();
  const holds = new Set<() => void>();
  const link = {
    shareRevocation: createHostShareRevocation({
      settingsReadable: () => true,
      readDisabledControlDeviceIds: () => state.disabled,
      remoteControlAccessGeneration: () => state.generation,
      deviceAccessGeneration: () => 0,
      readCloseEpoch: () => 0,
    }),
    relay: { onChanged(listener: () => void) { relay.add(listener); return () => { relay.delete(listener); }; } },
    readRelaySettings: () => null,
    peerRegionShare: () => state.peerRegion,
    receivedSharesAllowed: () => state.allowed,
    async invokeGuardedDeviceRead(read: GuardedDeviceRead) {
      state.reads.push(read);
      read.signal?.throwIfAborted();
      return state.reply;
    },
  } as unknown as SharedModelLink;
  const source = createHostSharedModelSource({
    serverApi: createHostServerApi({ token: () => 'synthetic', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    account: () => ({ realm: 'global', authenticated: true }),
    deviceId: () => 'cloud-host',
    deviceLink: () => state.connected ? link : null,
    passportId: () => 'guest-passport',
    holdGeneration: () => state.hold,
    isProfileHeld: () => state.held,
    onProfileHold(listener) { holds.add(listener); return () => { holds.delete(listener); }; },
    warn() {},
  });
  t.after(() => {
    source.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { state, source, relay, holds };
}

test('a Host with its own settings confirms a received share and reads its live models', async t => {
  const f = setup(t);
  assert.equal(f.state.listed, 0);
  const assertAccess = await f.source.location.prepareAccess('share:a');
  assert.doesNotThrow(assertAccess);
  const catalog = await f.source.location.readRuntimeCatalog('share:a', 'claude-code', MODEL, 'anthropic', false);
  assert.deepEqual(catalog.views.map(view => view.id), ['anthropic']);
  assert.equal(f.state.reads.length, 1);
  await assert.rejects(f.source.location.readRuntimeCatalog('share:a', 'claude-code', 'other-model', 'anthropic', false),
    code('MODEL_SELECTION_UNAVAILABLE'));
});

test('a share that is paused, unknown or unreadable is refused with its own reason', async t => {
  const f = setup(t);
  f.state.rows = [{ ...parityRow('a'), status: 'paused' }];
  await assert.rejects(f.source.location.prepareAccess('share:a'), code('REMOTE_AGENT_SHARE_PAUSED'));
  await assert.rejects(f.source.location.prepareAccess('share:missing'), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
  f.state.peerRegion = false;
  await assert.rejects(f.source.location.prepareAccess('share:missing'), code('REMOTE_AGENT_SHARE_REMOVED'));
  f.state.peerRegion = true;
  await assert.rejects(f.source.location.prepareAccess('share:missing'), (error: Error) =>
    parseRemoteTargetUnavailable(error.message) === 'share-cross-region');
  await assert.rejects(f.source.location.prepareAccess('device-b'), code('INVALID_PARAMS'));
  const offline = setup(t);
  offline.state.offline = true;
  await assert.rejects(offline.source.location.prepareAccess('share:a'), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
  assert.equal(f.state.reads.length + offline.state.reads.length, 0);
});

test('a failed run rechecks the share, so a pause or removal the Host had not heard of is named', async t => {
  const f = setup(t);
  await f.source.location.prepareAccess('share:a');
  await assert.doesNotReject(f.source.recheckAccess('share:a'));
  f.state.offline = true;
  await assert.doesNotReject(f.source.recheckAccess('share:a'));
  f.state.offline = false;
  f.state.rows = [{ ...parityRow('a'), status: 'paused' }];
  await assert.doesNotReject(f.source.location.prepareAccess('share:a'));
  await assert.rejects(f.source.recheckAccess('share:a'), code('REMOTE_AGENT_SHARE_PAUSED'));
  f.state.rows = [];
  f.state.peerRegion = false;
  await assert.rejects(f.source.recheckAccess('share:a'), code('REMOTE_AGENT_SHARE_REMOVED'));
});

test('access already granted ends when the share is turned off, the profile is held or the connection goes away', async t => {
  const changes: Array<[string, (state: ReturnType<typeof setup>['state']) => void]> = [
    ['share turned off', state => { state.disabled = ['share:a']; }],
    ['control changed', state => { state.generation++; }],
    ['profile held', state => { state.held = true; state.hold++; }],
    ['disconnected', state => { state.connected = false; }],
  ];
  for (const [name, change] of changes) {
    const f = setup(t);
    const assertAccess = await f.source.location.prepareAccess('share:a');
    change(f.state);
    assert.throws(assertAccess, name);
  }
});

test('the picker waits for the first share list and is offered every share this Host can run, named after its provider and sharer', async t => {
  const f = setup(t);
  f.state.rows = [
    parityRow('a'), { ...parityRow('asleep'), hostOnline: false }, { ...parityRow('paused'), status: 'paused' }, parityRow('off'),
    { ...parityRow('engine'), providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' },
  ];
  f.state.disabled = ['share:off'];
  assert.deepEqual(await f.source.modelCatalog.sharedLocations(), {
    status: 'complete',
    locations: ['a', 'asleep'].map(shareId => ({
      agentDeviceId: 'share:' + shareId, name: 'Anthropic · Owner',
      favoriteSource: { shareId, memberId: 'member-' + shareId, providerId: 'anthropic', owner: { region: 'global' } },
    })),
  });
});

test('the picker is told when a share is paused, and not when a recheck finds nothing new', async t => {
  const f = setup(t);
  let notices = 0;
  f.source.modelCatalog.onSharedLocationsChanged(() => { notices++; });
  await f.source.modelCatalog.sharedLocations();
  await f.source.recheckAccess('share:a');
  await nextTurn();
  assert.equal(notices, 0);
  f.state.rows = [{ ...parityRow('a'), status: 'paused' }, parityRow('b')];
  await assert.rejects(f.source.recheckAccess('share:a'), code('REMOTE_AGENT_SHARE_PAUSED'));
  await nextTurn();
  assert.equal(notices, 1);
  assert.deepEqual((await f.source.modelCatalog.sharedLocations()).locations.map(location => location.agentDeviceId), ['share:b']);
});

test('a Host that may not use received shares tells the picker so at once, without asking the server: no shares', async t => {
  const f = setup(t);
  f.state.allowed = false;
  assert.deepEqual(await f.source.modelCatalog.sharedLocations(), { status: 'complete', locations: [] });
  assert.equal(f.state.listed, 0);
});

test('a picker read asks the sharer, and one that cannot be reached in time ends as a timeout', async t => {
  const f = setup(t);
  await f.source.modelCatalog.sharedLocations();
  const read = () => f.source.modelCatalog.readShared('share:a', 'maker:get-capabilities', ['codex'], () => {});
  f.state.reply = { ok: true, result: { agentKind: 'codex' } };
  assert.deepEqual(await read(), f.state.reply);
  assert.deepEqual(f.state.reads.map(({ peer, channel, args }) => [peer, channel, args]),
    [[providerShareHostPeer('a', 'owner-mac-a'), 'maker:get-capabilities', ['codex']]]);
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('too late', 'TimeoutError')));
  await assert.rejects(read(), code('DEVICE_LINK_TIMEOUT'));
});

test('a retry loads the shares again, and a share counts as removed only once its region is known', async t => {
  const f = setup(t);
  const { assertSharedNotRemoved, retryShared, sharedLocations } = f.source.modelCatalog;
  f.state.offline = true;
  assert.deepEqual(await sharedLocations(), { status: 'degraded', locations: [] });
  await assert.rejects(retryShared('share:a'), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
  f.state.offline = false;
  await retryShared('share:a');
  assert.deepEqual((await sharedLocations()).locations.map(location => location.agentDeviceId), ['share:a']);
  f.state.rows = [];
  await f.source.recheckAccess('share:a');
  assert.doesNotThrow(() => assertSharedNotRemoved('a'));
  f.state.peerRegion = false;
  assert.throws(() => assertSharedNotRemoved('a'), code('REMOTE_AGENT_SHARE_REMOVED'));
});

test('closing the source detaches every listener and stops offering shares', async t => {
  const f = setup(t);
  await f.source.location.prepareAccess('share:a');
  assert.equal((await f.source.modelCatalog.sharedLocations()).locations.length, 1);
  let changes = 0;
  f.source.onChanged(() => { changes++; });
  f.source.deviceLink();
  assert.deepEqual([f.relay.size, f.holds.size], [1, 1]);
  for (const listener of [...f.relay]) listener();
  assert.equal(changes, 1);
  f.source.close();
  assert.deepEqual([f.relay.size, f.holds.size], [0, 0]);
  assert.equal(f.source.deviceLink(), null);
  assert.deepEqual(await f.source.modelCatalog.sharedLocations(), { status: 'degraded', locations: [] });
  assert.throws(() => f.source.location.captureAccess('share:a'), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
});
