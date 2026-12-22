import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHostTeammateRuntime } from './im-teammate-runtime.js';

function fixture() {
  let owner = 'fixture:1';
  let leased = true;
  const notifications: string[] = [];
  const unused = (): never => { throw new Error('unexpected side effect'); };
  const runtime = createHostTeammateRuntime({
    activeOwnerScopeKey: () => owner, isAppSessionBoundaryPending: () => false,
    captureWriter: () => () => { if (!leased) throw new Error('LEASE_RETIRED'); }, assertWritable: unused,
    credentials: { read: () => 'fixture', remove: unused }, readBotProfileStatus: unused, archiveLanes: unused,
    directDeliveryDirectory: unused, clearDirectDeliveries: unused, readWechatChannelSettings: unused, writeWechatBinding: unused,
    onConnectionsChanged: unused, onWechatSettingsChanged: unused, updateRoutingIdentity: unused,
    log: { info: unused, error: unused, warn: unused },
  }, { create: unused, settingsIdentity: unused, listKnownGroups: unused, removeWechatCompanionBinding: unused }, {
    postForm: unused, getJson: unused, feishuStatus: status => notifications.push(status.status),
    wecomStatus: (key, status) => notifications.push(key + ':' + status.status),
  });
  return { runtime, notifications, switchOwner() { owner = 'fixture:2'; }, revoke() { leased = false; } };
}

test('registration events and credential access use the original owner and writer', () => {
  const { runtime, notifications, switchOwner } = fixture();
  runtime.feishuStatus({ status: 'pending' });
  runtime.wecomStatus('other', { status: 'pending' });
  runtime.wecomStatus('fixture:1', { status: 'success' });
  assert.deepEqual(notifications, ['pending', 'fixture:1:success']);
  switchOwner();
  assert.throws(() => runtime.feishuStatus({ status: 'success' }), /IM_RETIRED/);
  const other = fixture();
  other.revoke();
  assert.throws(() => other.runtime.readSecret('fixture'), /LEASE_RETIRED/);
  assert.deepEqual(notifications, ['pending', 'fixture:1:success']);
});

test('two consumers share one queue and drain an admitted write before retiring', async t => {
  const root = await mkdtemp(join(tmpdir(), 'host-teammate-registry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { runtime } = fixture();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const binding = join(root, 'binding');
  const first = runtime.runChange(async check => {
    entered.resolve();
    await resume.promise;
    check();
    await writeFile(binding, 'first', { flag: 'wx' });
  });
  await entered.promise;
  const second = runtime.runChange(async () => { await writeFile(binding, 'second'); });
  const denied = assert.rejects(second, /IM_RETIRED/);
  let drained = false;
  const drain = runtime.beginBotImRetirement().then(() => { drained = true; });
  assert.throws(() => runtime.runChange(async () => assert.fail('retired queue accepted a write')), /IM_RETIRED/);
  assert.equal(drained, false);
  resume.resolve();
  await Promise.all([first, denied, drain]);
  assert.equal(await readFile(binding, 'utf8'), 'first');
  assert.equal(drained, true);
});
