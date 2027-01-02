import '../../../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import {
  createHostGroupStorage,
  type HostGroupWriterPolicy,
} from '../../../assembly/provider-group-storage.js';
import {
  createProviderGroupBindingClear,
  isProvablyStaleLocalProviderGroupBinding,
} from './bindingClearCore.js';

function createBindingFixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'host-binding-clear-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'owner-binding-clear');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const localPath = ownerScopedUserDataPath('provider-group-bindings.json');
  const remotePath = ownerScopedUserDataPath('provider-group-remote-bindings.json');
  const readDisk = () => ({
    local: fs.existsSync(localPath) ? fs.readFileSync(localPath, 'utf8') : null,
    remote: fs.existsSync(remotePath) ? fs.readFileSync(remotePath, 'utf8') : null,
  });

  let held = false;
  let authorityLost = false;
  let policy: HostGroupWriterPolicy | null = {
    check() {
      if (held || authorityLost) throw new Error('[PRECONDITION_FAILED] writer policy revoked');
    },
    async withAvailabilityPolicyMutation(_providerId, task) {
      if (held || authorityLost) throw new Error('[PRECONDITION_FAILED] writer policy revoked');
      return task();
    },
  };

  const storage = createHostGroupStorage(() => policy);
  const clear = createProviderGroupBindingClear({
    readBinding: id => storage.bindings.readProviderGroupBinding(id),
    readRemoteBinding: id => storage.bindings.listRemoteProviderGroupBindings()[id] ?? null,
    writeBinding: (id, binding, now, assertWritable, expectedLocal) =>
      storage.bindings.writeProviderGroupBinding(id, binding, now, assertWritable, expectedLocal),
    writer: () => storage.writer(),
    withWriter: task => storage.withWriter(task),
    isProfileHeld: () => held,
    assertWritable: () => {
      if (held) throw new Error('[PRECONDITION_FAILED] profile held');
      if (authorityLost) throw new Error('[PRECONDITION_FAILED] write authority lost');
    },
  });

  const writeRemoteResidue = (id: string, providerId: string, groupDeviceId = 'peer-residue') => {
    const existing = fs.existsSync(remotePath) ? JSON.parse(fs.readFileSync(remotePath, 'utf8')) : { version: 1, sessions: {} };
    existing.sessions ??= {};
    existing.sessions[id] = { providerId, memberKey: `device:${groupDeviceId}:${providerId}`, groupDeviceId, at: Date.now() };
    fs.mkdirSync(path.dirname(remotePath), { recursive: true });
    fs.writeFileSync(remotePath, JSON.stringify(existing, null, 2));
  };

  return {
    storage,
    clear,
    readDisk,
    writeRemoteResidue,
    isHeld: () => held,
    setHeld(next: boolean) { held = next; },
    setAuthorityLost(next: boolean) { authorityLost = next; },
    setPolicy(next: HostGroupWriterPolicy | null) { policy = next; },
  };
}

test('unbound session and matching keepLocalBinding are no-ops with zero disk writes', async t => {
  const f = createBindingFixture(t);
  await f.storage.bindings.writeProviderGroupBinding('s-keep', { providerId: 'anthropic', memberKey: 'local' });
  const before = f.readDisk();

  f.setHeld(true);
  await f.clear('s-unbound');
  await f.clear('s-keep', { keepLocalBinding: { agentDeviceId: null, providerId: 'anthropic' } });
  assert.deepEqual(f.readDisk(), before);

  f.setHeld(false);
  await f.clear('s-keep', { keepLocalBinding: { agentDeviceId: null, providerId: 'openai' } });
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-keep'), null);
});

test('keepLocalBinding does not preserve non-local member or mismatched agentDeviceId', async t => {
  const f = createBindingFixture(t);
  await f.storage.bindings.writeProviderGroupBinding('s-dev', { providerId: 'anthropic', memberKey: 'device:d1' });
  await f.storage.bindings.writeProviderGroupBinding('s-local-dev-mismatch', { providerId: 'anthropic', memberKey: 'local' });

  await f.clear('s-dev', { keepLocalBinding: { agentDeviceId: null, providerId: 'anthropic' } });
  await f.clear('s-local-dev-mismatch', { keepLocalBinding: { agentDeviceId: 'd1', providerId: 'anthropic' } });

  assert.equal(f.storage.bindings.readProviderGroupBinding('s-dev'), null);
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-local-dev-mismatch'), null);
});

test('clears both local and remote bindings when write authority is active', async t => {
  const f = createBindingFixture(t);
  await f.storage.bindings.writeProviderGroupBinding('s-local', { providerId: 'anthropic', memberKey: 'local' });
  await f.storage.bindings.writeProviderGroupBinding('s-remote', {
    providerId: 'openai',
    memberKey: 'device:peer-1',
    groupDeviceId: 'peer-1',
  });
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-local')?.providerId, 'anthropic');
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-remote')?.groupDeviceId, 'peer-1');

  await f.clear('s-local');
  await f.clear('s-remote');

  assert.equal(f.storage.bindings.readProviderGroupBinding('s-local'), null);
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-remote'), null);
});

test('refuses with zero disk writes when writer policy is null, profile is held, or authority is lost', async t => {
  const f = createBindingFixture(t);
  await f.storage.bindings.writeProviderGroupBinding('s-guarded', { providerId: 'anthropic', memberKey: 'local' });
  const before = f.readDisk();

  f.setHeld(true);
  await assert.rejects(f.clear('s-guarded'), /PRECONDITION_FAILED/);
  assert.deepEqual(f.readDisk(), before);
  f.setHeld(false);

  f.setAuthorityLost(true);
  await assert.rejects(f.clear('s-guarded'), /PRECONDITION_FAILED/);
  assert.deepEqual(f.readDisk(), before);
  f.setAuthorityLost(false);

  f.setPolicy(null);
  await assert.rejects(f.clear('s-guarded'), /PRECONDITION_FAILED/);
  assert.deepEqual(f.readDisk(), before);
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-guarded')?.providerId, 'anthropic');
});

test('aborts mid-flight hold, owner switch, and concurrent disk mutation without corrupting binding file', async t => {
  const f = createBindingFixture(t);
  await f.storage.bindings.writeProviderGroupBinding('s-mid-hold', { providerId: 'anthropic', memberKey: 'local' });
  const holdBefore = f.readDisk();

  const holdClear = createProviderGroupBindingClear({
    readBinding: id => f.storage.bindings.readProviderGroupBinding(id),
    writeBinding: (id, binding, now, assertWritable, expectedLocal) =>
      f.storage.bindings.writeProviderGroupBinding(id, binding, now, () => {
        f.setHeld(true);
        assertWritable();
      }, expectedLocal),
    writer: () => f.storage.writer(),
    withWriter: task => f.storage.withWriter(task),
    isProfileHeld: () => f.isHeld(),
  });
  await assert.rejects(holdClear('s-mid-hold'), /PRECONDITION_FAILED/);
  assert.deepEqual(f.readDisk(), holdBefore);
  f.setHeld(false);

  await f.storage.bindings.writeProviderGroupBinding('s-mid-owner', { providerId: 'openai', memberKey: 'local' });
  const ownerBefore = f.readDisk();
  const replacementPolicy: HostGroupWriterPolicy = {
    check() {},
    withAvailabilityPolicyMutation: (_providerId, task) => task(),
  };
  const ownerClear = createProviderGroupBindingClear({
    readBinding: id => f.storage.bindings.readProviderGroupBinding(id),
    writeBinding: (id, binding, now, assertWritable, expectedLocal) =>
      f.storage.bindings.writeProviderGroupBinding(id, binding, now, () => {
        f.setPolicy(replacementPolicy);
        assertWritable();
      }, expectedLocal),
    writer: () => f.storage.writer(),
    withWriter: task => f.storage.withWriter(task),
    isProfileHeld: () => false,
  });
  await assert.rejects(ownerClear('s-mid-owner'), /PRECONDITION_FAILED/);
  assert.deepEqual(f.readDisk(), ownerBefore);
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-mid-owner')?.providerId, 'openai');

  await f.storage.bindings.writeProviderGroupBinding('s-conflict', { providerId: 'anthropic', memberKey: 'local' });
  const stale = f.storage.bindings.readProviderGroupBinding('s-conflict');
  assert.ok(stale);
  await f.storage.bindings.writeProviderGroupBinding('s-conflict', { providerId: 'openai', memberKey: 'local' });
  const conflictBefore = f.readDisk();
  const conflictClear = createProviderGroupBindingClear({
    readBinding: () => stale,
    writeBinding: (id, binding, now, assertWritable, expectedLocal) =>
      f.storage.bindings.writeProviderGroupBinding(id, binding, now, assertWritable, expectedLocal),
    writer: () => f.storage.writer(),
    withWriter: task => f.storage.withWriter(task),
    isProfileHeld: () => false,
  });
  await assert.rejects(conflictClear('s-conflict'), { code: 'CONFLICT' });
  assert.deepEqual(f.readDisk(), conflictBefore);
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-conflict')?.providerId, 'openai');
});

test('dual-file local+remote residue clears both files while concurrent local mutation still conflicts', async t => {
  const f = createBindingFixture(t);
  await f.storage.bindings.writeProviderGroupBinding('s-dual', { providerId: 'anthropic', memberKey: 'local' });
  f.writeRemoteResidue('s-dual', 'anthropic');

  await f.clear('s-dual');
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-dual'), null);
  assert.equal(f.storage.bindings.listRemoteProviderGroupBindings()['s-dual'], undefined);

  await f.storage.bindings.writeProviderGroupBinding('s-dual-race', { providerId: 'anthropic', memberKey: 'local' });
  const stale = f.storage.bindings.readProviderGroupBinding('s-dual-race');
  assert.ok(stale);
  await f.storage.bindings.writeProviderGroupBinding('s-dual-race', { providerId: 'openai', memberKey: 'local' });
  f.writeRemoteResidue('s-dual-race', 'anthropic');
  const raceBefore = f.readDisk();
  let reads = 0;
  const raceClear = createProviderGroupBindingClear({
    readBinding: id => (++reads <= 2 ? stale : f.storage.bindings.readProviderGroupBinding(id)),
    readRemoteBinding: id => f.storage.bindings.listRemoteProviderGroupBindings()[id] ?? null,
    writeBinding: (id, binding, now, assertWritable, expectedLocal) =>
      f.storage.bindings.writeProviderGroupBinding(id, binding, now, assertWritable, expectedLocal),
    writer: () => f.storage.writer(),
    withWriter: task => f.storage.withWriter(task),
    isProfileHeld: () => false,
  });
  await assert.rejects(raceClear('s-dual-race'), { code: 'CONFLICT' });
  assert.deepEqual(f.readDisk(), raceBefore);
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-dual-race')?.providerId, 'openai');
});

test('expectedBinding CAS and stale predicate never clear active group members, keepLocalBinding matches, or rewritten bindings', async t => {
  const f = createBindingFixture(t);
  await f.storage.bindings.writeProviderGroupBinding('s-cas', { providerId: 'anthropic', memberKey: 'local' });
  const oldBinding = f.storage.bindings.readProviderGroupBinding('s-cas');
  assert.ok(oldBinding);
  await f.storage.bindings.writeProviderGroupBinding('s-cas', { providerId: 'openai', memberKey: 'local' });
  const before = f.readDisk();

  await f.clear('s-cas', { expectedBinding: oldBinding });
  assert.deepEqual(f.readDisk(), before);
  assert.equal(f.storage.bindings.readProviderGroupBinding('s-cas')?.providerId, 'openai');

  const groups: Record<string, { members: Array<{ key: string }>; localAccountIds?: string[] }> = {
    anthropic: { members: [{ key: 'local' }, { key: 'local:work-2' }] },
    rawLocalMulti: { members: [{ key: 'local' }], localAccountIds: ['work-3'] },
  };
  const readGroup = (id: string) => groups[id] ?? null;

  await f.storage.groups.writeProviderGroup('stored-multi', {
    strategy: 'order',
    autoSwitch: false,
    members: [{ key: 'local', kind: 'local', providerId: 'stored-multi', agentDeviceId: null, limit: 4, weight: 1, paused: false }],
    localAccountIds: ['work-4'],
  });
  const storedMulti = f.storage.groups.readProviderGroup('stored-multi');
  assert.ok(storedMulti);
  assert.deepEqual(storedMulti.localAccountIds, ['work-4']);
  assert.equal(
    isProvablyStaleLocalProviderGroupBinding(
      { providerId: 'stored-multi', memberKey: 'local' },
      { agentDeviceId: null, providerId: 'work-4' },
      f.storage.groups.readProviderGroup,
    ),
    false,
  );
  assert.equal(
    isProvablyStaleLocalProviderGroupBinding(
      { providerId: 'stored-multi', memberKey: 'local' },
      { agentDeviceId: null, providerId: 'openai' },
      f.storage.groups.readProviderGroup,
    ),
    true,
  );
  assert.equal(
    isProvablyStaleLocalProviderGroupBinding(
      { providerId: 'rawLocalMulti', memberKey: 'local' },
      { agentDeviceId: null, providerId: 'work-3' },
      readGroup,
    ),
    false,
  );

  assert.equal(
    isProvablyStaleLocalProviderGroupBinding(
      { providerId: 'anthropic', memberKey: 'local' },
      { agentDeviceId: null, providerId: 'anthropic' },
      readGroup,
    ),
    false,
  );
  assert.equal(
    isProvablyStaleLocalProviderGroupBinding(
      { providerId: 'anthropic', memberKey: 'local' },
      { agentDeviceId: null, providerId: 'work-2' },
      readGroup,
    ),
    false,
  );
  assert.equal(
    isProvablyStaleLocalProviderGroupBinding(
      { providerId: 'anthropic', memberKey: 'device:peer:anthropic', groupDeviceId: 'peer' },
      { agentDeviceId: null, providerId: 'openai' },
      readGroup,
    ),
    false,
  );
  assert.equal(
    isProvablyStaleLocalProviderGroupBinding(
      { providerId: 'anthropic', memberKey: 'local' },
      { agentDeviceId: 'peer', providerId: 'openai' },
      readGroup,
    ),
    false,
  );
  assert.equal(
    isProvablyStaleLocalProviderGroupBinding(
      { providerId: 'anthropic', memberKey: 'local' },
      { agentDeviceId: null, providerId: null },
      readGroup,
    ),
    false,
  );
  assert.equal(
    isProvablyStaleLocalProviderGroupBinding(
      { providerId: 'anthropic', memberKey: 'local' },
      { agentDeviceId: null, providerId: 'openai' },
      readGroup,
    ),
    true,
  );
});
