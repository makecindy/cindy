/*
 * Production entry: createHostAssemblyContext, the one context main.ts hands every family in
 * assembly/manifest.ts. main.ts builds it before an owner signs in and before late services exist,
 * so a port that reads main.ts state while being built would pin a startup value (owner null, the
 * first event hub) into every family. Coverage gap: no test built the context from sources that
 * refuse early reads. Minimal failure: `ownerId: sources.runtime.owner` or any eager read of a
 * source. Tier: runner, in-process.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createHostAssemblyContext } from './context.ts';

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
  };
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
});
