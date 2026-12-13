import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { admitHostProfile } from './handover-admission.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import {
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_FEISHU, HOOK_FEATURE_PROVIDER_PREFS,
  makeProviderBindSelection, makeProviderBindState,
} from '@cindy/slack-hook-protocol';
import { createHookControlManager } from '../../../desktop/src/main/hook-control/manager.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { createSlackHookStore } from '../../../desktop/src/main/hook-control/store.ts';
import { createImTeammateStage5 } from '../assembly/im-teammate-stage5.ts';

test('Host delivers the confirmed Feishu selection across a hold only to the original owner, manager and lease', async t => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'host-im-selection-'));
  const profileDir = path.join(appData, 'CindyHost', resolveHostRegion());
  const importSource = path.join(appData, 'legacy-source');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(importSource);
  const root = fs.realpathSync(profileDir);
  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = appData;
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'fixture-A');
  let occupancy, manager;
  t.after(() => {
    manager?.dispose();
    occupancy?.release();
    if (process.platform === 'linux') {
      if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
    }
    fs.rmSync(appData, { recursive: true, force: true });
  });
  let held = false;
  occupancy = await admitHostProfile(root, hostRuntimeLayout().drizzleDir, {
    target: root, ...(process.platform === 'linux' ? { importSource } : {}), assertCurrent() {},
    verifyRetirement: async dir => ({ profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', feishu: 'unused', discord: 'unused' }),
  }, () => held);
  let ownerId = 'A:1', holdGeneration = 1, transport;
  const frames = [];
  const log = { info() {}, warn() {} };
  const store = createSlackHookStore({ filePath: path.join(root, 'hook.json'), getAccountFingerprint: () => 'fixture-A', defaultUrl: () => '', log });
  store.setProviderEnabled('feishu', true);
  manager = createHookControlManager({
    store, createTransport(options) {
      transport = options;
      return { send(frame) { frames.push(frame); return true; }, dispose() {} };
    },
    getTelegramUrl: () => '', getFeishuUrl: () => 'wss://fixture.invalid', getDiscordUrl: () => '', getXUrl: () => '',
    getAuthToken: async () => '', refreshAuthToken: async () => false,
    deviceInfo: () => ({ deviceId: 'fixture', deviceName: 'fixture' }), agents: [], notifyStatus() {}, log,
  });
  manager.sync();
  transport.onWelcome({ serverName: 'fixture', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_FEISHU] });
  transport.onStatus('connected', null);
  const bindingId = 'fixture-binding';
  transport.onMessage(makeProviderBindState({
    provider: 'feishu', state: 'confirmed', attemptId: null, bindingId, principalId: 'ou_fixture', principalName: 'fixture',
    scopeId: 'cli_a000000000000001', scopeName: 'fixture', replyTo: null, connectUrl: null, bindCode: null, expiresAt: null,
    reason: null, remediationUrl: null, actions: ['revoke', 'select_device'],
  }), () => true);
  let activeManager = manager;
  let lease = occupancy.admission;
  const { bindings } = createImTeammateStage5({
    admission: () => lease, holder: () => ({ ownerId, holdGeneration }),
    official: () => ({ manager: () => activeManager, userScreenOpener: false }),
  });
  for (const change of ['none', 'hold', 'legacy-hold', 'negative-ack', 'owner', 'roundtrip', 'manager', 'lease']) {
    const selections = () => frames.filter(frame => frame.type === 'provider.bind.select');
    const before = selections().length;
    lease = change === 'legacy-hold' ? { assertCurrent: occupancy.admission.assertCurrent } : occupancy.admission;
    held = true;
    await assert.rejects(bindings['maker:hook-control:provider-bind-select']([{ provider: 'feishu', bindingId }]));
    assert.equal(selections().length, before);
    held = false;
    const result = bindings['maker:hook-control:provider-bind-select']([{ provider: 'feishu', bindingId }]);
    assert.equal(selections().length, before + 1);
    const request = selections().at(-1).payload;
    const ok = change !== 'negative-ack';
    transport.onMessage(makeProviderBindSelection({ ...request, ok, workingDevice: ok ? { deviceId: change, deviceName: change } : null }), () => true);
    if (ok) assert.equal(manager.snapshot().feishu.binding.workingDevice.deviceId, change);
    held = change === 'hold' || change === 'legacy-hold';
    if (held || !ok) holdGeneration++;
    if (change === 'owner') ownerId = 'B:2';
    if (change === 'roundtrip') {
      commitVolatileAppSession('cloud', 'fixture-B');
      commitVolatileAppSession('cloud', 'fixture-A');
    }
    if (change === 'manager') activeManager = null;
    if (change === 'lease') occupancy.release();
    if (change === 'none' || change === 'hold') assert.equal((await result).hook.feishu.binding.workingDevice.deviceId, change);
    else await assert.rejects(result);
    assert.equal(selections().length, before + 1);
    activeManager = manager;
    ownerId = 'A:3';
  }
});
