import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { beginAppSessionBoundary, commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { readOrgImStatus, readRegisteredOrgImLane, setOrgImLaneSource } from '../../../desktop/src/main/cindy-brain/orgImHostRequestCore.js';
import type { GhostOrgImProvider } from '../../../desktop/src/shared/ghost.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostOfficialTelegramConnection } from '../official-telegram-connection.js';
import { createOfficialConnectionProjection } from '../telegram-runtime.js';
import { wireImHookReads } from './wiring/im-hook-reads.js';

const notReady = { ok: false, errorCode: 'HOST_NOT_READY' };
const status = (provider: GhostOrgImProvider) => readOrgImStatus({ provider }, readRegisteredOrgImLane);

async function fixture(t: TestContext) {
  const profile = await mkdtemp(path.join(await realpath(os.tmpdir()), 'host-org-im-lanes-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'first' });
  const state = { owner: 'first', hold: 0, admitted: true, refusal: null as string | null, leased: true };
  const lease = { profile, assertCurrent() { assert.ok(state.admitted, 'writer revoked'); } };
  const assertOwner = () => assert.equal(state.owner, 'first', 'owner changed');
  const runtime = createHostOfficialTelegramConnection({
    accountFingerprint: 'synthetic-owner', ownerRoot: profile, admission: lease,
    isCurrent: () => state.owner === 'first', assertWritable: assertOwner,
    agents: [], deviceInfo: () => ({ deviceId: 'synthetic-device', deviceName: 'fixture' }),
    getAuthToken: async () => null, refreshAuthToken: async () => false, getTelegramUrl: () => '',
  });
  const bridge = createOfficialConnectionProjection(Object.assign(runtime, { async setProjectRemoved() {} }), profile, assertOwner, () => state.hold);
  t.after(async () => {
    setOrgImLaneSource('wecom', null);
    setOrgImLaneSource('dingtalk', null);
    bridge.stop();
    runtime.close();
    commitVolatileAppSession('signed-out', null, true);
    await rm(profile, { recursive: true, force: true });
  });
  runtime.start();
  await runtime.preparation();
  bridge.start();
  const { manager } = runtime.officialSettings();
  const view = manager.snapshot();
  t.mock.method(manager, 'snapshot', () => ({
    ...view,
    wecom: { ...view.wecom, enabled: true, url: 'wss://wecom.example/channel/', binding: {
      state: 'confirmed', bindingId: 'private-binding', principalId: 'private-person', scopeName: ' Ops Bot ' } },
    dingtalk: { ...view.dingtalk, enabled: false, url: 'wss://dingtalk.example/channel/', binding: {
      state: 'pending', bindingId: 'private-pending', scopeName: 'Not linked yet' } },
  }));
  wireImHookReads({ captureOfficialIm: () => bridge.connection(state.leased ? lease : null),
    hostWriteRefusal: () => state.refusal } as never);
  return { state, bridge, runtime };
}

const linked = { ok: true, provider: 'wecom', discoverUrl: 'https://wecom.example/channel/plugin/discover',
  enabled: true, linked: true, botName: 'Ops Bot' };

test('plugins read the organization IM lanes of the live official connection', async t => {
  await fixture(t);
  assert.deepEqual(status('wecom'), linked);
  assert.deepEqual(status('dingtalk'), { ok: true, provider: 'dingtalk',
    discoverUrl: 'https://dingtalk.example/channel/plugin/discover', enabled: false, linked: false, botName: null });
  assert.doesNotMatch(JSON.stringify([readRegisteredOrgImLane('wecom'), readRegisteredOrgImLane('dingtalk')]), /private-/);
});

test('organization IM status stays unavailable while Desktop manages the connection or the profile is on hold', async t => {
  const { state } = await fixture(t);
  state.leased = false;
  assert.deepEqual(status('wecom'), notReady);
  state.leased = true;
  state.refusal = 'fixture hold';
  assert.deepEqual(status('wecom'), notReady);
  state.refusal = null;
  state.hold++;
  assert.deepEqual(status('wecom'), linked);
});

test('organization IM status stays unavailable without a Cindy account or during an account switch', async t => {
  await fixture(t);
  const release = beginAppSessionBoundary();
  try { assert.deepEqual(status('wecom'), notReady); } finally { release(); }
  assert.deepEqual(status('wecom'), linked);
  commitVolatileAppSession('local', null, true);
  assert.deepEqual(status('wecom'), notReady);
});

for (const retire of ['owner', 'writer', 'projection', 'connection'] as const) {
  test(`organization IM status never outlives its ${retire}`, async t => {
    const { state, bridge, runtime } = await fixture(t);
    assert.deepEqual(status('wecom'), linked);
    if (retire === 'owner') state.owner = 'second';
    else if (retire === 'writer') state.admitted = false;
    else if (retire === 'projection') bridge.stop();
    else runtime.close();
    assert.deepEqual(status('wecom'), notReady);
    assert.deepEqual(status('dingtalk'), notReady);
  });
}
