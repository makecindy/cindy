import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createSlackHookStore, type OfficialCompanionProvider } from '../../../desktop/src/main/hook-control/store.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostOfficialTelegramConnection } from '../official-telegram-connection.js';
import { createOfficialConnectionProjection } from '../telegram-runtime.js';
import { wireWave4BotRecords } from './wiring/wave4-bot-records.js';

type Assignments = Partial<Record<OfficialCompanionProvider, string | null>>;
type Telegram = Parameters<typeof wireWave4BotRecords>[0]['telegram'];

const none = () => {};
const seeded: Assignments = { slack: 'gone', telegram: 'kept', feishu: 'gone', discord: 'kept', x: 'gone', wecom: null, dingtalk: 'gone' };
const cleared: Assignments = { slack: null, telegram: 'kept', feishu: null, discord: 'kept', x: null, wecom: null, dingtalk: null };

async function fixture(t: TestContext, shared = true) {
  const profile = await mkdtemp(path.join(await realpath(os.tmpdir()), 'host-official-assignments-'));
  configureUserDataDir(profile);
  const state = { owner: 'first', hold: 0, admitted: true, warnings: [] as string[], broadcasts: 0 };
  const lease = { profile, assertCurrent() { assert.ok(state.admitted, 'writer revoked'); } };
  const assertOwner = () => assert.equal(state.owner, 'first', 'owner changed');
  const runtime = createHostOfficialTelegramConnection({
    accountFingerprint: 'synthetic-owner', ownerRoot: profile, ...(shared && { admission: lease }),
    isCurrent: () => state.owner === 'first', assertWritable: assertOwner,
    agents: [], deviceInfo: () => ({ deviceId: 'synthetic-device', deviceName: 'fixture' }),
    getAuthToken: async () => null, refreshAuthToken: async () => false, getTelegramUrl: () => '',
  });
  const bridge = createOfficialConnectionProjection(Object.assign(runtime, { async setProjectRemoved() {} }), profile, assertOwner, () => state.hold);
  t.after(async () => { bridge.stop(); runtime.close(); await rm(profile, { recursive: true, force: true }); });
  runtime.start();
  await runtime.preparation();
  bridge.start();
  const file = path.join(profile, shared ? 'slack-hook.json' : 'official-hook-settings.json');
  const hostLog = Object.assign(createLogger('official-assignments-test'), {
    warn(message: string) { state.warnings.push(message); },
  });
  const writer = wireWave4BotRecords({
    captureMaintenance: () => null, admission: null, agentGraph: null, inputQueue: {} as never, hostLog, captureWave4: () => null,
    captureOfficialIm: () => bridge.connection(lease),
    sessionControlAdmission: { profile, current: () => lease },
    telegram: { officialInboxScope: () => runtime.inboxScope() } as unknown as Telegram,
  }).botRecordsWriter;
  const read = (target = file) => ({ ...createSlackHookStore({ filePath: target, defaultUrl: () => '',
    getAccountFingerprint: () => 'synthetic-owner', log: { info() {}, warn() {} } }).get().companionBotIds });
  const assign = (values: Assignments) => {
    const { store } = runtime.officialSettings();
    for (const [provider, botId] of Object.entries(values)) store.setCompanionBotId(provider as OfficialCompanionProvider, botId ?? null);
  };
  assign(seeded);
  return {
    state, profile, file, read, assign, bridge, lease,
    capture: () => writer.lifecycle.captureAssignments(() => { state.broadcasts++; }),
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
  assert.deepEqual(f.state.warnings, []);
});

test('a Host that only holds its preview settings refuses before writing either file', async t => {
  const f = await fixture(t, false);
  assert.ok(f.bridge.connection(f.lease)?.officialSettings().store.withWriteAdmission, 'the preview connection itself is writable');
  const before = fs.readFileSync(f.file);
  assert.throws(() => f.capture(), /still managed by Desktop/);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(fs.existsSync(path.join(f.profile, 'slack-hook.json')), false);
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
