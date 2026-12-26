import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { prepareRetirementCutover, type RetirementBarrier } from './retirement-coordinator.js';
import { acquireHostServiceLease } from '../runtime-lock.js';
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
  let covered = false;
  const barrier: RetirementBarrier = {
    assertCurrent() { assert.equal(held, true); },
    writers: async () => ({ complete, pids }),
    observedTreeExited: async () => observed,
    async assertRebootWindowCovered(profile, current) {
      assert.equal(profile, root);
      assert.deepEqual(current, { boot, machine });
      if (!covered) throw Error('missing process history');
    },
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
  await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
  covered = true;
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

test('business writes invalidate reboot evidence and a retired read-only registration leaves it intact', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-fingerprint-')));
  const registry = join(root, '.dev-instances');
  const witness = openRebootWitness(root);
  t.after(() => {
    witness.close();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(registry);
  let boot = 'first';
  const proof = () => prepareRetirementCutover({
    target: root, witness, readBoot: async () => ({ boot, machine: 'local' }),
    barrier: {
      assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
      writers: async () => ({ complete: true, pids: [] }),
      transports: async () => ({ telegram: 'unused', discord: 'closed', feishu: 'closed' }),
    },
  });
  for (const name of ['cindy-account.db', 'cindy-account.db-wal']) {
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
  const registration = join(registry, '42.json');
  writeFileSync(registration, 'read-only client');
  rmSync(registration);
  await clean.verifyRetirement(root);
  writeFileSync(join(root, 'settings.json'), 'new settings');
  await assert.rejects(clean.verifyRetirement(root), { code: 'WRITER_RESTART_REQUIRED' });
});

test('only the two legacy maintenance files leave the shared profile reboot witness valid', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-legacy-')));
  const versions = join(root, 'cindy-versions');
  mkdirSync(join(versions, 'launches'), { recursive: true });
  mkdirSync(join(root, 'owners', 'local-v1'), { recursive: true });
  const sidebar = join(root, 'right-sidebar-window-settings.json');
  const pending = join(versions, 'pending.json');
  writeFileSync(sidebar, '{}');
  const markerTemp = join(root, '.writer-admission.adopted.json.4242-0123456789abcdef.tmp');
  writeFileSync(markerTemp, '{}');
  const witness = openRebootWitness(root);
  t.after(() => {
    witness.close();
    rmSync(root, { recursive: true, force: true });
  });
  let cycle = 0;
  const verify = async () => {
    const cutover = await prepareRetirementCutover({
      target: root, witness, readBoot: async () => ({ machine: 'same-device', boot: String(cycle) }),
      barrier: {
        assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
        writers: async () => ({ complete: true, pids: [] }),
        transports: async () => ({ telegram: 'unused', discord: 'unused', feishu: 'unused' }),
      },
    });
    await cutover.verifyRetirement(root);
  };
  await assert.rejects(verify(), { code: 'WRITER_RESTART_REQUIRED' });
  cycle++;
  rmSync(sidebar);
  rmSync(markerTemp);
  writeFileSync(pending, '{"pid":42}');
  await verify();
  for (const file of [
    join(versions, 'original.json'), join(versions, 'launches', 'fixture.json'),
    join(root, 'owners', 'local-v1', 'pending.json'),
    join(root, 'owners', 'local-v1', 'right-sidebar-window-settings.json'),
    join(root, 'owners', 'local-v1', 'vault.enc'),
  ]) {
    writeFileSync(file, 'changed');
    await assert.rejects(verify(), { code: 'WRITER_RESTART_REQUIRED' }, file);
    cycle++;
    await verify();
  }
});

test('device access fence lock artifacts leave the shared profile reboot witness valid', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-device-access-')));
  writeFileSync(join(root, 'device-control-access-epoch'), 'epoch-1');
  const witness = openRebootWitness(root);
  t.after(() => {
    witness.close();
    rmSync(root, { recursive: true, force: true });
  });
  let cycle = 0;
  const verify = async () => {
    const cutover = await prepareRetirementCutover({
      target: root, witness, readBoot: async () => ({ machine: 'same-device', boot: String(cycle) }),
      barrier: {
        assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
        writers: async () => ({ complete: true, pids: [] }),
        transports: async () => ({ telegram: 'unused', discord: 'unused', feishu: 'unused' }),
      },
    });
    await cutover.verifyRetirement(root);
  };
  await assert.rejects(verify(), { code: 'WRITER_RESTART_REQUIRED' });
  cycle++;
  writeFileSync(join(root, 'device-control-access-epoch.lock'), 'lock');
  writeFileSync(join(root, 'device-control-access-epoch.lock.release-1-abc'), 'released');
  mkdirSync(join(root, 'device-control-access-epoch.lock.reclaim.d'), { recursive: true });
  writeFileSync(join(root, 'device-control-access-epoch.lock.reclaim.d', 'gate-1-abc.json'), '{}');
  await verify();
  writeFileSync(join(root, 'device-control-access-epoch'), 'epoch-2');
  await assert.rejects(verify(), { code: 'WRITER_RESTART_REQUIRED' });
});

test('reacquiring the real Host service lease across boots preserves the shared profile witness', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-service-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  async function verify(boot: string) {
    const lease = acquireHostServiceLease(root);
    assert.ok(lease.held);
    try {
      assert.ok(statSync(lease.lockPath + '-journal').size > 0);
      const witness = openRebootWitness(root);
      try {
        const cutover = await prepareRetirementCutover({
          target: root, witness, readBoot: async () => ({ machine: 'same-device', boot }),
          barrier: {
            assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
            writers: async () => ({ complete: true, pids: [] }),
            transports: async () => ({ telegram: 'unused', discord: 'unused', feishu: 'unused' }),
          },
        });
        await cutover.verifyRetirement(root);
      } finally { witness.close(); }
    } finally { lease.release(); }
  }
  await assert.rejects(verify('first'), { code: 'WRITER_RESTART_REQUIRED' });
  await verify('second');
  writeFileSync(join(root, 'cindy-host-runtime-other.lock.db'), 'unowned');
  await assert.rejects(verify('second'), { code: 'WRITER_RESTART_REQUIRED' });
  await verify('third');
  writeFileSync(join(root, 'cindy-host-runtime-other.lock.db-journal'), 'unowned sidecar');
  await assert.rejects(verify('third'), { code: 'WRITER_RESTART_REQUIRED' });
});
