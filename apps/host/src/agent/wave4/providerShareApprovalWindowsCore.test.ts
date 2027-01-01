import '../../boot-settings.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ProviderShareOwned } from '@cindy/device-link';
import {
  configureProviderShareApprovalWindows, readProviderShareApprovalWindows, updateProviderShareApprovalWindows,
  type ProviderShareApprovalWindows,
} from '../../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import { createHostShareWriter } from '../../assembly/provider-share-writer.ts';
import { createShareApprovalWindows, type ShareApprovalWindowsStore } from './providerShareApprovalWindowsCore.ts';
import { createShareEvents } from './providerShareEventsCore.ts';
import { createShareWriteAuthority, type ShareWriteLease } from './providerShareWriteAuthorityCore.ts';

const LINK_A = 'a'.repeat(64);
const LINK_B = 'b'.repeat(64);
const LINK_C = 'c'.repeat(64);
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };

function gate() {
  const opened = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  return { open: () => opened.resolve(), opened: opened.promise, enter: () => entered.resolve(), entered: entered.promise };
}

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
const code = (expected: string, message?: RegExp) => (error: { code?: string; message?: string }) =>
  error.code === expected && (!message || message.test(error.message ?? ''));

function harness(t: TestContext, wrap?: (store: ShareApprovalWindowsStore) => ShareApprovalWindowsStore) {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'share-approval-windows-')));
  const file = path.join(dir, 'owner-a', 'provider-share-approval-windows.json');
  mkdirSync(path.dirname(file), { recursive: true });
  const lease: ShareWriteLease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const state = { owner: 'owner-a', ownerGeneration: 1, hold: 0, held: false, scope: 'scope-1' as string | null };
  const authority = createShareWriteAuthority({
    lease: () => lease, leaseProfile: () => dir,
    ownerStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: state.ownerGeneration }),
    shareScope: () => state.scope, holdGeneration: () => state.hold, policyGeneration: () => 0,
    isAuthenticated: () => true, isBoundaryPending: () => false, isProfileHeld: () => state.held,
    deliveryScope: () => state.owner,
  });
  const admission = { profile: dir, assertCurrent() {} };
  const writer = createHostShareWriter({ authority, admission: () => admission, userDataDir: dir });
  const store: ShareApprovalWindowsStore = {
    configure: configureProviderShareApprovalWindows, read: readProviderShareApprovalWindows, update: updateProviderShareApprovalWindows,
  };
  const windows = createShareApprovalWindows({ writer, store: wrap ? wrap(store) : store, file: () => file, scopeKey: () => state.owner });
  t.after(() => {
    configureProviderShareApprovalWindows(null);
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, file, state, writer, windows,
    seed(value: ProviderShareApprovalWindows) { writeFileSync(file, JSON.stringify(value)); },
    saved: () => JSON.parse(readFileSync(file, 'utf8')) as ProviderShareApprovalWindows,
    hold() { state.held = true; state.scope = null; state.hold++; },
    releaseHold() { state.held = false; state.scope = `scope-after-hold-${state.hold}`; },
    switchOwner(owner: string) { state.owner = owner; state.ownerGeneration++; state.scope = `scope-${owner}`; },
  };
}

test('a local clear, an inbound link quiet and an outbound watch queue on one writer and all three survive', async t => {
  const h = harness(t);
  const until = Date.now() + 60_000;
  h.seed({ quietUntil: { anthropic: until, openai: until }, watches: [] });
  const original = readFileSync(h.file, 'utf8');
  const blocker = gate();
  const occupied = h.writer.transact(h.file, async tx => {
    blocker.enter();
    await blocker.opened;
    tx.committed(undefined);
  });
  await blocker.entered;
  const localView = h.writer.openView();
  const inboundView = h.writer.openView();
  const local = h.windows.clearQuiet('anthropic', () => undefined, localView);
  const inbound = h.windows.quietLink('openai', LINK_A, () => undefined, inboundView);
  const watched: string[] = [];
  const outbound = h.windows.watch({ hostDeviceId: 'host-b', providerId: 'openai', linkId: LINK_B, until },
    { beforeCommit: () => { watched.push('before'); }, delivery: () => { watched.push('delivery'); } });
  await settle();
  assert.equal(readFileSync(h.file, 'utf8'), original);
  assert.deepEqual(watched, []);
  blocker.open();
  await occupied;
  assert.equal((await local).reply(), true);
  assert.equal((await inbound).reply(), true);
  await outbound;
  assert.deepEqual(watched, ['before', 'before', 'delivery']);
  const saved = h.saved();
  assert.deepEqual(saved.quietUntil, { openai: until });
  assert.deepEqual(saved.quietLinks?.map(item => [item.providerId, item.linkId]), [['openai', LINK_A]]);
  assert.deepEqual(saved.watches, [{ hostDeviceId: 'host-b', providerId: 'openai', linkId: LINK_B, until }]);

  const request = (requestId: string, linkId?: string) => ({
    ...person, requestId, pairingCode: '1234', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-31T00:00:00.000Z',
    ...(linkId ? { linkId } : {}),
  });
  const owned: ProviderShareOwned[] = [
    { shareId: 'share-o', providerId: 'openai', providerLabel: 'OpenAI', hostDeviceId: 'host-a', createdAt: '2026-12-01T00:00:00.000Z',
      members: [], requests: [request('r-link-a', LINK_A), request('r-link-c', LINK_C), request('r-plain')] },
    { shareId: 'share-x', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'host-a', createdAt: '2026-12-01T00:00:00.000Z',
      members: [], requests: [request('r-anthropic')] },
  ];
  const events = createShareEvents({
    generation: () => 'generation-1', ownerStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
    owned: () => owned, received: () => null,
    onOwnedChanged: () => () => undefined, onReceivedChanged: () => () => undefined,
    windows: readProviderShareApprovalWindows, publish() {}, now: Date.now, epoch: 'epoch-1',
  });
  events.start();
  t.after(() => events.stop());
  assert.deepEqual(events.quietRequestIds().sort(), ['r-link-a', 'r-plain']);
});

test('a release of one view cancels only that view’s queued write', async t => {
  const h = harness(t);
  const blocker = gate();
  const occupied = h.writer.transact(h.file, async tx => {
    blocker.enter();
    await blocker.opened;
    tx.committed(undefined);
  });
  await blocker.entered;
  const localView = h.writer.openView();
  const inboundView = h.writer.openView();
  const local = h.windows.clearQuiet('anthropic', () => undefined, localView);
  const inbound = h.windows.quietLink('openai', LINK_A, () => undefined, inboundView);
  await settle();
  localView.release();
  blocker.open();
  await occupied;
  await assert.rejects(local, code('PRECONDITION_FAILED', /scope changed/));
  assert.equal((await inbound).reply(), true);
  assert.deepEqual(h.saved().quietLinks?.map(item => item.linkId), [LINK_A]);
});

test('a hold that lands after the save still returns a committed receipt, delivered during and after the hold but not after an account switch', async t => {
  let holdAfterSave = false;
  const h = harness(t, store => ({
    ...store,
    async update(change, check) {
      await store.update(change, check);
      if (holdAfterSave) h.hold();
    },
  }));
  holdAfterSave = true;
  let checks = 0;
  const receipt = await h.windows.quietLink('openai', LINK_A, () => { checks++; });
  assert.equal(h.state.held, true);
  assert.equal(checks, 2);
  assert.deepEqual(h.saved().quietLinks?.map(item => item.linkId), [LINK_A]);
  assert.equal(receipt.reply(), true);
  h.releaseHold();
  assert.equal(receipt.reply(), true);
  h.switchOwner('owner-b');
  assert.throws(() => receipt.reply(), code('PRECONDITION_FAILED', /scope changed/));
  assert.equal(checks, 2);
});

test('an outbound watch whose save lands before a hold still reports delivery', async t => {
  let holdAfterSave = false;
  const h = harness(t, store => ({
    ...store,
    async update(change, check) {
      await store.update(change, check);
      if (holdAfterSave) h.hold();
    },
  }));
  holdAfterSave = true;
  const delivered: string[] = [];
  const until = Date.now() + 60_000;
  await h.windows.watch({ hostDeviceId: 'host-b', providerId: 'openai', until },
    { beforeCommit() { delivered.push('before'); }, delivery() { delivered.push('delivery'); } });
  assert.deepEqual(delivered, ['before', 'before', 'delivery']);
  assert.deepEqual(h.saved().watches, [{ hostDeviceId: 'host-b', providerId: 'openai', until }]);
});

test('a hold before the save writes nothing and reports the hold', async t => {
  const h = harness(t);
  h.hold();
  await assert.rejects(h.windows.quietLink('openai', LINK_A, () => undefined), code('PRECONDITION_FAILED', /no longer available/));
  assert.equal(existsSync(h.file), false);
});

test('a caller check that fails inside the lock surfaces its own error instead of a save failure', async t => {
  const h = harness(t);
  const until = Date.now() + 60_000;
  h.seed({ quietUntil: { anthropic: until }, watches: [] });
  const original = readFileSync(h.file, 'utf8');
  let calls = 0;
  await assert.rejects(h.windows.clearQuiet('anthropic', () => {
    if (++calls === 2) throw Object.assign(new Error('Active account changed'), { code: 'OWNER_CHANGED' });
  }), code('OWNER_CHANGED'));
  assert.equal(readFileSync(h.file, 'utf8'), original);
});

test('a store that is no longer configured refuses instead of skipping the save', async t => {
  const h = harness(t);
  configureProviderShareApprovalWindows(null);
  await assert.rejects(h.windows.quietLink('openai', LINK_A, () => undefined),
    code('PRECONDITION_FAILED', /approval windows are unavailable/));
  assert.equal(existsSync(h.file), false);
});

test('an invalid link id is rejected before any save', async t => {
  const h = harness(t);
  await assert.rejects(async () => h.windows.quietLink('openai', 'A'.repeat(64), () => undefined), code('INVALID_PARAMS'));
  assert.equal(existsSync(h.file), false);
});

test('a repeated watch for the same host, provider and link replaces its window and keeps the others', async t => {
  const h = harness(t);
  const now = Date.now();
  const checks = { beforeCommit() {}, delivery() {} };
  await h.windows.watch({ hostDeviceId: 'host-b', providerId: 'openai', linkId: LINK_A, until: now + 10_000 }, checks);
  await h.windows.watch({ hostDeviceId: 'host-b', providerId: 'openai', linkId: LINK_B, until: now + 10_000 }, checks);
  await h.windows.watch({ hostDeviceId: 'host-b', providerId: 'openai', linkId: LINK_A, until: now + 20_000 }, checks);
  assert.deepEqual(h.saved().watches.map(watch => [watch.linkId, watch.until]), [[LINK_B, now + 10_000], [LINK_A, now + 20_000]]);
});
