import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { prepareRetirementCutover, type RetirementBarrier } from './retirement-coordinator.js';
import { openRebootWitness } from './reboot-witness.js';

test('reboot evidence survives coordinator loss and is consumed only with independent retirement checks', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-reboot-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let boot = 'first';
  let machine = 'this-device';
  let observed = false;
  let held = true;
  let feishu: 'unknown' | 'active' | 'closed' = 'active';
  let pids: number[] = [];
  let complete = true;
  let fences = 0;
  const barrier: RetirementBarrier = {
    assertCurrent() { assert.equal(held, true); },
    writers: async () => ({ complete, pids }),
    observedTreeExited: async () => observed,
    transports: async () => ({ telegram: 'unused', discord: 'closed', feishu }),
  };
  const attempt = async (duringFence?: () => void) => {
    const witness = openRebootWitness(root);
    try {
      const proof = await prepareRetirementCutover({
        target: root, witness, barrier, readBoot: async () => ({ boot, machine }),
      });
      const occupancy = await acquireHostAdmission(root, {
        verifyRetirement: async profile => { await proof.verifyRetirement(profile); },
        fenceDatabases: async () => { fences++; duringFence?.(); },
        sealRetirement: proof.sealRetirement,
      }, true);
      try {
        occupancy.admission!.assertCurrent();
        await assert.rejects(proof.verifyRetirement(root), { code: 'HANDOVER_UNVERIFIED' });
      } finally { occupancy.release(); }
    } finally { witness.close(); }
  };
  await assert.rejects(attempt(), { code: 'WRITER_RESTART_REQUIRED' });
  await assert.rejects(attempt(), { code: 'WRITER_RESTART_REQUIRED' });
  boot = 'second';
  machine = 'another-device';
  await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
  machine = 'this-device';
  await assert.rejects(attempt(), { code: 'WRITER_STILL_RUNNING' });
  feishu = 'unknown';
  await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
  feishu = 'closed';
  pids = [process.pid];
  await assert.rejects(attempt(), { code: 'WRITER_STILL_RUNNING' });
  pids = [];
  await assert.rejects(attempt(), { code: 'WRITER_RESTART_REQUIRED' });
  boot = 'third';
  complete = false;
  await assert.rejects(attempt(), { code: 'WRITER_RESTART_REQUIRED' });
  complete = true;
  boot = 'fourth';
  assert.equal(fences, 0);
  await assert.rejects(attempt(() => { feishu = 'active'; }), { code: 'WRITER_STILL_RUNNING' });
  feishu = 'closed';
  await attempt();
  assert.equal(fences, 2);
  await assert.rejects(attempt(), { code: 'WRITER_RESTART_REQUIRED' });
  observed = true;
  await attempt();
  held = false;
  await assert.rejects(attempt());
});

test('a database or instance registry change across boots prevents fallback publication', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-fingerprint-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = join(root, '.dev-instances');
  mkdirSync(registry);
  const witness = openRebootWitness(root);
  t.after(() => witness.close());
  let boot = 'first';
  const proof = () => prepareRetirementCutover({
    target: root, witness, readBoot: async () => ({ boot, machine: 'local' }),
    barrier: {
      assertCurrent() {}, observedTreeExited: async () => false,
      writers: async () => ({ complete: true, pids: [] }),
      transports: async () => ({ telegram: 'unused', discord: 'closed', feishu: 'closed' }),
    },
  });
  for (const name of ['cindy-account.db', 'cindy-account.db-wal', '.dev-instances/42.json']) {
    const pending = await proof();
    await assert.rejects(pending.verifyRetirement(root), { code: 'WRITER_RESTART_REQUIRED' });
    boot += '-next';
    writeFileSync(join(root, name), boot);
    const restarted = await proof();
    await assert.rejects(restarted.verifyRetirement(root), { code: 'WRITER_RESTART_REQUIRED' });
    await assert.rejects((await proof()).verifyRetirement(root), { code: 'WRITER_RESTART_REQUIRED' });
  }
  boot += '-clean';
  const clean = await proof();
  await clean.verifyRetirement(root);
  writeFileSync(join(registry, 'late.json'), 'late writer');
  await assert.rejects(clean.verifyRetirement(root), { code: 'WRITER_RESTART_REQUIRED' });
});
