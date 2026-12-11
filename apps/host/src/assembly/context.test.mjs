import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { createHostAssemblyContext } from './context.ts';
import * as domains from './domains/index.ts';
import { HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

test('the manifest preserves every domain assembly in global family order', () => {
  const byFamily = new Map(Object.values(domains).flat().map(entry => [entry.family, entry]));
  assert.deepEqual(HOST_FAMILY_ASSEMBLY.map(entry => entry.family), [...byFamily.keys()].sort());
  for (const entry of HOST_FAMILY_ASSEMBLY) assert.equal(entry, byFamily.get(entry.family));
});

test('building the assembly context reads no source; each port forwards when called', () => {
  const reads = [];
  const runtime = { owner: null };
  const published = [];
  let writable = true;
  let ghostService = null;
  let sshRuntime = null;
  const sources = {
    profileDir: '/profile',
    get runtime() { reads.push('runtime'); return runtime; },
    get eventHub() { reads.push('eventHub'); return { publish: event => published.push(event) }; },
    get getGhostsIpcService() { reads.push('getGhostsIpcService'); return () => ghostService; },
    get remoteSsh() { reads.push('sshRuntime'); return { getSshRuntime: () => sshRuntime }; },
    get assertWritable() {
      reads.push('assertWritable');
      return () => { if (!writable) throw new Error('held'); };
    },
    get providerCustom() { reads.push('providerCustom'); return providerCustom; },
    get auxiliaryModels() { reads.push('auxiliaryModels'); return auxiliaryModels; },
    get claudeOAuth() { reads.push('claudeOAuth'); return claudeOAuth; },
    get worktreeWrites() { reads.push('worktreeWrites'); return worktreeWrites; },
  };
  const providerCustom = { getConfig: () => null };
  const auxiliaryModels = { readSettings() {} };
  const claudeOAuth = { isProfileHeld: () => false };
  const worktreeWrites = { getLifecycle() {} };
  const ctx = createHostAssemblyContext(sources);
  assert.deepEqual(reads, [], 'construction touched no source');
  assert.equal(ctx.profileDir, '/profile');

  assert.equal(ctx.getGhostsIpcService(), null);
  ghostService = {};
  assert.equal(ctx.getGhostsIpcService(), ghostService);
  assert.equal(ctx.ownerId(), null);
  runtime.owner = 'owner-b';
  assert.equal(ctx.ownerId(), 'owner-b', 'owner read at call time, not at construction');
  assert.equal(ctx.remoteSsh.getSshRuntime(), null);
  sshRuntime = { pool: {} };
  assert.equal(ctx.remoteSsh.getSshRuntime(), sshRuntime);
  ctx.assertWritable();
  writable = false;
  assert.throws(() => ctx.assertWritable(), /held/, 'hold state read at call time');
  ctx.publish({ type: 'plugin_push', channel: 'c', payload: undefined });
  assert.deepEqual(published, [{ type: 'plugin_push', channel: 'c', payload: undefined }]);
  assert.equal(ctx.providerCustom, providerCustom, 'family ports read when a family binds');
  assert.equal(ctx.auxiliaryModels, auxiliaryModels, 'family ports read when a family binds');
  assert.equal(ctx.claudeOAuth, claudeOAuth);
  assert.equal(ctx.worktreeWrites, worktreeWrites);
});

test('the test assembly context refuses writes through ports a test did not pass', () => {
  const ctx = testAssemblyContext();
  assert.throws(() => ctx.admission, { code: 'HANDOVER_UNVERIFIED' });
  assert.throws(() => fs.mkdirSync(ctx.profileDir, { recursive: true }), { code: 'ENOTDIR' });
  const profileFile = path.join(ctx.profileDir, 'x.json');
  assert.throws(() => fs.writeFileSync(profileFile, '{}'), {
    code: process.platform === 'win32' ? 'ENOENT' : 'ENOTDIR',
    path: profileFile,
    syscall: 'open',
  });
  assert.throws(() => ctx.assertWritable(), /pass the admission the route uses/);
  let held = false;
  const passed = testAssemblyContext({ profileDir: '/private-profile', assertWritable: () => { if (held) throw new Error('held'); } });
  assert.equal(passed.profileDir, '/private-profile');
  passed.assertWritable();
  held = true;
  assert.throws(() => passed.assertWritable(), /held/);
});

test('a valid lease for another directory grants no assembly write access', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'writer-admission-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = fs.mkdirSync(path.join(root, 'primary'), { recursive: true });
  const other = fs.mkdirSync(path.join(root, 'secondary'), { recursive: true });
  const ctx = testAssemblyContext({ profileDir, admission: { profile: fs.realpathSync(other), assertCurrent() {} },
    assertWritable() {}, localDbAdmission: { assertWritable() {} } });
  for (const access of [() => ctx.admission, ctx.assertWritable, ctx.localDbAdmission.assertWritable])
    assert.throws(access, { code: 'HANDOVER_UNVERIFIED' });
});
