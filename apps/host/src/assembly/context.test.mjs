/*
 * Production entry: createHostAssemblyContext, the one context main.ts hands every family in
 * assembly/manifest.ts. main.ts builds it before an owner signs in and before late services exist,
 * so a port that reads main.ts state while being built would pin a startup value (owner null, the
 * first event hub) into every family. Coverage gap: no test built the context from sources that
 * refuse early reads. Minimal failure: `ownerId: sources.runtime.owner` or any eager read of a
 * source. Tier: runner, in-process.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createHostAssemblyContext } from './context.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

test('building the assembly context reads no source; each port forwards when called', () => {
  const reads = [];
  const runtime = { owner: null };
  const published = [];
  let writable = true;
  const sources = {
    profileDir: '/profile',
    get runtime() { reads.push('runtime'); return runtime; },
    get eventHub() { reads.push('eventHub'); return { publish: event => published.push(event) }; },
    get assertWritable() {
      reads.push('assertWritable');
      return () => { if (!writable) throw new Error('held'); };
    },
    get providerCustom() { reads.push('providerCustom'); return providerCustom; },
    get auxiliaryModels() { reads.push('auxiliaryModels'); return auxiliaryModels; },
    get claudeOAuth() { reads.push('claudeOAuth'); return claudeOAuth; },
    get profileHoldGeneration() { reads.push('profileHoldGeneration'); return () => holdGeneration; },
  };
  let holdGeneration = 4;
  const providerCustom = { getConfig: () => null };
  const auxiliaryModels = { readSettings() {} };
  const claudeOAuth = { isProfileHeld: () => false };
  const ctx = createHostAssemblyContext(sources);
  assert.deepEqual(reads, [], 'construction touched no source');
  assert.equal(ctx.profileDir, '/profile');

  assert.equal(ctx.ownerId(), null);
  runtime.owner = 'owner-b';
  assert.equal(ctx.ownerId(), 'owner-b', 'owner read at call time, not at construction');
  ctx.assertWritable();
  writable = false;
  assert.throws(() => ctx.assertWritable(), /held/, 'hold state read at call time');
  ctx.publish({ type: 'plugin_push', channel: 'c', payload: undefined });
  assert.deepEqual(published, [{ type: 'plugin_push', channel: 'c', payload: undefined }]);
  assert.equal(ctx.providerCustom, providerCustom, 'family ports read when a family binds');
  assert.equal(ctx.auxiliaryModels, auxiliaryModels, 'family ports read when a family binds');
  assert.equal(ctx.claudeOAuth, claudeOAuth);
  assert.equal(ctx.profileHoldGeneration(), 4);
  holdGeneration = 5;
  assert.equal(ctx.profileHoldGeneration(), 5, 'hold generation read at call time');
});

// The test context's defaults: a test that forgets to pass its profile or admission must fail
// whatever directories above the default profile are writable. Minimal failure: a default
// profile under a missing but creatable path, or an admission that lets every write through.
test('the test assembly context refuses writes through ports a test did not pass', () => {
  const ctx = testAssemblyContext();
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
