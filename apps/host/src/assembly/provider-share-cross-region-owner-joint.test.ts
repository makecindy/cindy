import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { providerShareGuestPeer, providerShareHostPeer, type ProviderShareReceived } from '@cindy/device-link';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import { createHostCrossRegionLiveCore } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import {
  createRealDeviceLinkHarness, GUEST_DEVICE, MODEL_ALLOWED, MODEL_DENIED, readRecordedTurns,
} from '../test-support/provider-share-device-link-owner.js';
import { until } from '../test-support/provider-share-relay.js';
import { DEVICE, MEMBER, PROVIDER, SHARE } from '../test-support/provider-share-world.js';
import { createHostCrossRegionShareGuestOutboundLink } from './provider-share-cross-region-outbound-link.ts';
import { createHostShareGuestOutbound } from './provider-share-guest-outbound.ts';

const PEER = providerShareGuestPeer(SHARE, MEMBER, GUEST_DEVICE);
const WIRE = providerShareHostPeer(SHARE, DEVICE);
const say = (content: string) => [{ type: 'user', content }];

async function crossRegionPair(t: TestContext) {
  let disconnectGuest = () => {};
  t.after(() => disconnectGuest());
  const owner = await createRealDeviceLinkHarness(t);
  await owner.models.set(PROVIDER, [MODEL_ALLOWED], MEMBER, () => {});
  const { deviceLink, started } = await owner.activateAndBind();
  assert.ok(started);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-xregion-owner-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const share: ProviderShareReceived = {
    shareId: SHARE, memberId: MEMBER, owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    providerId: PROVIDER, providerLabel: PROVIDER, hostDeviceId: DEVICE, deviceName: 'Owner desk',
    hostOnline: true, hostCapable: true, status: 'active',
  };
  const guest = { shares: [share], issued: 0, sockets: 0 };
  const live = createHostCrossRegionLiveCore({
    account: () => 'a'.repeat(64),
    epoch: () => 'epoch-1',
    peerRegion: () => 'global',
    isWritable: () => true,
    assertWritable: () => {},
    onInvalidated: () => () => {},
    peerBase: async () => 'https://link.global.fixture.invalid/',
    identityCard: async (_purpose, _nonce, beforeDispatch) => { beforeDispatch(); return 'synthetic-identity-card'; },
    peerRequest: async (_base, request, _body, init) => {
      init.beforeDispatch();
      if (request === '/directory') return { shares: guest.shares };
      const credential = guest.shares.length ? String(guest.issued++).padStart(43, 'c') : null;
      if (credential) owner.relay.issue(credential, { deviceId: GUEST_DEVICE, shareId: SHARE, memberId: MEMBER });
      return { shares: guest.shares, credential, expiresAt: new Date(Date.now() + 12 * 3_600_000).toISOString(), directoryReadSupported: true };
    },
    device: () => ({ id: GUEST_DEVICE, name: 'Guest Mac', platform: 'darwin' }),
    appVersion: () => 'test',
    sha256Hex: value => `sha:${value}`,
    markerFile: dir => (dir ? path.join(dir, 'provider-share-regions.json') : null),
    markerFs: {
      readText: file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } },
      mkdirp: async dir => { await fsPromises.mkdir(dir, { recursive: true }); },
      writeFile: (file, text) => fsPromises.writeFile(file, text, 'utf8'),
      rename: (from, to) => fsPromises.rename(from, to),
      remove: file => fsPromises.rm(file, { force: true }),
    },
    createWebSocket: (_url, headers) => {
      guest.sockets++;
      return new WebSocket(owner.relay.wsUrl, { headers });
    },
    log: { warn() {} },
  });
  live.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: root });
  await live.guestCrossRegion.waitForReceived();
  const link = createHostCrossRegionShareGuestOutboundLink({
    live, current: () => true, assertWritable: () => {}, ownerScopeKey: () => 'guest-owner', holdGeneration: () => 1,
    isSameRegionShare: () => false, extraChanges: [],
  });
  const outbound = createHostShareGuestOutbound({
    writable: () => true,
    shareDirectory: () => ({
      captureShareGuestAccess(shareId: string) {
        const handle = live.capturePeerHandle(providerShareHostPeer(shareId, DEVICE));
        return {
          shareId, memberId: MEMBER, hostDeviceId: DEVICE, accessEpoch: handle.permissionEpoch, refusal: 0, revocation: {} as never,
          assertCurrent() {
            handle.assertActive();
            if (!live.guestCrossRegion.received().some(row => row.shareId === shareId)) throw createIpcError('PERMISSION_DENIED', 'share revoked');
          },
        };
      },
    }),
    link: () => link,
    changes: [...link.changes],
  });
  disconnectGuest = () => { outbound.dispose(); live.guestCrossRegion.stop(); };

  const connected = () => { try { return live.capturePeerHandle(WIRE).client.getStatus() === 'online'; } catch { return false; } };
  await until(connected, 'the guest to connect in the region of the owner');
  const seen = { text: [] as string[], turns: 0, closed: [] as string[] };
  const start = (sessionId: string, model = MODEL_ALLOWED) => outbound.start({
    shareId: SHARE, sessionId, agentKind: 'claude-code', payload: owner.openPayload(sessionId, { model }).payload.json,
    handlers: {
      onEvent(event) {
        const item = event as { type?: string; text?: string };
        if (item.type === 'text') seen.text.push(item.text!);
        if (item.type === 'done') seen.turns++;
      },
      onState() {}, onWs() {},
      onRequest: async () => ({ ok: false, error: { code: 'UNSUPPORTED', message: 'unused' } }) as never,
      onClosed: reason => { seen.closed.push(reason); },
    },
  });
  return {
    owner, deviceLink, guest, live, outbound, seen, start, connected,
    runs: owner.fakeMaker.runs,
    controllers: () => deviceLink.providerShareRuns.activeControllers(),
    async recorded() {
      await started.service.guests!.settled();
      return readRecordedTurns(started.service.writer.usageFile, SHARE, MEMBER);
    },
    async removeGuest() {
      owner.fx.state.members = [];
      await started.service.current()!.command.lifecycle.refresh('revoke-member');
      await owner.ownerActivation.syncAccess();
    },
  };
}

test('a guest from another region starts and continues a task on this computer, and each turn is recorded once', async t => {
  const f = await crossRegionPair(t);
  await assert.rejects(f.start('blocked-model', MODEL_DENIED));
  assert.equal(f.runs.length, 0);
  const { runId } = await f.start('task');
  assert.deepEqual([f.runs.length, f.runs[0]!.guest, f.controllers()], [1, true, [PEER]]);
  await f.outbound.send('task', say('turn-1'), { runId });
  await until(() => f.seen.turns === 1, 'the first turn');
  await f.outbound.send('task', say('turn-2'), { runId });
  await until(() => f.seen.turns === 2, 'the second turn');
  assert.deepEqual(f.seen.text, ['reply:1', 'reply:2']);
  await f.outbound.close('task');
  await until(() => f.runs[0]!.closed, 'the task to close');
  assert.deepEqual(await f.recorded(), { turns: 2, tokens: 50 });
});

test('a guest from another region stops a turn while it is running', async t => {
  const f = await crossRegionPair(t);
  const { runId } = await f.start('task');
  f.owner.fakeMaker.pauseNextSend();
  const turn = f.outbound.send('task', say('long turn'), { runId }).then(() => 'answered', () => 'ended');
  await until(() => f.runs[0]!.pausedTurn !== null && f.seen.text.length === 1, 'the turn to be running');
  assert.equal(await f.outbound.stop('task'), 'stopped');
  await until(() => f.runs[0]!.aborts === 1, 'the turn to stop');
  await turn;
  assert.equal(f.seen.turns, 0);
  assert.deepEqual([f.runs[0]!.sends.length, await f.recorded()], [1, { turns: 0, tokens: 0 }]);
});

test('removing a guest from another region stops the running task and refuses new ones', async t => {
  const f = await crossRegionPair(t);
  const { runId } = await f.start('task');
  await f.outbound.send('task', say('turn-1'), { runId });
  await until(() => f.seen.turns === 1, 'the first turn');
  await f.removeGuest();
  await until(() => f.runs[0]!.closed || f.runs[0]!.aborts > 0, 'the running task to stop');
  await assert.rejects(f.outbound.send('task', say('turn-2'), { runId }));
  await assert.rejects(f.start('another'));
  assert.deepEqual([f.runs.length, f.runs[0]!.sends.length], [1, 1]);
  assert.deepEqual(await f.recorded(), { turns: 1, tokens: 25 });
});

test('a guest from another region that loses its connection starts a new task after reconnecting, and cannot once its access is withdrawn', async t => {
  const f = await crossRegionPair(t);
  const first = await f.start('task');
  f.owner.relay.drop(GUEST_DEVICE);
  await until(() => f.guest.sockets === 2 && f.connected(), 'the guest to reconnect');
  await assert.rejects(f.outbound.send('task', say('late'), { runId: first.runId }));
  assert.equal(f.runs[0]!.sends.length, 0);
  await f.start('evict').catch(() => undefined);
  const again = await f.start('fresh');
  await f.outbound.send('fresh', say('turn-1'), { runId: again.runId });
  await until(() => f.seen.turns === 1, 'the turn after reconnecting');

  const before = f.runs.length;
  f.guest.shares = [];
  f.owner.relay.withdraw(GUEST_DEVICE, 4401);
  await until(() => !f.connected(), 'the withdrawn guest to go offline');
  await assert.rejects(f.outbound.send('fresh', say('turn-2'), { runId: again.runId }));
  await assert.rejects(f.start('after-withdrawal'));
  assert.equal(f.runs.length, before);
  assert.equal(f.connected(), false);
  assert.deepEqual(await f.recorded(), { turns: 1, tokens: 25 });
});
