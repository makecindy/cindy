import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifyMainGeneration } from './s2-main-generation.mjs';
import { replayS2Reports } from './s2-live-verify.mjs';

const created = '2030-04-01T01:02:03.0000001Z';
test('the launch receipt selects the observed PID for each new generation', () => {
  for (const pid of [101, 9082]) {
    assert.equal(verifyMainGeneration({ pid, created }, queried => {
      assert.equal(queried, pid);
      return created;
    }), created);
  }
});
test('a reused PID fails even if the creation times differ by just one Windows tick', () => {
  assert.throws(() => verifyMainGeneration({ pid: 101, created },
    () => '2030-04-01T01:02:03.0000002Z'), /main-generation-changed/);
});
test('legacy receipts cannot authorize live collection', () => {
  assert.throws(() => verifyMainGeneration({ pid: 101 }, () => assert.fail('unexpected OS lookup')),
    /missing-launch-creation-identity/);
});
test('offline replay accepts archived rows without a live launch receipt or endpoint', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 's2-replay-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = 's2-live-legacy';
  const output = 's2-live-accept-offline.json';
  await mkdir(path.join(base, dir));
  const original = JSON.stringify({ rows: Array.from({ length: 9 }, () => ({ dispatch: 'not-started' })) });
  const index = path.join(base, dir, 'index.json');
  await writeFile(index, original);
  await replayS2Reports(base, output, [dir]);
  const result = JSON.parse(await readFile(path.join(base, output), 'utf8'));
  assert.deepEqual(result.rows, []);
  assert.match(result.files[dir + '/index.json'], /^[0-9a-f]{64}$/);
  await assert.rejects(replayS2Reports(base, output, [dir]), { code: 'EEXIST' });
  assert.equal(await readFile(index, 'utf8'), original);
});
