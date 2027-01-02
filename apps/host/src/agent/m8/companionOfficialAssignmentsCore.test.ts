import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createSlackHookStore, type OfficialCompanionProvider } from '../../../../desktop/src/main/hook-control/store.js';
import type { SlackHookView } from '../../../../desktop/src/shared/hookControlIpc.js';
import { captureCompanionOfficialAssignments, type CompanionAssignmentSettings } from './companionOfficialAssignmentsCore.js';

const quiet = { info() {}, warn() {} };
const ACCOUNT = 'account-first-1', OTHER_ACCOUNT = 'account-second-2';
type Assignments = Partial<Record<OfficialCompanionProvider, string | null>>;

function officialFixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cindy-assignments-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'slack-hook.json');
  const state = { leaseLost: false, accountCurrent: true, failWrite: 0, writes: 0, broadcasts: [] as SlackHookView[], warnings: [] as string[] };
  const lease = { assertCurrent() { if (state.leaseLost) throw new Error('IM writer lease lost'); } };
  let admission: typeof lease | null = lease;
  const storeFor = (fingerprint: string, assertWritable?: () => void) => createSlackHookStore({ filePath: file, defaultUrl: () => '',
    getAccountFingerprint: () => fingerprint, log: quiet, ...(assertWritable ? { assertWritable } : {}) });
  const open = (fingerprint = ACCOUNT): CompanionAssignmentSettings => {
    const store = storeFor(fingerprint, () => {
      admission?.assertCurrent();
      if (state.failWrite && ++state.writes === state.failWrite) throw new Error('disk full');
    });
    return {
      store, manager: { snapshot: () => store.get() as unknown as SlackHookView },
      assertCurrent() { if (!state.accountCurrent) throw new Error('Account changed'); admission?.assertCurrent(); },
    };
  };
  let settings: CompanionAssignmentSettings | null = open();
  const source = {
    admission: () => admission,
    settings: () => settings,
    broadcast: (view: SlackHookView) => { state.broadcasts.push(view); },
  };
  const view = (fingerprint = ACCOUNT) => storeFor(fingerprint).get();
  const read = (fingerprint = ACCOUNT) => ({ ...view(fingerprint).companionBotIds });
  const assign = (values: Assignments, fingerprint = ACCOUNT) => {
    const store = storeFor(fingerprint);
    for (const [provider, botId] of Object.entries(values)) store.setCompanionBotId(provider as OfficialCompanionProvider, botId ?? null);
  };
  return {
    state, source, view, read, assign,
    reopen(fingerprint?: string) { settings = open(fingerprint); },
    dropSettings() { settings = null; },
    replaceLease() { admission = { assertCurrent() {} }; },
    dropLease() { admission = null; },
    capture: () => captureCompanionOfficialAssignments(source, { warn: message => { state.warnings.push(message); } }),
  };
}

const none = () => {};
const seeded: Assignments = { slack: 'gone', telegram: 'kept', feishu: 'gone', discord: 'kept', x: 'gone', wecom: null, dingtalk: 'gone', taptap: 'gone' };
const after: Assignments = { slack: null, telegram: 'kept', feishu: null, discord: 'kept', x: null, wecom: null, dingtalk: null, taptap: null };

test('deleting a companion clears only its own assignments on every official channel, X included, and undo puts them back', async t => {
  const f = officialFixture(t);
  f.assign(seeded);
  f.assign({ slack: 'gone', x: 'gone' }, OTHER_ACCOUNT);
  const generation = f.view().feishuCardGeneration ?? 0;
  const undo = await f.capture().detach('gone', none, none);
  assert.deepEqual(f.read(), after);
  assert.equal(f.view().xCompanionBotId, null);
  assert.ok((f.view().feishuCardGeneration ?? 0) > generation);
  assert.deepEqual(f.read(OTHER_ACCOUNT), { slack: 'gone', telegram: null, feishu: null, discord: null, x: 'gone', wecom: null, dingtalk: null, taptap: null });
  assert.equal(f.state.broadcasts.length, 1);
  await undo(none);
  assert.deepEqual(f.read(), seeded);
  assert.equal(f.state.broadcasts.length, 2);
  await undo(none);
  assert.deepEqual(f.read(), seeded);
});

test('a reassignment made by someone else is never cleared and never overwritten by the undo', async t => {
  const f = officialFixture(t);
  f.assign(seeded);
  const captured = f.capture();
  f.assign({ slack: 'newer' });
  const undo = await captured.detach('gone', none, none);
  assert.deepEqual(f.read(), { ...after, slack: 'newer' });
  f.assign({ x: 'chosen', feishu: 'chosen' });
  await undo(none);
  assert.deepEqual(f.read(), { ...seeded, slack: 'newer', x: 'chosen', feishu: 'chosen' });
});

for (const cut of ['no IM writer lease', 'settings not ready', 'no write admission']) {
  test('capture is refused when Host cannot prove it alone writes the official settings: ' + cut, t => {
    const f = officialFixture(t);
    f.assign(seeded);
    if (cut === 'no IM writer lease') f.dropLease();
    else if (cut === 'settings not ready') f.dropSettings();
    else delete (f.source.settings()!.store as { withWriteAdmission?: unknown }).withWriteAdmission;
    assert.throws(() => f.capture(), cut === 'no IM writer lease' ? /UNSUPPORTED_CAPABILITY/ : /PRECONDITION_FAILED/);
    assert.deepEqual(f.read(), seeded);
  });
}

for (const cut of ['account switch', 'same account reconnected', 'IM lease replaced', 'IM lease lost', 'companion replaced']) {
  test('after capture, ' + cut + ' means nothing is written to either account', async t => {
    const f = officialFixture(t);
    f.assign(seeded);
    f.assign({ x: 'gone' }, OTHER_ACCOUNT);
    const captured = f.capture();
    let check = none;
    if (cut === 'account switch') { f.state.accountCurrent = false; f.reopen(OTHER_ACCOUNT); }
    else if (cut === 'same account reconnected') f.reopen();
    else if (cut === 'IM lease replaced') f.replaceLease();
    else if (cut === 'IM lease lost') f.state.leaseLost = true;
    else check = () => { throw new Error('Companion changed'); };
    await assert.rejects(captured.detach('gone', check, check));
    assert.deepEqual(f.read(), seeded);
    assert.equal(f.read(OTHER_ACCOUNT).x, 'gone');
    assert.equal(f.state.broadcasts.length, 0);
  });
}

test('a failure part way through puts back what was already cleared before reporting it', async t => {
  const f = officialFixture(t);
  f.assign(seeded);
  f.state.failWrite = 3;
  await assert.rejects(f.capture().detach('gone', none, none), /disk full/);
  assert.deepEqual(f.read(), seeded);
  assert.deepEqual(f.state.warnings, []);
});

test('when the writer is gone part way through, the cleared channels stay cleared and the pending rollback is reported', async t => {
  const f = officialFixture(t);
  f.assign(seeded);
  let admits = 0;
  const check = () => { if (++admits > 4) throw new Error('hold'); };
  await assert.rejects(f.capture().detach('gone', check, () => { throw new Error('hold'); }), /hold/);
  assert.deepEqual(f.read(), { ...seeded, slack: null });
  assert.deepEqual(f.state.warnings, ['Companion assignment rollback pending']);
});

test('an undo after the IM writer lease is lost writes nothing and can finish once it is back', async t => {
  const f = officialFixture(t);
  f.assign(seeded);
  const undo = await f.capture().detach('gone', none, none);
  f.state.leaseLost = true;
  await assert.rejects(undo(none), /IM writer lease lost/);
  assert.deepEqual(f.read(), after);
  f.state.leaseLost = false;
  await undo(none);
  assert.deepEqual(f.read(), seeded);
});
