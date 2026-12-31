import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { InvokeResultPayload } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { parityRow } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { parseRemoteTargetUnavailable } from '../../../desktop/src/shared/hostRemoteTargets.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostShareRevocation } from '../device-link/hostShareRevocationCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { parseTypedError } from '../typed-error.mjs';
import { createHostSharedModelSource, type SharedModelLink, type SharedModelSharing } from './shared-model-source.ts';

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
    rows: [parityRow('a')] as Array<Record<string, unknown>>, offline: false, reads: 0, listed: 0,
    peerRegion: null as boolean | null, disabled: [] as string[], generation: 1, held: false, hold: 0, connected: true,
    reply: { ok: true, result: { providers: [PROVIDER] } } as InvokeResultPayload,
    sharing: null as SharedModelSharing | null,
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
    async invokeGuardedDeviceRead() { state.reads++; return state.reply; },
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
    sharing: () => state.sharing,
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
  assert.equal(f.state.reads, 1);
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
  assert.equal(f.state.reads + offline.state.reads, 0);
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

test('while sharing runs on this Host its session is the only reader, and this source reads again once it stops', async t => {
  const f = setup(t);
  const ownAccess = await f.source.location.prepareAccess('share:a');
  const ownSession = f.source.session;
  assert.equal(f.state.listed, 1);
  const shared = { listed: 0, live: true, rows: [{ ...parityRow('b'), status: 'active' }] as Array<Record<string, unknown>> };
  const session = {
    access: {
      shareDirectory: () => ({
        captureShareGuestAccess: () => ({ assertCurrent() { assert.ok(shared.live, 'sharing stopped'); } }),
        readCatalog: async () => f.state.reply,
      }),
      receivedShares: () => ({
        list: () => shared.rows, removed: (id: string) => id === 'gone', requests: () => ({ refresh: async () => { shared.listed++; } }),
      }),
      onReceivedChanged: () => () => {},
    },
    lifecycle: { runtimeKey: () => 'sharing', onRuntimeChanged: () => () => {} },
  } as unknown as NonNullable<SharedModelSharing['session']>;
  let changed = 0;
  f.source.onChanged(() => { changed++; });
  f.state.sharing = { session, crossRegion: null };
  f.source.sharingChanged();
  assert.equal(changed, 1);
  assert.throws(ownAccess);
  assert.equal(f.source.session, session);
  f.state.peerRegion = true;
  const sharedAccess = await f.source.location.prepareAccess('share:b');
  await assert.rejects(f.source.location.prepareAccess('share:gone'), code('REMOTE_AGENT_SHARE_REMOVED'));
  await assert.rejects(f.source.location.prepareAccess('share:a'), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
  assert.equal(shared.listed, 2);
  f.state.sharing = { session: null, crossRegion: null };
  await assert.rejects(f.source.location.prepareAccess('share:a'), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
  assert.equal(f.source.session, null);
  for (const listener of [...f.relay]) listener();
  assert.equal(f.state.listed, 1, 'nothing is read here while sharing runs');

  shared.live = false;
  f.state.sharing = null;
  f.state.peerRegion = null;
  f.source.sharingChanged();
  assert.throws(sharedAccess);
  assert.equal(f.source.session, ownSession);
  await assert.doesNotReject(f.source.location.prepareAccess('share:a'));
  assert.equal(f.state.listed, 2);
});

test('closing the source detaches every listener and stops offering shares', async t => {
  const f = setup(t);
  await f.source.location.prepareAccess('share:a');
  let changes = 0;
  f.source.onChanged(() => { changes++; });
  f.source.deviceLink();
  assert.deepEqual([f.relay.size, f.holds.size], [1, 1]);
  for (const listener of [...f.relay]) listener();
  assert.equal(changes, 1);
  f.source.close();
  assert.deepEqual([f.relay.size, f.holds.size], [0, 0]);
  assert.equal(f.source.deviceLink(), null);
  assert.throws(() => f.source.location.captureAccess('share:a'), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
});
