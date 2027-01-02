import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createSlackHookStore, type OfficialCompanionProvider } from '../../../desktop/src/main/hook-control/store.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { createHostOfficialTelegramConnection } from '../official-telegram-connection.js';
import { createOfficialConnectionProjection } from '../telegram-runtime.js';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { HOOK_CONTROL_EVENT } from '../../../desktop/src/shared/hookControlIpc.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { captureCompanionOfficialAssignments } from '../agent/m8/companionOfficialAssignmentsCore.js';
import { assembleHostCompanionImCleanup } from './companion-im-cleanup.js';

type Assignments = Partial<Record<OfficialCompanionProvider, string | null>>;

const none = () => {};
const seeded: Assignments = { slack: 'gone', telegram: 'kept', feishu: 'gone', discord: 'kept', x: 'gone', wecom: null, dingtalk: 'gone', taptap: 'gone' };
const cleared: Assignments = { slack: null, telegram: 'kept', feishu: null, discord: 'kept', x: null, wecom: null, dingtalk: null, taptap: null };

async function fixture(t: TestContext, shared = true) {
  const profile = await mkdtemp(path.join(await realpath(os.tmpdir()), 'host-official-assignments-'));
  const previous = process.env.CINDY_HOST_DATA_DIR;
  process.env.CINDY_HOST_DATA_DIR = profile;
  configureHostOwner({ userDataDir: profile, ownerId: 'first' });
  const root = ownerScopedUserDataPath();
  await mkdir(root, { recursive: true });
  const state = { owner: 'first', hold: 0, admitted: true, warnings: [] as string[], broadcasts: 0 };
  const lease = { profile, assertCurrent() { assert.ok(state.admitted, 'writer revoked'); } };
  const assertOwner = () => assert.equal(state.owner, 'first', 'owner changed');
  const runtime = createHostOfficialTelegramConnection({
    accountFingerprint: 'synthetic-owner', ownerRoot: root, ...(shared && { admission: lease }),
    isCurrent: () => state.owner === 'first', assertWritable: assertOwner,
    agents: [], deviceInfo: () => ({ deviceId: 'synthetic-device', deviceName: 'fixture' }),
    getAuthToken: async () => null, refreshAuthToken: async () => false, getTelegramUrl: () => '',
  });
  const bridge = createOfficialConnectionProjection(Object.assign(runtime, { async setProjectRemoved() {} }), profile, assertOwner, () => state.hold);
  t.after(async () => {
    bridge.stop();
    runtime.close();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    if (previous === undefined) delete process.env.CINDY_HOST_DATA_DIR; else process.env.CINDY_HOST_DATA_DIR = previous;
    await rm(profile, { recursive: true, force: true, maxRetries: 10 });
  });
  runtime.start();
  await runtime.preparation();
  bridge.start();
  const file = path.join(root, shared ? 'slack-hook.json' : 'official-hook-settings.json');
  const log = { info() {}, warn(message: string) { state.warnings.push(message); } };
  const settings = () => bridge.connection(lease)?.officialSettings() ?? null;
  const cleanup = assembleHostCompanionImCleanup({
    credentials: () => ({ isAvailable: () => true, encrypt: (value: string) => value, decrypt: (value: string) => value }) as never,
    officialSettingsFile: () => runtime.inboxScope()?.settingsFile, officialAdmission: () => lease, officialSettings: settings,
    liveTeammate: () => null, isCloudConfirmedDeleted: async () => false, log,
    publishPluginPush(channel) { assert.equal(channel, HOOK_CONTROL_EVENT.STATUS_CHANGED); state.broadcasts++; },
  });
  const read = (target = file) => ({ ...createSlackHookStore({ filePath: target, defaultUrl: () => '',
    getAccountFingerprint: () => 'synthetic-owner', log: { info() {}, warn() {} } }).get().companionBotIds });
  const assign = (values: Assignments) => {
    const { store } = runtime.officialSettings();
    for (const [provider, botId] of Object.entries(values)) store.setCompanionBotId(provider as OfficialCompanionProvider, botId ?? null);
  };
  assign(seeded);
  return {
    state, root, file, read, assign, bridge, lease,
    capture: () => captureCompanionOfficialAssignments({ admission: () => runtime.inboxScope() ? lease : null, settings, broadcast() { state.broadcasts++; } }, log),
    cleanup,
  };
}

test('the Host clears only the deleted companion through the real official writer and puts it back on undo', async t => {
  const f = await fixture(t);
  const undo = await f.capture().detach('gone', none, none);
  assert.deepEqual(f.read(), cleared);
  assert.equal(f.state.broadcasts, 1);
  await undo(none);
  assert.deepEqual(f.read(), seeded);
  assert.equal(f.state.broadcasts, 2);
  f.cleanup.assertCleanable('gone');
  await f.cleanup.cleanupForBot('gone', none);
  assert.deepEqual(f.read(), cleared);
  assert.equal(f.state.broadcasts, 3);
  assert.deepEqual(f.state.warnings, []);
});

test('a Host that only holds its preview settings refuses before writing either file', async t => {
  const f = await fixture(t, false);
  assert.ok(f.bridge.connection(f.lease)?.officialSettings().store.withWriteAdmission, 'the preview connection itself is writable');
  const before = fs.readFileSync(f.file);
  const desktop = path.join(f.root, 'slack-hook.json');
  assert.doesNotThrow(() => f.cleanup.assertCleanable('gone'), 'nothing is assigned in the settings this computer uses');
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(fs.existsSync(desktop), false);
  createSlackHookStore({ filePath: desktop, defaultUrl: () => '', getAccountFingerprint: () => dataOwnerStorageKey('first'), log: { info() {}, warn() {} } })
    .setCompanionBotId('slack', 'gone');
  const assigned = fs.readFileSync(desktop);
  assert.throws(() => f.cleanup.assertCleanable('gone'), /OFFICIAL_IM_CLEANUP_UNAVAILABLE/);
  await assert.rejects(f.cleanup.cleanupForBot('gone', none), /OFFICIAL_IM_CLEANUP_UNAVAILABLE/);
  assert.deepEqual(fs.readFileSync(desktop), assigned);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(f.state.broadcasts, 0);
});

test('a choice the user makes through the same writer is never cleared and never overwritten by the undo', async t => {
  const f = await fixture(t);
  const captured = f.capture();
  f.assign({ slack: 'newer' });
  const undo = await captured.detach('gone', none, none);
  assert.deepEqual(f.read(), { ...cleared, slack: 'newer' });
  f.assign({ x: 'chosen' });
  await undo(none);
  assert.deepEqual(f.read(), { ...seeded, slack: 'newer', x: 'chosen' });
});

test('losing the writer part way through stops all writes and reports the pending rollback', async t => {
  const f = await fixture(t);
  const check = () => { if (f.read().slack === null) f.state.admitted = false; };
  await assert.rejects(f.capture().detach('gone', check, none), /Official IM settings changed/);
  assert.deepEqual(f.read(), { ...seeded, slack: null });
  assert.deepEqual(f.state.warnings, ['Companion assignment rollback pending']);
  assert.equal(f.state.broadcasts, 0);
});

test('an undo after the writer is lost writes nothing', async t => {
  const f = await fixture(t);
  const undo = await f.capture().detach('gone', none, none);
  f.state.admitted = false;
  await assert.rejects(undo(none), /Official IM settings changed/);
  assert.deepEqual(f.read(), cleared);
});

for (const boundary of ['owner switch', 'Host generation change', 'connection restart', 'writer revoked'] as const) {
  test('after a ' + boundary + ' the captured cleanup writes nothing', async t => {
    const f = await fixture(t);
    const captured = f.capture();
    if (boundary === 'owner switch') f.state.owner = 'second';
    else if (boundary === 'Host generation change') f.state.hold++;
    else if (boundary === 'connection restart') { f.bridge.stop(); f.bridge.start(); }
    else f.state.admitted = false;
    await assert.rejects(captured.detach('gone', none, none));
    assert.deepEqual(f.read(), seeded);
    assert.equal(f.state.broadcasts, 0);
  });
}
