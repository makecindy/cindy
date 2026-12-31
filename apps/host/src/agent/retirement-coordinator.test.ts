import assert from 'node:assert/strict';
import type { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os, { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { flushMainLogSync, initLogger } from '../../../desktop/src/main/logger.js';
import { CINDY_BUILT_IN_SKILL_NAMES } from '../../../desktop/src/shared/cindyBuiltInSkills.js';
import { configureAppDataDir, getAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { provisionDecoupledWorkspace } from '../../../desktop/src/main/workspace-migration/service.js';
import { relinkSharedCodexAuth } from '../../../desktop/src/main/maker-host/codex-auth-link.js';
import { reconcileGhostSkillLinks } from '../../../desktop/src/main/cindy-brain/skillSlot.js';
import { prepareBuiltInSkills } from '../../../desktop/src/main/maker-host/built-in-skills.js';
import { prepareCodexGlobalPluginsBridge } from '../../../desktop/src/main/maker-host/codex-global-plugins.js';
import { prepareCodexGlobalSkillsLinks } from '../../../desktop/src/main/maker-host/codex-global-skills.js';
import { isSafeManagedCodexTarget, readManagedCodexLinks } from './managedCodexLinksCore.js';
import { createRecoveryStore, grantPath, removedScopePath, stopRequestPath } from '../../../remote-daemon/src/credentials/recovery.js';
import { RemoteDaemonServer } from '../../../remote-daemon/src/edge/daemonServer.js';
import { RemoteDaemonEdgeManager } from '../../../remote-daemon/src/edge/edgeManager.js';
import { profileLinkKind, readProfileLink } from './profileLinksCore.js';
import { prepareRetirementCutover, scanSharedProfile, sharedProfileFingerprint, type RetirementBarrier } from './retirement-coordinator.js';
import { admitHostProfile } from './handover-admission.js';
import { createChromiumProxyHelper } from '../chromium-proxy.js';
import { acquireHostServiceLease } from '../runtime-lock.js';
import { openRebootWitness } from './reboot-witness.js';
import { bootNamed } from '../test-support/boot-identity.js';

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
      assert.deepEqual(current, { boot: bootNamed(boot), machine });
      if (!covered) throw Error('missing process history');
    },
    transports: async () => ({ telegram: 'unused', discord: 'closed', feishu }),
  };
  const attempt = async (duringFence?: () => void) => {
    const witness = openRebootWitness(root);
    try {
      const proof = await prepareRetirementCutover({
        target: root, witness, barrier, readBoot: async () => ({ boot: bootNamed(boot), machine }),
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
    target: root, witness, readBoot: async () => ({ boot: bootNamed(boot), machine: 'local' }),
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

for (const boot of ['first', 'darwin:first', 'darwin:00000000-0000-0000-0000-000000000000', bootNamed('first').toUpperCase()])
  test(`a restart record naming no real restart is refused as damaged: ${boot}`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-damaged-')));
    const witness = openRebootWitness(root);
    t.after(() => { witness.close(); rmSync(root, { recursive: true, force: true }); });
    const prepare = () => prepareRetirementCutover({
      target: root, witness, readBoot: async () => ({ boot: bootNamed('second'), machine: 'local' }),
      barrier: {
        assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
        writers: async () => ({ complete: true, pids: [] }),
        transports: async () => ({ telegram: 'unused', discord: 'closed', feishu: 'closed' }),
      },
    });
    await assert.rejects((await prepare()).verifyRetirement(root), { code: 'WRITER_RESTART_REQUIRED' });
    witness.remember({ ...witness.read()!, boot });
    await assert.rejects(prepare(), { code: 'HANDOVER_UNVERIFIED' });
  });

test('a start after takeover cannot finish before the profile was read a second time', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-second-read-')));
  const witness = openRebootWitness(root);
  t.after(() => { witness.close(); rmSync(root, { recursive: true, force: true }); });
  const proof = (boot: string) => prepareRetirementCutover({
    target: root, witness, readBoot: async () => ({ boot: bootNamed(boot), machine: 'local' }),
    barrier: {
      assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
      writers: async () => ({ complete: true, pids: [] }),
      transports: async () => ({ telegram: 'unused', discord: 'closed', feishu: 'closed' }),
    },
  });
  const noIndex = () => undefined;
  await assert.rejects((await proof('first')).verifyRetirement(root, noIndex, true), { code: 'WRITER_RESTART_REQUIRED' });
  const restarted = await proof('second');
  await restarted.verifyRetirement(root, noIndex, true);
  assert.throws(() => restarted.sealRetirement!(), { code: 'HANDOVER_UNVERIFIED' });
  await restarted.verifyRetirement(root, noIndex, true);
  restarted.sealRetirement!();
});

test('only the two legacy maintenance files leave the shared profile reboot witness valid', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-legacy-')));
  const versions = join(root, 'cindy-versions');
  mkdirSync(join(versions, 'launches'), { recursive: true });
  mkdirSync(join(root, 'owners', 'local-v1'), { recursive: true });
  const sidebar = join(root, 'right-sidebar-window-settings.json');
  const pending = join(versions, 'pending.json');
  writeFileSync(sidebar, '{}');
  const markerTemp = join(root, '.writer-admission.adopted.json.4242-' + randomBytes(8).toString('hex') + '.tmp');
  writeFileSync(markerTemp, '{}');
  const witness = openRebootWitness(root);
  t.after(() => {
    witness.close();
    rmSync(root, { recursive: true, force: true });
  });
  let cycle = 0;
  const verify = async () => {
    const cutover = await prepareRetirementCutover({
      target: root, witness, readBoot: async () => ({ machine: 'same-device', boot: bootNamed(String(cycle)) }),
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
          target: root, witness, readBoot: async () => ({ machine: 'same-device', boot: bootNamed(boot) }),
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

const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir';
const handoverUnverified = { code: 'HANDOVER_UNVERIFIED' };

function setupManagedDaemonDir(profile: string, name: 'remote-daemon' | 'remote-desktop-service', versions: string[]) {
  const dir = join(profile, name);
  const versionsDir = join(dir, 'versions');
  mkdirSync(versionsDir, { recursive: true });
  mkdirSync(join(dir, 'state'), { recursive: true });
  mkdirSync(join(dir, 'logs'), { recursive: true });
  for (const version of versions) {
    const versionDir = join(versionsDir, version);
    mkdirSync(versionDir, { recursive: true });
    writeFileSync(join(versionDir, 'daemon.mjs'), `// ${version}\n`);
  }
  const currentTarget = join(versionsDir, versions[0]);
  symlinkSync(currentTarget, join(dir, 'current'), directoryLinkType);
  if (versions[1]) {
    symlinkSync(join(versionsDir, versions[1]), join(dir, 'previous'), directoryLinkType);
  }
  return { dir, versionsDir };
}

test('managed remote-daemon and remote-desktop-service current/previous symlinks allow first handover including 0-byte ledger', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-remote-daemon-')));
  let witness: ReturnType<typeof openRebootWitness> | undefined;
  t.after(() => {
    witness?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const daemon = setupManagedDaemonDir(root, 'remote-daemon', ['0.1.200', '0.1.192']);
  setupManagedDaemonDir(root, 'remote-desktop-service', ['0.1.200', '0.1.192']);
  writeFileSync(join(root, WRITER_ADMISSION_LEDGER_FILE), '');

  const initial = await sharedProfileFingerprint(root);
  assert.equal(await sharedProfileFingerprint(root), initial);

  if (process.platform !== 'win32') {
    unlinkSync(join(daemon.dir, 'current'));
    symlinkSync('versions/0.1.200', join(daemon.dir, 'current'), directoryLinkType);
    const relative = await sharedProfileFingerprint(root);
    assert.notEqual(relative, initial);
  }

  unlinkSync(join(daemon.dir, 'current'));
  symlinkSync(join(daemon.versionsDir, '0.1.192'), join(daemon.dir, 'current'), directoryLinkType);
  const switched = await sharedProfileFingerprint(root);
  assert.notEqual(switched, initial);
  unlinkSync(join(daemon.dir, 'current'));
  symlinkSync(join(daemon.versionsDir, '0.1.200'), join(daemon.dir, 'current'), directoryLinkType);

  witness = openRebootWitness(root);
  const cutover = await prepareRetirementCutover({
    target: root, witness, readBoot: async () => ({ machine: 'same-device', boot: bootNamed('first') }),
    barrier: {
      assertCurrent() {}, observedTreeExited: async () => true, assertRebootWindowCovered() {},
      writers: async () => ({ complete: true, pids: [] }),
      transports: async () => ({ telegram: 'unused', discord: 'unused', feishu: 'unused' }),
    },
  });
  if (process.platform === 'linux') {
    const occupancy = await acquireHostAdmission(root, {
      verifyRetirement: async profile => { await cutover.verifyRetirement(profile); },
      fenceDatabases: async () => {},
      sealRetirement: cutover.sealRetirement,
    }, true);
    occupancy.release();
  } else {
    const occupancy = await admitHostProfile(root, join(root, 'migrations'), cutover);
    occupancy.release();
  }
  assert.ok(statSync(join(root, WRITER_ADMISSION_LEDGER_FILE)).size > 0);
});

async function writeLikeProxyHelper(profile: string, start: number): Promise<string> {
  let folder = '';
  const helper = createChromiumProxyHelper({
    profileDir: profile, assets: () => ({ binary: 'electron', script: 'worker.cjs' }), logger: { warn() {} },
    spawnImpl: ((_binary: string, _args: readonly string[], options: { env: NodeJS.ProcessEnv }) => {
      folder = options.env.CINDY_PROXY_WORKER_PROFILE!;
      mkdirSync(join(folder, 'blob_storage', randomUUID()), { recursive: true });
      writeFileSync(join(folder, 'LOG'), `start ${start}`);
      throw new Error('files written, no process needed');
    }) as unknown as typeof spawn,
  });
  await helper.warmUp().catch(() => {});
  await helper.close();
  return folder;
}

test('starting the proxy helper never changes the profile check, whether or not its folder exists', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-proxy-helper-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'settings.json'), '{}');
  const without = await sharedProfileFingerprint(root);
  for (const start of [1, 2, 3]) {
    const folder = await writeLikeProxyHelper(root, start);
    assert.equal(readdirSync(join(folder, 'blob_storage')).length, start);
    assert.equal(await sharedProfileFingerprint(root), without, `start ${start}`);
  }
  rmSync(join(root, 'proxy-helper'), { recursive: true });
  assert.equal(await sharedProfileFingerprint(root), without, 'folder removed');

  mkdirSync(join(root, 'owners', 'proxy-helper'), { recursive: true });
  const nested = await sharedProfileFingerprint(root);
  assert.notEqual(nested, without);
  writeFileSync(join(root, 'owners', 'proxy-helper', 'note.json'), '{}');
  assert.notEqual(await sharedProfileFingerprint(root), nested, 'only the folder at the top is skipped');
});

for (const [name, hostOwned] of [['proxy-helper', false], ['remote-desktop-service', true]] as const) {
  test(`a ${name} entry that is a link, a file or really elsewhere is still refused`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-program-folder-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const profile = join(root, 'profile');
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(profile);
    mkdirSync(elsewhere);
    const entry = join(profile, name);
    symlinkSync(elsewhere, entry, directoryLinkType);
    await assert.rejects(scanSharedProfile(profile, hostOwned), handoverUnverified, 'link to a folder');
    unlinkSync(entry);
    writeFileSync(entry, '');
    await assert.rejects(scanSharedProfile(profile, hostOwned), handoverUnverified, 'plain file');
    unlinkSync(entry);
    mkdirSync(entry);
    await scanSharedProfile(profile, hostOwned);
    const { realpath } = fsPromises;
    const moved = t.mock.method(fsPromises, 'realpath', async (path: string) => path === entry ? elsewhere : realpath(path));
    syncBuiltinESMExports();
    try {
      await assert.rejects(scanSharedProfile(profile, hostOwned), handoverUnverified, 'real path elsewhere');
    } finally {
      moved.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const name of ['remote-daemon', 'remote-desktop-service'] as const) {
  test(`${name} restarting at login preserves reboot evidence for first admission`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-login-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { dir } = setupManagedDaemonDir(root, name, ['0.1.200']);
    const state = join(dir, 'state');
    const ledger = join(root, WRITER_ADMISSION_LEDGER_FILE);
    writeFileSync(ledger, '');
    const token = join(state, 'daemon-api-token');
    async function start(boot: string) {
      writeFileSync(token + '.tmp', randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
      renameSync(token + '.tmp', token);
      for (const file of ['daemon-endpoint.json', 'upgrade-state.json']) {
        writeFileSync(join(state, file + '.tmp'), JSON.stringify({ boot }));
        renameSync(join(state, file + '.tmp'), join(state, file));
      }
      for (const log of ['remote-daemon.stdout.log', 'remote-daemon.stderr.log', 'startup.log']) {
        writeFileSync(join(dir, 'logs', log), boot, { flag: 'a' });
      }
      const witness = openRebootWitness(root);
      try {
        const cutover = await prepareRetirementCutover({
          target: root, witness, readBoot: async () => ({ machine: 'local', boot: bootNamed(boot) }),
          barrier: {
            assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
            writers: async () => ({ complete: true, pids: [] }),
            transports: async () => ({ telegram: 'unused', discord: 'unused', feishu: 'unused' }),
          },
        });
        const occupancy = await acquireHostAdmission(root, {
          verifyRetirement: async profile => { await cutover.verifyRetirement(profile); },
          fenceDatabases: async () => {},
          sealRetirement: cutover.sealRetirement,
        }, true);
        occupancy.release();
      } finally { witness.close(); }
    }
    await assert.rejects(start('first'), { code: 'WRITER_RESTART_REQUIRED' });
    assert.equal(statSync(ledger).size, 0);
    await start('second');
    assert.ok(statSync(ledger).size > 0);
  });
}

test('Windows startup log rotation preserves the fingerprint only in managed logs', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-rotation-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { dir } = setupManagedDaemonDir(root, 'remote-desktop-service', ['0.1.200']);
  const log = join(dir, 'logs', 'startup.log');
  writeFileSync(log, 'x'.repeat(64 * 1024));
  const before = await sharedProfileFingerprint(root);
  renameSync(log, log + '.1');
  writeFileSync(log, 'started');
  assert.equal(await sharedProfileFingerprint(root), before);
  writeFileSync(join(dir, 'state', 'startup.log'), 'other');
  assert.notEqual(await sharedProfileFingerprint(root), before);
});

test('a daemon token renewed at startup keeps the fingerprint only as a private regular file of the same size', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-token-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { dir } = setupManagedDaemonDir(root, 'remote-desktop-service', ['0.1.200']);
  const token = join(dir, 'state', 'daemon-api-token');
  const write = (value: string) => {
    writeFileSync(token + '.tmp', value, { mode: 0o600 });
    renameSync(token + '.tmp', token);
  };
  write('a'.repeat(64));
  const before = await sharedProfileFingerprint(root);
  write('b'.repeat(64));
  assert.equal(await sharedProfileFingerprint(root), before);
  write('b'.repeat(65));
  assert.notEqual(await sharedProfileFingerprint(root), before);
  write('b'.repeat(64));
  if (process.platform !== 'win32') {
    chmodSync(token, 0o644);
    assert.notEqual(await sharedProfileFingerprint(root), before);
  }
  unlinkSync(token);
  assert.notEqual(await sharedProfileFingerprint(root), before);
  const other = join(dir, 'state', 'settings.json');
  writeFileSync(other, 'b'.repeat(64));
  linkSync(other, token);
  await assert.rejects(sharedProfileFingerprint(root), handoverUnverified);
});

test('daemon runtime exceptions reject aliases and retain unrelated writes', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-alias-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { dir } = setupManagedDaemonDir(root, 'remote-daemon', ['0.1.200']);
  const before = await sharedProfileFingerprint(root);
  const other = join(dir, 'state', 'settings.json');
  writeFileSync(other, '{}');
  assert.notEqual(await sharedProfileFingerprint(root), before);
  for (const file of [join(dir, 'state', 'daemon-endpoint.json'), join(dir, 'logs', 'remote-daemon.stdout.log'),
    join(dir, 'logs', 'startup.log'), join(dir, 'logs', 'startup.log.1')]) {
    symlinkSync(dir, file, directoryLinkType);
    await assert.rejects(sharedProfileFingerprint(root), handoverUnverified);
    unlinkSync(file);
    linkSync(other, file);
    await assert.rejects(sharedProfileFingerprint(root), handoverUnverified);
    unlinkSync(file);
  }
});

test('other symlinks, escaping targets, and forged same-name entries around managed daemon dirs stay rejected', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-remote-daemon-reject-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const outside = join(base, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'daemon.mjs'), '// outside\n');
  const outsideFakeVersions = join(base, 'fake-remote-daemon', 'versions', '0.1.200');
  mkdirSync(outsideFakeVersions, { recursive: true });

  const cases: Array<[string, (profile: string) => void]> = [
    ['other symlink in remote-daemon root', (profile) => {
      const { versionsDir, dir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      symlinkSync(join(versionsDir, '0.1.200'), join(dir, 'other'), directoryLinkType);
    }],
    ['symlink inside remote-daemon/state', (profile) => {
      const { versionsDir, dir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      symlinkSync(join(versionsDir, '0.1.200'), join(dir, 'state', 'current'), directoryLinkType);
    }],
    ['symlink inside remote-daemon/logs', (profile) => {
      const { versionsDir, dir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      symlinkSync(join(versionsDir, '0.1.200'), join(dir, 'logs', 'current'), directoryLinkType);
    }],
    ['symlink inside remote-daemon/versions', (profile) => {
      const { versionsDir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      symlinkSync(outside, join(versionsDir, '0.1.201'), directoryLinkType);
    }],
    ['symlink inside remote-daemon/versions/<ver>', (profile) => {
      const { versionsDir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      symlinkSync(outside, join(versionsDir, '0.1.200', 'link'), directoryLinkType);
    }],
    ['current symlink at profile root', (profile) => {
      const { versionsDir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      symlinkSync(join(versionsDir, '0.1.200'), join(profile, 'current'), directoryLinkType);
    }],
    ['forged nested owners/remote-daemon/current', (profile) => {
      const nested = join(profile, 'owners', 'local-v1');
      mkdirSync(nested, { recursive: true });
      setupManagedDaemonDir(nested, 'remote-daemon', ['0.1.200']);
    }],
    ['current pointing outside profile', (profile) => {
      const { dir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      unlinkSync(join(dir, 'current'));
      symlinkSync(outside, join(dir, 'current'), directoryLinkType);
    }],
    ['current pointing to state dir inside managed dir', (profile) => {
      const { dir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      unlinkSync(join(dir, 'current'));
      symlinkSync(join(dir, 'state'), join(dir, 'current'), directoryLinkType);
    }],
    ['remote-daemon/current cross-pointing to remote-desktop-service/versions', (profile) => {
      const daemon = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      const desktop = setupManagedDaemonDir(profile, 'remote-desktop-service', ['0.1.200']);
      unlinkSync(join(daemon.dir, 'current'));
      symlinkSync(join(desktop.versionsDir, '0.1.200'), join(daemon.dir, 'current'), directoryLinkType);
    }],
    ['current pointing to forged outside same-name versions dir', (profile) => {
      const { dir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      unlinkSync(join(dir, 'current'));
      symlinkSync(outsideFakeVersions, join(dir, 'current'), directoryLinkType);
    }],
    ['current using relative dot-dot traversal', (profile) => {
      const { dir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      unlinkSync(join(dir, 'current'));
      symlinkSync('versions/../versions/0.1.200', join(dir, 'current'), directoryLinkType);
    }],
    ['previous pointing outside profile', (profile) => {
      const { dir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200', '0.1.192']);
      unlinkSync(join(dir, 'previous'));
      symlinkSync(outside, join(dir, 'previous'), directoryLinkType);
    }],
    ['remote-desktop-service/current pointing outside profile', (profile) => {
      const { dir } = setupManagedDaemonDir(profile, 'remote-desktop-service', ['0.1.200']);
      unlinkSync(join(dir, 'current'));
      symlinkSync(outside, join(dir, 'current'), directoryLinkType);
    }],
    ['current pointing through an outside alias to versions', (profile) => {
      const { dir, versionsDir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      const alias = join(base, `versions-alias-${Math.random().toString(16).slice(2)}`);
      symlinkSync(versionsDir, alias, directoryLinkType);
      unlinkSync(join(dir, 'current'));
      symlinkSync(join(alias, '0.1.200'), join(dir, 'current'), directoryLinkType);
    }],
    ['current pointing to version dir that is itself a symlink', (profile) => {
      const { dir, versionsDir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      rmSync(join(versionsDir, '0.1.200'), { recursive: true, force: true });
      symlinkSync(outside, join(versionsDir, '0.1.200'), directoryLinkType);
      assert.equal(statSync(join(dir, 'current')).isDirectory(), true);
    }],
    ['current pointing to nested subdirectory of version', (profile) => {
      const { dir, versionsDir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      const sub = join(versionsDir, '0.1.200', 'sub');
      mkdirSync(sub, { recursive: true });
      unlinkSync(join(dir, 'current'));
      symlinkSync(sub, join(dir, 'current'), directoryLinkType);
    }],
    ['current with unsafe version name', (profile) => {
      const { dir, versionsDir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      const hidden = join(versionsDir, '.hidden');
      mkdirSync(hidden, { recursive: true });
      unlinkSync(join(dir, 'current'));
      symlinkSync(hidden, join(dir, 'current'), directoryLinkType);
    }],
    ['broken previous symlink', (profile) => {
      const { dir, versionsDir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      symlinkSync(join(versionsDir, '0.1.199'), join(dir, 'previous'), directoryLinkType);
    }],
    ['current pointing to regular file', (profile) => {
      const { dir, versionsDir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      const fileVersion = join(versionsDir, '0.1.201');
      writeFileSync(fileVersion, 'not a dir');
      unlinkSync(join(dir, 'current'));
      symlinkSync(fileVersion, join(dir, 'current'), 'file');
    }],
    ['forged symlinked remote-daemon root directory', (profile) => {
      const real = join(base, 'real-daemon-root');
      mkdirSync(join(real, 'versions', '0.1.200'), { recursive: true });
      symlinkSync(join(real, 'versions', '0.1.200'), join(real, 'current'), directoryLinkType);
      symlinkSync(real, join(profile, 'remote-daemon'), directoryLinkType);
    }],
    ['forged symlinked remote-desktop-service/versions directory', (profile) => {
      const dir = join(profile, 'remote-desktop-service');
      mkdirSync(dir, { recursive: true });
      const fakeVersions = join(base, 'real-versions');
      mkdirSync(join(fakeVersions, '0.1.200'), { recursive: true });
      symlinkSync(fakeVersions, join(dir, 'versions'), directoryLinkType);
      symlinkSync(join(dir, 'versions', '0.1.200'), join(dir, 'current'), directoryLinkType);
    }],
    ['regular file named current inside remote-daemon', (profile) => {
      const { dir } = setupManagedDaemonDir(profile, 'remote-daemon', ['0.1.200']);
      unlinkSync(join(dir, 'current'));
      writeFileSync(join(dir, 'current'), 'forged');
    }],
  ];

  for (let i = 0; i < cases.length; i++) {
    const [label, setup] = cases[i];
    if (process.platform === 'win32' && label === 'current using relative dot-dot traversal') continue;
    const profile = join(base, `case-${i}`);
    mkdirSync(profile, { recursive: true });
    setup(profile);
    await assert.rejects(sharedProfileFingerprint(profile), handoverUnverified, label);
  }
});

function setupAuthorizedDesktopService(root: string, revokedCount = 0) {
  const { dir } = setupManagedDaemonDir(root, 'remote-desktop-service', ['0.1.200']);
  const grant = {
    id: randomUUID(),
    scope: 'a'.repeat(64),
    installDir: root,
    serviceName: 'cindy' as const,
  };
  const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: Array.from({ length: revokedCount }, () => randomUUID()) };
  writeFileSync(grantPath(dir), JSON.stringify(grant));
  writeFileSync(join(root, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }));
  writeFileSync(join(root, 'device-link-settings.json'), JSON.stringify(settings));
  return { dir, grant, settings, recoveryFile: join(dir, 'state', 'recovery-' + grant.id) };
}

for (const revokedCount of [0, 1700, 4096]) {
  test(`remote-desktop-service rewriting authorized recovery file on login preserves reboot evidence with ${revokedCount} revoked controllers`,
    t => verifyRecoveryAcrossBoots(t, revokedCount));
}

async function verifyRecoveryAcrossBoots(t: TestContext, revokedCount: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-recovery-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { dir, grant, settings, recoveryFile } = setupAuthorizedDesktopService(root, revokedCount);
  if (revokedCount === 4096) {
    writeFileSync(join(root, 'device-link-settings.json'), JSON.stringify({
      ...settings,
      controllerRevocationSeq: revokedCount,
      controllerRevocationVersions: Object.fromEntries(settings.revokedControllers.map((id, i) => [id, i + 1])),
    }, null, 2));
  }
  const key = randomBytes(32);
  const ledger = join(root, WRITER_ADMISSION_LEDGER_FILE);
  writeFileSync(ledger, '');
  const store = () => createRecoveryStore(dir, grant, async () => key);
  await store().write({
    mode: 'self-hosted-relay',
    deviceName: 'test-host',
    relayId: 'test-relay',
    baseUrl: 'http://127.0.0.1:1',
    wsUrl: 'ws://127.0.0.1:1/api/device-link/ws',
    deviceId: 'test-device',
    ownerPublicKey: '',
    credential: 'fixture-credential',
  });
  let lastIno = lstatSync(recoveryFile, { bigint: true }).ino;

  async function start(boot: string) {
    const server = new RemoteDaemonServer({
      rootDir: dir,
      version: '0.1.200',
      port: 0,
      initialSettings: settings,
      adapter: {
        platform: process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin',
        canControl: async () => false,
        listDisplays: async () => [],
      },
    });
    const edge = new RemoteDaemonEdgeManager({ daemon: server, credentialStore: store() });
    server.attachEdgeManager(edge);
    try {
      await server.start({ requireMedia: false });
      assert.equal(await edge.startFromEnvOrStore(), true);
    } finally {
      await server.close();
    }
    const nextIno = lstatSync(recoveryFile, { bigint: true }).ino;
    assert.notEqual(nextIno, lastIno);
    lastIno = nextIno;

    const witness = openRebootWitness(root);
    try {
      const cutover = await prepareRetirementCutover({
        target: root, witness, readBoot: async () => ({ machine: 'local', boot: bootNamed(boot) }),
        barrier: {
          assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
          writers: async () => ({ complete: true, pids: [] }),
          transports: async () => ({ telegram: 'unused', discord: 'unused', feishu: 'unused' }),
        },
      });
      const occupancy = await acquireHostAdmission(root, {
        verifyRetirement: async profile => { await cutover.verifyRetirement(profile); },
        fenceDatabases: async () => {},
        sealRetirement: cutover.sealRetirement,
      }, true);
      occupancy.release();
    } finally { witness.close(); }
  }

  await assert.rejects(start('first'), { code: 'WRITER_RESTART_REQUIRED' });
  assert.equal(statSync(ledger).size, 0);
  await start('second');
  assert.ok(statSync(ledger).size > 0);
}

test('recovery file stays fingerprinted outside valid authorization and rejects aliases or tampering', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-recovery-guard-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const rewriteSameSize = (file: string, content: string) => {
    writeFileSync(file + '.tmp', content, { mode: 0o600 });
    renameSync(file + '.tmp', file);
  };

  const trackedCases: Array<[string, (root: string) => string]> = [
    ['missing grant.json', root => {
      const { dir, recoveryFile } = setupAuthorizedDesktopService(root);
      unlinkSync(grantPath(dir));
      return recoveryFile;
    }],
    ['invalid grant id', root => {
      const { dir, grant, recoveryFile } = setupAuthorizedDesktopService(root);
      writeFileSync(grantPath(dir), JSON.stringify({ ...grant, id: 'not-a-uuid' }));
      return recoveryFile;
    }],
    ['hardlinked grant.json', root => {
      const { dir, recoveryFile } = setupAuthorizedDesktopService(root);
      linkSync(grantPath(dir), join(dir, 'state', 'grant-copy.json'));
      return recoveryFile;
    }],
    ['stop-requested present', root => {
      const { dir, grant, recoveryFile } = setupAuthorizedDesktopService(root);
      writeFileSync(stopRequestPath(dir), grant.id);
      return recoveryFile;
    }],
    ['removed scope present', root => {
      const { dir, grant, recoveryFile } = setupAuthorizedDesktopService(root);
      writeFileSync(removedScopePath(dir, grant.scope), grant.id);
      return recoveryFile;
    }],
    ['app-session signed out', root => {
      const { recoveryFile } = setupAuthorizedDesktopService(root);
      writeFileSync(join(root, 'app-session.json'), JSON.stringify({ activeMode: 'signed-out' }));
      return recoveryFile;
    }],
    ['remote desktop disabled', root => {
      const { settings, recoveryFile } = setupAuthorizedDesktopService(root);
      writeFileSync(join(root, 'device-link-settings.json'), JSON.stringify({ ...settings, remoteDesktopEnabled: false }));
      return recoveryFile;
    }],
    ['settings over 1 MiB', root => {
      const { settings, recoveryFile } = setupAuthorizedDesktopService(root);
      writeFileSync(join(root, 'device-link-settings.json'), JSON.stringify(settings).padEnd(1024 * 1024 + 1));
      return recoveryFile;
    }],
    ['revokedControllers invalid', root => {
      const { settings, recoveryFile } = setupAuthorizedDesktopService(root);
      writeFileSync(join(root, 'device-link-settings.json'), JSON.stringify({ ...settings, revokedControllers: [''] }));
      return recoveryFile;
    }],
    ['recovery file for a different grant id', root => {
      const { dir } = setupAuthorizedDesktopService(root);
      return join(dir, 'state', 'recovery-' + randomUUID());
    }],
    ['recovery file under remote-daemon instead of remote-desktop-service', root => {
      const { dir } = setupManagedDaemonDir(root, 'remote-daemon', ['0.1.200']);
      const grant = { id: randomUUID(), scope: 'b'.repeat(64), installDir: root, serviceName: 'cindy' };
      writeFileSync(grantPath(dir), JSON.stringify(grant));
      writeFileSync(join(root, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }));
      writeFileSync(join(root, 'device-link-settings.json'), JSON.stringify({
        remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [],
      }));
      return join(dir, 'state', 'recovery-' + grant.id);
    }],
  ];

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    for (const name of ['grant.json', 'app-session.json', 'device-link-settings.json']) {
      trackedCases.push([`unreadable ${name}`, root => {
        const { dir, recoveryFile } = setupAuthorizedDesktopService(root);
        chmodSync(name === 'grant.json' ? grantPath(dir) : join(root, name), 0);
        return recoveryFile;
      }]);
    }
  }

  for (let i = 0; i < trackedCases.length; i++) {
    const [label, setup] = trackedCases[i];
    const root = join(base, `tracked-${i}`);
    mkdirSync(root, { recursive: true });
    const file = setup(root);
    writeFileSync(file, 'old recovery note', { mode: 0o600 });
    const before = await sharedProfileFingerprint(root);
    rewriteSameSize(file, 'new recovery note');
    assert.notEqual(await sharedProfileFingerprint(root), before, label);
  }

  const sizeRoot = join(base, 'tamper-size');
  mkdirSync(sizeRoot, { recursive: true });
  const sizeCase = setupAuthorizedDesktopService(sizeRoot);
  writeFileSync(sizeCase.recoveryFile, 'old recovery note', { mode: 0o600 });
  const sizeBefore = await sharedProfileFingerprint(sizeRoot);
  rewriteSameSize(sizeCase.recoveryFile, 'old recovery note!');
  assert.notEqual(await sharedProfileFingerprint(sizeRoot), sizeBefore, 'size change');

  if (process.platform !== 'win32') {
    const modeRoot = join(base, 'tamper-mode');
    mkdirSync(modeRoot, { recursive: true });
    const modeCase = setupAuthorizedDesktopService(modeRoot);
    writeFileSync(modeCase.recoveryFile, 'old recovery note', { mode: 0o600 });
    const modeBefore = await sharedProfileFingerprint(modeRoot);
    chmodSync(modeCase.recoveryFile, 0o644);
    assert.notEqual(await sharedProfileFingerprint(modeRoot), modeBefore, 'mode change');
  }

  const aliasRoot = join(base, 'alias');
  mkdirSync(aliasRoot, { recursive: true });
  const aliasCase = setupAuthorizedDesktopService(aliasRoot);
  const decoy = join(aliasCase.dir, 'state', 'decoy');
  writeFileSync(decoy, 'decoy');
  linkSync(decoy, aliasCase.recoveryFile);
  await assert.rejects(sharedProfileFingerprint(aliasRoot), handoverUnverified, 'hardlinked recovery file');
  unlinkSync(aliasCase.recoveryFile);
  symlinkSync(decoy, aliasCase.recoveryFile, 'file');
  await assert.rejects(sharedProfileFingerprint(aliasRoot), handoverUnverified, 'symlinked recovery file');
  unlinkSync(aliasCase.recoveryFile);
  unlinkSync(grantPath(aliasCase.dir));
  symlinkSync(decoy, grantPath(aliasCase.dir), 'file');
  await assert.rejects(sharedProfileFingerprint(aliasRoot), handoverUnverified, 'symlinked grant.json');

  const changeAuthRoot = join(base, 'change-auth');
  mkdirSync(changeAuthRoot, { recursive: true });
  const changeAuth = setupAuthorizedDesktopService(changeAuthRoot);
  writeFileSync(changeAuth.recoveryFile, 'old recovery note', { mode: 0o600 });
  const authBefore = await sharedProfileFingerprint(changeAuthRoot);
  writeFileSync(join(changeAuthRoot, 'device-link-settings.json'), JSON.stringify({
    ...changeAuth.settings, revokedControllers: ['revoked-phone'],
  }));
  assert.notEqual(await sharedProfileFingerprint(changeAuthRoot), authBefore, 'settings change');
});

function withCodexLinkEnv(t: TestContext, home: string, appData: string, codexHomeEnv?: string) {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousCodexHome = process.env.CODEX_HOME;
  let previousAppData: string | undefined;
  try { previousAppData = getAppDataDir(); } catch {}
  process.env.HOME = home;
  if (process.platform === 'win32') process.env.USERPROFILE = home;
  if (codexHomeEnv === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = codexHomeEnv;
  configureAppDataDir(appData);
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (process.platform === 'win32') {
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
    }
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (previousAppData) configureAppDataDir(previousAppData);
  });
}

test('managed codex-home auth and skill symlinks pass handover fingerprinting without following external targets', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-codex-links-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const appData = join(base, 'app-data');
  const profile = join(appData, 'CindyGlobal');
  const codexHome = join(profile, 'codex-home');
  const skillsDir = join(codexHome, 'skills');
  const homeCodexDir = join(home, '.codex');
  const homeCodexAuth = join(homeCodexDir, 'auth.json');
  const homeCodexSkills = join(homeCodexDir, 'skills');
  const homeAgentsSkills = join(home, '.agents', 'skills');
  const sharedSkillDir = join(appData, 'Cindy', 'shared-system-skills', '.versions', 'v108-abc', 'learn');
  const pluginSkillDir = join(profile, 'owners', 'owner-a', 'ghost-install-state', 'skill-snapshots', 'rev', 'skills', 'demo');
  const siblingSkillDir = join(appData, 'CindyDev', 'owners', 'owner-a', 'ghost-install-state', 'agent-skills', 'helper');
  const customCodexDir = join(base, 'custom-codex');
  const customCodexAuth = join(customCodexDir, 'auth.json');
  const customCodexSkills = join(customCodexDir, 'skills');

  for (const dir of [skillsDir, homeCodexSkills, homeAgentsSkills, sharedSkillDir, pluginSkillDir, siblingSkillDir, customCodexSkills]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(homeCodexAuth, '{"tokens":{"access_token":"home-token"}}');
  writeFileSync(customCodexAuth, '{"tokens":{"access_token":"custom-token"}}');
  writeFileSync(join(sharedSkillDir, 'SKILL.md'), '# learn\n');
  writeFileSync(join(pluginSkillDir, 'SKILL.md'), '# demo\n');
  writeFileSync(join(siblingSkillDir, 'SKILL.md'), '# helper\n');

  symlinkSync(homeCodexAuth, join(codexHome, 'auth.json'), 'file');
  symlinkSync(homeCodexSkills, join(skillsDir, 'xdt-codex'), directoryLinkType);
  symlinkSync(homeAgentsSkills, join(skillsDir, 'xdt-agents'), directoryLinkType);
  symlinkSync(sharedSkillDir, join(skillsDir, 'cindy-cindy%3Alearn'), directoryLinkType);
  symlinkSync(pluginSkillDir, join(skillsDir, 'cindy-cindy-plugin-_root__demo%3Ademo'), directoryLinkType);
  symlinkSync(siblingSkillDir, join(skillsDir, 'cindy-cindy-plugin-_root__helper%3Ahelper'), directoryLinkType);

  withCodexLinkEnv(t, home, appData);

  const initial = await sharedProfileFingerprint(profile);
  assert.equal(await sharedProfileFingerprint(profile), initial);

  writeFileSync(homeCodexAuth, '{"tokens":{"access_token":"rotated-home-token"}}');
  writeFileSync(join(homeCodexSkills, 'extra.txt'), 'external change');
  assert.equal(await sharedProfileFingerprint(profile), initial);

  process.env.CODEX_HOME = customCodexDir;
  unlinkSync(join(codexHome, 'auth.json'));
  symlinkSync(customCodexAuth, join(codexHome, 'auth.json'), 'file');
  const withCustomAuth = await sharedProfileFingerprint(profile);
  assert.notEqual(withCustomAuth, initial);

  unlinkSync(join(skillsDir, 'xdt-codex'));
  symlinkSync(customCodexSkills, join(skillsDir, 'xdt-codex'), directoryLinkType);
  const withCustomSkills = await sharedProfileFingerprint(profile);
  assert.notEqual(withCustomSkills, withCustomAuth);

  unlinkSync(customCodexAuth);
  assert.equal(await sharedProfileFingerprint(profile), withCustomSkills);

  unlinkSync(join(codexHome, 'auth.json'));
  writeFileSync(join(codexHome, 'auth.json'), '{"tokens":{"access_token":"local-file"}}');
  assert.notEqual(await sharedProfileFingerprint(profile), withCustomSkills);
});

test('untrusted targets, dot-dot relative links, and symlinks outside codex-home stay rejected', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-codex-reject-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const appData = join(base, 'app-data');
  const outside = join(base, 'outside');
  const outsideFile = join(outside, 'secret.json');
  const homeCodexDir = join(home, '.codex');
  const homeCodexAuth = join(homeCodexDir, 'auth.json');
  const homeCodexOther = join(homeCodexDir, 'other.json');
  const homeCodexSkills = join(homeCodexDir, 'skills');
  const homeAgentsSkills = join(home, '.agents', 'skills');
  const sharedSkillsRoot = join(appData, 'Cindy', 'shared-system-skills');
  const sharedSkillDir = join(sharedSkillsRoot, '.versions', 'v108-abc', 'learn');
  const escapedSharedSkill = join(sharedSkillsRoot, 'escaped-skill');
  const nonCindySiblingSkill = join(appData, 'OtherApp', 'owners', 'owner-a', 'ghost-install-state', 'skill-snapshots', 'rev', 'skills', 'x');

  for (const dir of [outside, homeCodexSkills, homeAgentsSkills, sharedSkillDir, nonCindySiblingSkill]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(outsideFile, '{}');
  writeFileSync(homeCodexAuth, '{}');
  writeFileSync(homeCodexOther, '{}');
  symlinkSync(outside, escapedSharedSkill, directoryLinkType);

  withCodexLinkEnv(t, home, appData);

  const cases: Array<[string, (profile: string) => void]> = [
    ['codex-home/auth.json pointing outside', (profile) => {
      mkdirSync(join(profile, 'codex-home'), { recursive: true });
      symlinkSync(outsideFile, join(profile, 'codex-home', 'auth.json'), 'file');
    }],
    ['codex-home/auth.json pointing to other file in .codex', (profile) => {
      mkdirSync(join(profile, 'codex-home'), { recursive: true });
      symlinkSync(homeCodexOther, join(profile, 'codex-home', 'auth.json'), 'file');
    }],
    ['codex-home/auth.json with relative dot-dot target', (profile) => {
      const codexHome = join(profile, 'codex-home');
      mkdirSync(codexHome, { recursive: true });
      symlinkSync(relative(codexHome, homeCodexAuth), join(codexHome, 'auth.json'), 'file');
    }],
    ['codex-home/auth.json pointing to directory', (profile) => {
      const dirCodexHome = join(base, 'dir-auth-codex');
      mkdirSync(join(dirCodexHome, 'auth.json'), { recursive: true });
      process.env.CODEX_HOME = dirCodexHome;
      mkdirSync(join(profile, 'codex-home'), { recursive: true });
      symlinkSync(join(dirCodexHome, 'auth.json'), join(profile, 'codex-home', 'auth.json'), directoryLinkType);
    }],
    ['codex-home/auth.json self-link via CODEX_HOME', (profile) => {
      const codexHome = join(profile, 'codex-home');
      mkdirSync(codexHome, { recursive: true });
      process.env.CODEX_HOME = codexHome;
      symlinkSync(join(codexHome, 'auth.json'), join(codexHome, 'auth.json'), 'file');
    }],
    ['codex-home/skills/cindy-* pointing outside', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'skills'), { recursive: true });
      symlinkSync(outside, join(profile, 'codex-home', 'skills', 'cindy-cindy%3Aevil'), directoryLinkType);
    }],
    ['codex-home/skills/cindy-* with relative dot-dot target', (profile) => {
      const skillsDir = join(profile, 'codex-home', 'skills');
      mkdirSync(skillsDir, { recursive: true });
      symlinkSync(relative(skillsDir, sharedSkillDir), join(skillsDir, 'cindy-cindy%3Alearn'), 'dir');
    }],
    ['codex-home/skills/cindy-* pointing to forged dialogues layout', (profile) => {
      const forged = join(profile, 'dialogues', 'chat-1', 'ghost-install-state', 'skill-snapshots', 'rev');
      mkdirSync(forged, { recursive: true });
      mkdirSync(join(profile, 'codex-home', 'skills'), { recursive: true });
      symlinkSync(forged, join(profile, 'codex-home', 'skills', 'cindy-cindy%3Aforged'), directoryLinkType);
    }],
    ['codex-home/skills/cindy-* pointing to non-Cindy sibling app', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'skills'), { recursive: true });
      symlinkSync(nonCindySiblingSkill, join(profile, 'codex-home', 'skills', 'cindy-cindy%3Aother'), directoryLinkType);
    }],
    ['codex-home/skills/cindy-* escaping via symlink inside shared-system-skills', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'skills'), { recursive: true });
      symlinkSync(escapedSharedSkill, join(profile, 'codex-home', 'skills', 'cindy-cindy%3Aescape'), directoryLinkType);
    }],
    ['codex-home/skills/cindy-* pointing to regular file', (profile) => {
      const fileTarget = join(sharedSkillsRoot, 'not-a-dir');
      writeFileSync(fileTarget, 'file');
      mkdirSync(join(profile, 'codex-home', 'skills'), { recursive: true });
      symlinkSync(fileTarget, join(profile, 'codex-home', 'skills', 'cindy-cindy%3Afile'), 'file');
    }],
    ['codex-home/skills/xdt-codex pointing outside', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'skills'), { recursive: true });
      symlinkSync(outside, join(profile, 'codex-home', 'skills', 'xdt-codex'), directoryLinkType);
    }],
    ['codex-home/skills/xdt-codex pointing to ~/.agents/skills', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'skills'), { recursive: true });
      symlinkSync(homeAgentsSkills, join(profile, 'codex-home', 'skills', 'xdt-codex'), directoryLinkType);
    }],
    ['codex-home/skills/xdt-codex pointing to codex-home/skills cycle', (profile) => {
      const codexHome = join(profile, 'codex-home');
      const skillsDir = join(codexHome, 'skills');
      mkdirSync(skillsDir, { recursive: true });
      process.env.CODEX_HOME = codexHome;
      symlinkSync(skillsDir, join(skillsDir, 'xdt-codex'), directoryLinkType);
    }],
    ['codex-home/skills/xdt-agents pointing to ~/.codex/skills', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'skills'), { recursive: true });
      symlinkSync(homeCodexSkills, join(profile, 'codex-home', 'skills', 'xdt-agents'), directoryLinkType);
    }],
    ['unknown symlink name inside codex-home/skills', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'skills'), { recursive: true });
      symlinkSync(homeCodexSkills, join(profile, 'codex-home', 'skills', 'stray-link'), directoryLinkType);
    }],
    ['unknown symlink in codex-home root', (profile) => {
      mkdirSync(join(profile, 'codex-home'), { recursive: true });
      symlinkSync(homeCodexAuth, join(profile, 'codex-home', 'other.json'), 'file');
    }],
    ['symlink nested under codex-home/skills subdirectory', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'skills', 'nested'), { recursive: true });
      symlinkSync(sharedSkillDir, join(profile, 'codex-home', 'skills', 'nested', 'cindy-cindy%3Alearn'), directoryLinkType);
    }],
    ['auth.json symlink outside codex-home at profile root', (profile) => {
      symlinkSync(homeCodexAuth, join(profile, 'auth.json'), 'file');
    }],
    ['forged nested owners/owner-a/codex-home/auth.json', (profile) => {
      mkdirSync(join(profile, 'owners', 'owner-a', 'codex-home'), { recursive: true });
      symlinkSync(homeCodexAuth, join(profile, 'owners', 'owner-a', 'codex-home', 'auth.json'), 'file');
    }],
    ['codex-home itself as a symlink', (profile) => {
      symlinkSync(homeCodexDir, join(profile, 'codex-home'), directoryLinkType);
    }],
    ['codex-home/skills itself as a symlink', (profile) => {
      mkdirSync(join(profile, 'codex-home'), { recursive: true });
      symlinkSync(homeCodexSkills, join(profile, 'codex-home', 'skills'), directoryLinkType);
    }],
  ];

  for (let i = 0; i < cases.length; i++) {
    const [label, setup] = cases[i];
    delete process.env.CODEX_HOME;
    const profile = join(appData, `Cindy-reject-${i}`);
    mkdirSync(profile, { recursive: true });
    setup(profile);
    await assert.rejects(sharedProfileFingerprint(profile), handoverUnverified, label);
  }
});

test('links created by relinkSharedCodexAuth and prepareCodexGlobalSkillsLinks pass fingerprinting and reject mid-scan swaps', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-codex-e2e-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const appData = join(base, 'app-data');
  const profile = join(appData, 'Cindy');
  const codexHome = join(profile, 'codex-home');
  const homeCodexAuth = join(home, '.codex', 'auth.json');
  const homeCodexSkills = join(home, '.codex', 'skills');
  const homeAgentsSkills = join(home, '.agents', 'skills');
  const sharedSkillDir = join(appData, 'Cindy', 'shared-system-skills', '.versions', 'v108-abc', 'learn');
  const sharedSkillFile = join(sharedSkillDir, 'SKILL.md');

  for (const dir of [codexHome, homeCodexSkills, homeAgentsSkills, sharedSkillDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(homeCodexAuth, '{"tokens":{"access_token":"system-token"}}');
  writeFileSync(sharedSkillFile, '# learn\n');

  const authLink = join(codexHome, 'auth.json');
  const relinked = await relinkSharedCodexAuth(homeCodexAuth, authLink);
  assert.equal(relinked.kind, 'linked');

  await prepareCodexGlobalSkillsLinks(codexHome, {
    homeDir: home,
    appDataDir: appData,
    managedRoots: [profile, join(appData, 'Cindy', 'shared-system-skills')],
    managedSkills: [{ claudeCommandName: 'cindy:learn', path: sharedSkillFile }],
  });

  withCodexLinkEnv(t, home, appData);

  const fingerprint = await sharedProfileFingerprint(profile);
  assert.equal(await sharedProfileFingerprint(profile), fingerprint);

  const checker = await readManagedCodexLinks(profile, { appDataDir: appData, homeDir: home, env: {} });
  const staleStat = lstatSync(authLink, { bigint: true });
  assert.equal(await checker.verify(authLink, staleStat), homeCodexAuth);
  renameSync(authLink, join(base, 'parked-auth-link'));
  symlinkSync(homeCodexAuth, authLink, 'file');
  await assert.rejects(checker.verify(authLink, staleStat), handoverUnverified);
});

test('managed codex-accounts skill links and codex-global-plugins cache links pass handover fingerprinting', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-codex-accounts-plugins-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const appData = join(base, 'app-data');
  const profile = join(appData, 'Cindy');
  const ownerHash = 'a'.repeat(64);
  const providerId = 'openai_extra-1';
  const codexHome = join(profile, 'codex-home');
  const accountHome = join(profile, 'codex-accounts', ownerHash, providerId);
  const homeCodexSkills = join(home, '.codex', 'skills');
  const homeAgentsSkills = join(home, '.agents', 'skills');
  const directSourceMarket = join(home, '.codex', 'plugins', 'cache', 'community-market');
  const overlaySourceMarket = join(home, '.codex', 'plugins', 'cache', 'routed-market');
  const unchangedPlugin = join(overlaySourceMarket, 'unchanged-plugin');
  const overlaidPlugin = join(overlaySourceMarket, 'guarded-plugin');
  const overlaidSkillDir = join(overlaidPlugin, '1.0.0', 'skills', 'guarded-skill');
  const sharedSkillDir = join(appData, 'Cindy', 'shared-system-skills', '.versions', 'v108-abc', 'learn');
  const sharedSkillFile = join(sharedSkillDir, 'SKILL.md');
  const customCodexDir = join(base, 'custom-codex');
  const customDirectMarket = join(customCodexDir, 'plugins', 'cache', 'community-market');

  for (const dir of [
    codexHome,
    accountHome,
    homeCodexSkills,
    homeAgentsSkills,
    directSourceMarket,
    unchangedPlugin,
    overlaidSkillDir,
    sharedSkillDir,
    customDirectMarket,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(sharedSkillFile, '# learn\n');
  writeFileSync(join(directSourceMarket, 'marker.txt'), 'v1');
  writeFileSync(join(unchangedPlugin, 'README.md'), 'unchanged');
  writeFileSync(join(overlaidSkillDir, 'SKILL.md'), '---\nname: guarded-skill\ndescription: fixture\n---\nbody\n');
  writeFileSync(join(accountHome, 'auth.json'), '{"tokens":{"access_token":"acct-token"}}');

  const overlayRouting = {
    overrides: [
      {
        capabilityId: 'demo-capability',
        source: {
          kind: 'harness-plugin' as const,
          harness: 'codex' as const,
          surface: 'skill' as const,
          id: 'guarded-plugin:guarded-skill',
          artifactId: 'guarded-skill',
          containerId: 'guarded-plugin@routed-market',
        },
        invocation: 'explicit-only' as const,
        replacement: {
          kind: 'cindy-plugin' as const,
          id: 'demo-plugin',
        },
      },
    ],
  };

  for (const targetHome of [codexHome, accountHome]) {
    await prepareCodexGlobalSkillsLinks(targetHome, {
      homeDir: home,
      appDataDir: appData,
      managedRoots: [profile, join(appData, 'Cindy', 'shared-system-skills')],
      managedSkills: [{ claudeCommandName: 'cindy:learn', path: sharedSkillFile }],
    });
    const bridged = await prepareCodexGlobalPluginsBridge(targetHome, {
      homeDir: home,
      capabilityRouting: overlayRouting,
    });
    assert.deepEqual(bridged.routingFailures, []);
  }

  const directMarketLink = join(codexHome, 'plugins', 'cache', 'community-market');
  const overlayPluginLink = join(codexHome, 'plugins', 'cache', 'routed-market', 'unchanged-plugin');
  assert.equal(lstatSync(directMarketLink).isSymbolicLink(), true);
  assert.equal(lstatSync(overlayPluginLink).isSymbolicLink(), true);
  assert.equal(lstatSync(join(accountHome, 'skills', 'cindy-cindy%3Alearn')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(accountHome, 'plugins', 'cache', 'community-market')).isSymbolicLink(), true);

  withCodexLinkEnv(t, home, appData);

  const initial = await sharedProfileFingerprint(profile);
  assert.equal(await sharedProfileFingerprint(profile), initial);

  writeFileSync(join(directSourceMarket, 'external-change.txt'), 'outside');
  writeFileSync(join(unchangedPlugin, 'external-change.txt'), 'outside');
  assert.equal(await sharedProfileFingerprint(profile), initial);

  process.env.CODEX_HOME = customCodexDir;
  unlinkSync(directMarketLink);
  symlinkSync(customDirectMarket, directMarketLink, directoryLinkType);
  const withCustomMarket = await sharedProfileFingerprint(profile);
  assert.notEqual(withCustomMarket, initial);

  rmSync(customDirectMarket, { recursive: true, force: true });
  assert.equal(await sharedProfileFingerprint(profile), withCustomMarket);

  const checker = await readManagedCodexLinks(profile, { appDataDir: appData, homeDir: home, env: {} });
  const stalePluginStat = lstatSync(overlayPluginLink, { bigint: true });
  assert.equal(await checker.verify(overlayPluginLink, stalePluginStat), unchangedPlugin);
  renameSync(overlayPluginLink, join(base, 'parked-plugin-link'));
  symlinkSync(unchangedPlugin, overlayPluginLink, directoryLinkType);
  await assert.rejects(checker.verify(overlayPluginLink, stalePluginStat), handoverUnverified);
});

test('untrusted codex-accounts and codex-global-plugins symlinks stay rejected', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-codex-accounts-plugins-reject-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const appData = join(base, 'app-data');
  const outside = join(base, 'outside');
  const ownerHash = 'b'.repeat(64);
  const providerId = 'acct-1';
  const homeCodexAuth = join(home, '.codex', 'auth.json');
  const homeCodexSkills = join(home, '.codex', 'skills');
  const sourceCache = join(home, '.codex', 'plugins', 'cache');
  const marketA = join(sourceCache, 'market-a');
  const marketB = join(sourceCache, 'market-b');
  const hiddenMarket = join(sourceCache, '.hidden');
  const pluginOne = join(marketA, 'plugin-one');
  const pluginTwo = join(marketA, 'plugin-two');
  const fileMarket = join(sourceCache, 'file-market');

  for (const dir of [outside, homeCodexSkills, pluginOne, pluginTwo, marketB, hiddenMarket]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(homeCodexAuth, '{}');
  writeFileSync(fileMarket, 'not-a-dir');

  withCodexLinkEnv(t, home, appData);

  const cases: Array<[string, (profile: string) => void]> = [
    ['codex-accounts auth.json symlink is rejected', (profile) => {
      const accountHome = join(profile, 'codex-accounts', ownerHash, providerId);
      mkdirSync(accountHome, { recursive: true });
      symlinkSync(homeCodexAuth, join(accountHome, 'auth.json'), 'file');
    }],
    ['codex-accounts invalid owner segment is rejected', (profile) => {
      const skillsDir = join(profile, 'codex-accounts', 'short-owner', providerId, 'skills');
      mkdirSync(skillsDir, { recursive: true });
      symlinkSync(homeCodexSkills, join(skillsDir, 'xdt-codex'), directoryLinkType);
    }],
    ['codex-accounts invalid provider segment is rejected', (profile) => {
      const skillsDir = join(profile, 'codex-accounts', ownerHash, 'INVALID_ID', 'skills');
      mkdirSync(skillsDir, { recursive: true });
      symlinkSync(homeCodexSkills, join(skillsDir, 'xdt-codex'), directoryLinkType);
    }],
    ['codex-accounts skill link pointing outside is rejected', (profile) => {
      const skillsDir = join(profile, 'codex-accounts', ownerHash, providerId, 'skills');
      mkdirSync(skillsDir, { recursive: true });
      symlinkSync(outside, join(skillsDir, 'cindy-cindy%3Aevil'), directoryLinkType);
    }],
    ['codex-accounts skill link with relative dot-dot is rejected', (profile) => {
      const skillsDir = join(profile, 'codex-accounts', ownerHash, providerId, 'skills');
      mkdirSync(skillsDir, { recursive: true });
      symlinkSync(relative(skillsDir, homeCodexSkills), join(skillsDir, 'xdt-codex'), 'dir');
    }],
    ['codex-accounts skill link cycle via CODEX_HOME is rejected', (profile) => {
      const accountHome = join(profile, 'codex-accounts', ownerHash, providerId);
      const skillsDir = join(accountHome, 'skills');
      mkdirSync(skillsDir, { recursive: true });
      process.env.CODEX_HOME = accountHome;
      symlinkSync(skillsDir, join(skillsDir, 'xdt-codex'), directoryLinkType);
    }],
    ['codex-accounts home directory as symlink is rejected', (profile) => {
      mkdirSync(join(profile, 'codex-accounts', ownerHash), { recursive: true });
      symlinkSync(outside, join(profile, 'codex-accounts', ownerHash, providerId), directoryLinkType);
    }],
    ['forged nested owners/codex-accounts skill link is rejected', (profile) => {
      const skillsDir = join(profile, 'owners', 'owner-a', 'codex-accounts', ownerHash, providerId, 'skills');
      mkdirSync(skillsDir, { recursive: true });
      symlinkSync(homeCodexSkills, join(skillsDir, 'xdt-codex'), directoryLinkType);
    }],
    ['plugins/cache marketplace pointing outside is rejected', (profile) => {
      const cacheDir = join(profile, 'codex-home', 'plugins', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      symlinkSync(outside, join(cacheDir, 'market-a'), directoryLinkType);
    }],
    ['plugins/cache marketplace pointing to mismatched marketplace name is rejected', (profile) => {
      const cacheDir = join(profile, 'codex-home', 'plugins', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      symlinkSync(marketB, join(cacheDir, 'market-a'), directoryLinkType);
    }],
    ['plugins/cache marketplace with relative dot-dot is rejected', (profile) => {
      const cacheDir = join(profile, 'codex-home', 'plugins', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      symlinkSync(relative(cacheDir, marketA), join(cacheDir, 'market-a'), 'dir');
    }],
    ['plugins/cache marketplace pointing to regular file is rejected', (profile) => {
      const cacheDir = join(profile, 'codex-home', 'plugins', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      symlinkSync(fileMarket, join(cacheDir, 'file-market'), 'file');
    }],
    ['plugins/cache marketplace cycle via CODEX_HOME is rejected', (profile) => {
      const codexHome = join(profile, 'codex-home');
      const cacheDir = join(codexHome, 'plugins', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      process.env.CODEX_HOME = codexHome;
      symlinkSync(join(cacheDir, 'market-a'), join(cacheDir, 'market-a'), directoryLinkType);
    }],
    ['plugins/cache hidden dot-prefixed marketplace link is rejected', (profile) => {
      const cacheDir = join(profile, 'codex-home', 'plugins', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      symlinkSync(hiddenMarket, join(cacheDir, '.hidden'), directoryLinkType);
    }],
    ['plugins/cache overlay plugin link without marker file is rejected', (profile) => {
      const marketDir = join(profile, 'codex-home', 'plugins', 'cache', 'market-a');
      mkdirSync(marketDir, { recursive: true });
      symlinkSync(pluginOne, join(marketDir, 'plugin-one'), directoryLinkType);
    }],
    ['plugins/cache overlay plugin link with symlinked marker file is rejected', (profile) => {
      const marketDir = join(profile, 'codex-home', 'plugins', 'cache', 'market-a');
      mkdirSync(marketDir, { recursive: true });
      symlinkSync(homeCodexAuth, join(marketDir, '.cindy-capability-routing.json'), 'file');
      symlinkSync(pluginOne, join(marketDir, 'plugin-one'), directoryLinkType);
    }],
    ['plugins/cache overlay plugin link pointing to mismatched plugin name is rejected', (profile) => {
      const marketDir = join(profile, 'codex-home', 'plugins', 'cache', 'market-a');
      mkdirSync(marketDir, { recursive: true });
      writeFileSync(join(marketDir, '.cindy-capability-routing.json'), '{"schemaVersion":1}');
      symlinkSync(pluginTwo, join(marketDir, 'plugin-one'), directoryLinkType);
    }],
    ['plugins/cache overlay plugin link with relative dot-dot is rejected', (profile) => {
      const marketDir = join(profile, 'codex-home', 'plugins', 'cache', 'market-a');
      mkdirSync(marketDir, { recursive: true });
      writeFileSync(join(marketDir, '.cindy-capability-routing.json'), '{"schemaVersion":1}');
      symlinkSync(relative(marketDir, pluginOne), join(marketDir, 'plugin-one'), 'dir');
    }],
    ['plugins/cache symlink nested deeper than plugin level is rejected', (profile) => {
      const nestedDir = join(profile, 'codex-home', 'plugins', 'cache', 'market-a', 'plugin-one');
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(join(profile, 'codex-home', 'plugins', 'cache', 'market-a', '.cindy-capability-routing.json'), '{"schemaVersion":1}');
      symlinkSync(pluginOne, join(nestedDir, 'nested'), directoryLinkType);
    }],
    ['plugins/cache directory itself as symlink is rejected', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'plugins'), { recursive: true });
      symlinkSync(sourceCache, join(profile, 'codex-home', 'plugins', 'cache'), directoryLinkType);
    }],
    ['symlink directly under codex-home/plugins is rejected', (profile) => {
      mkdirSync(join(profile, 'codex-home', 'plugins'), { recursive: true });
      symlinkSync(marketA, join(profile, 'codex-home', 'plugins', 'market-a'), directoryLinkType);
    }],
  ];

  for (let i = 0; i < cases.length; i++) {
    const [label, setup] = cases[i];
    delete process.env.CODEX_HOME;
    const profile = join(appData, `Cindy-extra-reject-${i}`);
    mkdirSync(profile, { recursive: true });
    setup(profile);
    await assert.rejects(sharedProfileFingerprint(profile), handoverUnverified, label);
  }
});

let diagnosticLogDir: string | undefined;

function diagnosticLog() {
  if (!diagnosticLogDir) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-log-')));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    initLogger({ logDir: dir, level: 'warn', isPackaged: true, version: 'retirement-coordinator-test' });
    diagnosticLogDir = dir;
  }
  flushMainLogSync({ enterSyncMode: true });
  return readdirSync(diagnosticLogDir, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .join('');
}

test('managed codex link filesystem errors log only whitelisted diagnostic fields without paths or raw errors', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-codex-diag-')));
  process.once('exit', () => rmSync(base, { recursive: true, force: true }));

  const home = join(base, 'home');
  const appData = join(base, 'app-data');
  const profile = join(appData, 'Cindy');
  const codexHome = join(profile, 'codex-home');
  const skillsDir = join(codexHome, 'skills');
  const homeCodexAuth = join(home, '.codex', 'auth.json');
  const homeCodexSkills = join(home, '.codex', 'skills');

  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(homeCodexSkills, { recursive: true });
  writeFileSync(homeCodexAuth, '{"tokens":{"access_token":"secret-token"}}');

  const authLink = join(codexHome, 'auth.json');
  const skillLink = join(skillsDir, 'xdt-codex');
  symlinkSync(homeCodexAuth, authLink, 'file');
  symlinkSync(homeCodexSkills, skillLink, directoryLinkType);

  const authStat = lstatSync(authLink, { bigint: true });
  const skillStat = lstatSync(skillLink, { bigint: true });

  const readLines = () =>
    diagnosticLog()
      .split('\n')
      .filter((line) => line.includes('managed codex link verification failed'));

  const before = readLines().length;

  const accessDenied = await readManagedCodexLinks(profile, {
    appDataDir: appData,
    homeDir: home,
    env: {},
    io: {
      stat: async () => {
        throw Object.assign(new Error(`EACCES: permission denied, stat '${homeCodexAuth}' raw-auth-secret-marker`), {
          code: 'EACCES',
        });
      },
    },
  });
  await assert.rejects(accessDenied.verify(authLink, authStat), handoverUnverified);

  const unwhitelisted = await readManagedCodexLinks(profile, {
    appDataDir: appData,
    homeDir: home,
    env: {},
    io: {
      stat: async () => {
        throw Object.assign(new Error(`EXDEV: custom failure '${homeCodexAuth}' raw-unlisted-marker`), {
          code: 'EXDEV',
        });
      },
    },
  });
  await assert.rejects(unwhitelisted.verify(authLink, authStat), handoverUnverified);

  const skillIoError = await readManagedCodexLinks(profile, {
    appDataDir: appData,
    homeDir: home,
    env: {},
    io: {
      realpath: async (target) => {
        if (target === skillLink) {
          throw Object.assign(new Error(`EIO: i/o error '${homeCodexSkills}' raw-skill-marker`), {
            code: 'EIO',
          });
        }
        return realpathSync(target);
      },
    },
  });
  await assert.rejects(skillIoError.verify(skillLink, skillStat), handoverUnverified);

  const danglingAuth = await readManagedCodexLinks(profile, {
    appDataDir: appData,
    homeDir: home,
    env: {},
    io: {
      stat: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    },
  });
  assert.equal(await danglingAuth.verify(authLink, authStat), homeCodexAuth);

  const added = readLines().slice(before);
  assert.equal(added.length, 3);
  const parsed = added.map((line) => {
    const match = /managed codex link verification failed (\{.+\})$/.exec(line);
    assert.ok(match, line);
    return JSON.parse(match[1]!) as Record<string, unknown>;
  });
  assert.deepEqual(parsed, [
    { operation: 'verify-managed-codex-link', stage: 'auth-stat', code: 'EACCES' },
    { operation: 'verify-managed-codex-link', stage: 'auth-stat', code: 'UNKNOWN' },
    { operation: 'verify-managed-codex-link', stage: 'directory-realpath', code: 'EIO' },
  ]);
  const fullLog = diagnosticLog();
  assert.equal(fullLog.includes(homeCodexAuth), false);
  assert.equal(fullLog.includes(homeCodexSkills), false);
  assert.equal(fullLog.includes('auth.json'), false);
  assert.equal(fullLog.includes('raw-auth-secret-marker'), false);
  assert.equal(fullLog.includes('raw-unlisted-marker'), false);
  assert.equal(fullLog.includes('raw-skill-marker'), false);
  assert.equal(fullLog.includes('EXDEV'), false);
});

test('Windows path rules reject relative dot-dot, drive-relative, and untrusted targets while accepting canonical Windows targets', async t => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-win32-rules-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const sampleDir = join(scratch, 'dir');
  const sampleFile = join(scratch, 'file');
  const sampleLink = join(scratch, 'link');
  mkdirSync(sampleDir);
  writeFileSync(sampleFile, 'ok');
  symlinkSync(sampleDir, sampleLink, directoryLinkType);
  const linkStat = lstatSync(sampleLink, { bigint: true });
  const dirStat = lstatSync(sampleDir, { bigint: true });
  const fileStat = lstatSync(sampleFile, { bigint: true });

  assert.equal(isSafeManagedCodexTarget('C:\\Users\\Alice\\.codex\\auth.json', 'win32'), true);
  assert.equal(isSafeManagedCodexTarget('C:/Users/Alice/.codex/auth.json', 'win32'), true);
  assert.equal(isSafeManagedCodexTarget('\\\\?\\C:\\Users\\Alice\\.codex\\skills\\', 'win32'), true);
  assert.equal(isSafeManagedCodexTarget('\\\\server\\share\\codex\\skills', 'win32'), true);
  assert.equal(isSafeManagedCodexTarget('\\\\?\\UNC\\server\\share\\codex\\skills', 'win32'), true);
  assert.equal(isSafeManagedCodexTarget('..\\..\\home\\.codex\\skills', 'win32'), false);
  assert.equal(isSafeManagedCodexTarget('../../home/.codex/skills', 'win32'), false);
  assert.equal(isSafeManagedCodexTarget('C:\\Users\\Alice\\.codex\\..\\other\\auth.json', 'win32'), false);
  assert.equal(isSafeManagedCodexTarget('C:/Users/Alice/.codex/../other/auth.json', 'win32'), false);
  assert.equal(isSafeManagedCodexTarget('\\\\?\\C:\\Users\\Alice\\.codex\\..\\auth.json', 'win32'), false);
  assert.equal(isSafeManagedCodexTarget('\\Users\\Alice\\.codex\\auth.json', 'win32'), false);
  assert.equal(isSafeManagedCodexTarget('/Users/Alice/.codex/auth.json', 'win32'), false);
  assert.equal(isSafeManagedCodexTarget('C:relative\\.codex\\auth.json', 'win32'), false);
  assert.equal(isSafeManagedCodexTarget('\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\auth.json', 'win32'), false);

  const home = 'C:\\Users\\Alice';
  const appData = 'C:\\Users\\Alice\\AppData\\Roaming';
  const profile = 'C:\\Users\\Alice\\AppData\\Roaming\\CindyGlobal';
  const ownerHash = 'c'.repeat(64);
  const authLink = `${profile}\\codex-home\\auth.json`;
  const cindySkillLink = `${profile}\\codex-home\\skills\\cindy-cindy%3Alearn`;
  const accountSkillLink = `${profile}\\codex-accounts\\${ownerHash}\\acct-1\\skills\\xdt-codex`;
  const marketLink = `${profile}\\codex-home\\plugins\\cache\\community-market`;
  const overlayMarker = `${profile}\\codex-home\\plugins\\cache\\routed-market\\.cindy-capability-routing.json`;
  const overlayPluginLink = `${profile}\\codex-home\\plugins\\cache\\routed-market\\unchanged-plugin`;

  const authTarget = '\\\\?\\C:\\Users\\Alice\\.codex\\auth.json';
  const sharedSkillTarget = '\\\\?\\C:\\Users\\Alice\\AppData\\Roaming\\Cindy\\shared-system-skills\\.versions\\v108-abc\\learn\\';
  const codexSkillsTarget = 'C:\\Users\\Alice\\.codex\\skills\\';
  const marketTarget = 'C:/Users/Alice/.codex/plugins/cache/community-market/';
  const overlayPluginTarget = '\\\\?\\C:\\Users\\Alice\\.codex\\plugins\\cache\\routed-market\\unchanged-plugin\\';

  const makeWinChecker = (targets: Record<string, string>) =>
    readManagedCodexLinks(profile, {
      platform: 'win32',
      appDataDir: appData,
      homeDir: home,
      env: {},
      io: {
        readlink: async (target) => {
          const mapped = targets[target];
          if (mapped === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return mapped;
        },
        realpath: async (target) => {
          const mapped = targets[target];
          if (mapped !== undefined) return mapped.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
          return target;
        },
        stat: async () => fileStat,
        lstat: async (target) => {
          if (target === overlayMarker) return fileStat;
          if (targets[target] !== undefined) return linkStat;
          return dirStat;
        },
      },
    });

  const validChecker = await makeWinChecker({
    [authLink]: authTarget,
    [cindySkillLink]: sharedSkillTarget,
    [accountSkillLink]: codexSkillsTarget,
    [marketLink]: marketTarget,
    [overlayPluginLink]: overlayPluginTarget,
  });

  assert.equal(await validChecker.verify(authLink, linkStat), authTarget);
  assert.equal(await validChecker.verify(cindySkillLink, linkStat), sharedSkillTarget);
  assert.equal(await validChecker.verify(accountSkillLink, linkStat), codexSkillsTarget);
  assert.equal(await validChecker.verify(marketLink, linkStat), marketTarget);
  assert.equal(await validChecker.verify(overlayPluginLink, linkStat), overlayPluginTarget);

  const rejectedPairs: Array<[string, string, string]> = [
    ['win32 cindy skill backslash dot-dot', cindySkillLink, '..\\..\\..\\Cindy\\shared-system-skills\\.versions\\v108-abc\\learn'],
    ['win32 cindy skill forward-slash dot-dot', cindySkillLink, '../../../Cindy/shared-system-skills/.versions/v108-abc/learn'],
    ['win32 cindy skill absolute embedded dot-dot', cindySkillLink, 'C:\\Users\\Alice\\AppData\\Roaming\\Cindy\\shared-system-skills\\..\\shared-system-skills\\.versions\\v108-abc\\learn'],
    ['win32 account skill backslash dot-dot', accountSkillLink, '..\\..\\..\\..\\..\\..\\.codex\\skills'],
    ['win32 marketplace backslash dot-dot', marketLink, '..\\..\\..\\..\\..\\..\\.codex\\plugins\\cache\\community-market'],
    ['win32 overlay plugin backslash dot-dot', overlayPluginLink, '..\\..\\..\\..\\..\\..\\..\\.codex\\plugins\\cache\\routed-market\\unchanged-plugin'],
    ['win32 auth drive-relative target', authLink, '\\Users\\Alice\\.codex\\auth.json'],
    ['win32 cindy skill untrusted drive target', cindySkillLink, 'D:\\outside\\evil'],
    ['win32 account skill untrusted target', accountSkillLink, 'C:\\Windows\\System32'],
  ];

  for (const [label, linkPath, badTarget] of rejectedPairs) {
    const checker = await makeWinChecker({ [linkPath]: badTarget });
    await assert.rejects(checker.verify(linkPath, linkStat), handoverUnverified, label);
  }
});

interface LinkProfile {
  home: string;
  appData: string;
  profile: string;
  owner: string;
  outside: string;
}

function linkProfile(t: TestContext): LinkProfile {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-profile-links-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const appData = join(home, 'app-data');
  const profile = join(appData, 'CindyGlobal');
  const outside = join(home, 'outside');
  for (const directory of [profile, outside]) mkdirSync(directory, { recursive: true });
  withCodexLinkEnv(t, home, appData);
  return { home, appData, profile, owner: join(profile, 'owners', 'owner-a'), outside };
}

function writeAt(file: string, content = 'content') {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function linkAt(file: string, target: string, type: 'file' | 'dir' | 'junction' = 'file') {
  mkdirSync(dirname(file), { recursive: true });
  symlinkSync(target, file, type);
}

function linksBelow(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isSymbolicLink() ? [path] : entry.isDirectory() ? linksBelow(path) : [];
  });
}

async function linkPluginSkill({ home, owner }: LinkProfile) {
  const approvalStateRoot = join(owner, 'ghost-install-state');
  const approvedSkillRoot = join(approvalStateRoot, 'skill-snapshots', '_ns', '_root', 'helper', 'revision-a');
  writeAt(join(approvedSkillRoot, 'skills', 'guide', 'SKILL.md'), '---\nname: guide\ndescription: fixture\n---\nbody\n');
  const result = await reconcileGhostSkillLinks({
    brainRoot: join(owner, 'cindy-brain'), approvalStateRoot, homeDir: home,
    validateApprovedSkillSnapshot: async () => true,
    ghosts: [{
      dir: join(owner, 'cindy-brain', 'helper'), enabled: true, namespace: null, approvedSkillRoot,
      approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
      manifest: {
        schemaVersion: 2, id: 'helper', name: 'helper', version: '1.0.0', kind: 'chip', entry: 'main.js',
        skill: { items: [{ dir: 'skills/guide', name: 'guide', description: 'fixture' }] },
      },
    }] as unknown as Parameters<typeof reconcileGhostSkillLinks>[0]['ghosts'],
  });
  assert.deepEqual(result.actions, [{ linkName: 'helper--guide', op: 'linked' }]);
  return join(approvalStateRoot, 'agent-skills', 'skills', 'helper--guide');
}

const PROFILE_LINKS: Array<[string, number, (profile: LinkProfile) => unknown]> = [
  ['package links in a conversation folder whose target is gone', 2, ({ owner, outside }) => {
    const modules = join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules');
    linkAt(join(modules, 'removed'), join(outside, 'store', 'removed'), directoryLinkType);
    linkAt(join(modules, '@scope', 'removed'), join(owner, 'dialogues', 'gone', 'node_modules', 'removed'), directoryLinkType);
  }],
  ['package commands in a conversation folder', 1, ({ owner }) => {
    const modules = join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules');
    writeAt(join(modules, 'tool', 'cli.js'));
    linkAt(join(modules, '.bin', 'tool'), join('..', 'tool', 'cli.js'));
  }],
  ['relative package links in a conversation folder', 2, ({ owner }) => {
    const site = join(owner, 'dialogues', '2026-12-01', 'site');
    writeAt(join(site, 'packages', 'shared', 'index.js'));
    linkAt(join(site, 'node_modules', 'shared'), join('..', 'packages', 'shared'), 'dir');
    linkAt(join(site, 'node_modules', 'shared.js'), join('..', 'packages', 'shared', 'index.js'));
  }],
  ['Codex sign-in, skills and plugin cache', 5, async ({ home, appData, profile }) => {
    const codexHome = join(profile, 'codex-home');
    const shared = join(appData, 'Cindy', 'shared-system-skills');
    const skill = join(shared, '.versions', 'v108-abc', 'learn', 'SKILL.md');
    writeAt(skill, '# learn\n');
    writeAt(join(home, '.codex', 'auth.json'), '{}');
    for (const directory of ['.codex/skills', '.codex/plugins/cache/market', '.agents/skills'])
      mkdirSync(join(home, directory), { recursive: true });
    mkdirSync(codexHome);
    await relinkSharedCodexAuth(join(home, '.codex', 'auth.json'), join(codexHome, 'auth.json'));
    await prepareCodexGlobalSkillsLinks(codexHome, {
      homeDir: home, appDataDir: appData, managedRoots: [profile, shared],
      managedSkills: [{ claudeCommandName: 'cindy:learn', path: skill }],
    });
    await prepareCodexGlobalPluginsBridge(codexHome, { homeDir: home });
  }],
  ['built-in skills shared with the other edition', 4, async ({ home, appData, profile }) => {
    const bundledRoot = join(home, 'bundled');
    for (const name of CINDY_BUILT_IN_SKILL_NAMES)
      writeAt(join(bundledRoot, name, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\nbody\n`);
    await prepareBuiltInSkills({
      bundledRoot, bundleVersion: 1, userDataDir: profile, appDataDir: appData, homeDir: home,
      withSharedMutation: async (_names, operation) => operation(),
    });
  }],
  ['an installed plugin skill', 1, linkPluginSkill],
  ['remote desktop service versions', 2, ({ profile }) => {
    setupManagedDaemonDir(profile, 'remote-desktop-service', ['0.1.200', '0.1.199']);
  }],
  ['the current log and the running window', process.platform === 'win32' ? 0 : 4, ({ profile }) => {
    if (process.platform === 'win32') return;
    writeAt(join(profile, 'logs', 'main-2026-12-01.log'));
    linkAt(join(profile, 'logs', 'current.log'), 'main-2026-12-01.log');
    linkAt(join(profile, 'SingletonLock'), 'host-1234');
    linkAt(join(profile, 'SingletonCookie'), '1234567890');
    linkAt(join(profile, 'SingletonSocket'), join(tmpdir(), 'gone', 'SingletonSocket'));
  }],
  ['packages and a Python environment in a companion folder', 3, ({ owner, outside }) => {
    const workspace = join(owner, 'bots', 'bot-a', 'workspace');
    writeAt(join(workspace, 'node_modules', 'tool', 'cli.js'));
    linkAt(join(workspace, 'node_modules', '.bin', 'tool'), join('..', 'tool', 'cli.js'));
    writeAt(join(outside, 'python3'));
    linkAt(join(workspace, '.venv', 'bin', 'python3'), join(outside, 'python3'));
    linkAt(join(workspace, '.venv', 'bin', 'python'), 'python3');
  }],
  ['a companion folder the user keeps elsewhere', 1, async ({ owner, outside }) => {
    mkdirSync(join(owner, 'bots', 'bot-a'), { recursive: true });
    await provisionDecoupledWorkspace(owner, 'bot-a', outside);
  }],
];

for (const [label, count, prepare] of PROFILE_LINKS) {
  test(`the handover keeps ${label} as links and leaves their targets alone`, async t => {
    const paths = linkProfile(t);
    await prepare(paths);
    const links = linksBelow(paths.profile).map(link => [link, readlinkSync(link)]);
    assert.equal(links.length, count);
    const fingerprint = await sharedProfileFingerprint(paths.profile);
    writeAt(join(paths.outside, 'store', 'removed', 'later.js'));
    for (const directory of readdirSync(paths.outside)) {
      if (lstatSync(join(paths.outside, directory)).isDirectory()) writeAt(join(paths.outside, directory, 'later.txt'));
    }
    assert.equal(await sharedProfileFingerprint(paths.profile), fingerprint);
    assert.deepEqual(linksBelow(paths.profile).map(link => [link, readlinkSync(link)]), links);
  });
}

test('links left by agents, installers and downloaded programs are kept only below their listed folders', async t => {
  const { profile, outside } = linkProfile(t);
  const folders = [
    'owners/owner-a/dialogues/worktree-recovery', 'owners/owner-a/bots/bot-a/workspace',
    'owners/owner-a/bots/bot-a/.workspace-return-1', 'owners/owner-a/bots/bot-a/skills/notes',
    'owners/owner-a/bots/bot-a/disabled-skills/notes', 'owners/owner-a/bots/bot-a/.import-skill-1',
    'owners/owner-a/companion-cloud-backups/bot-a-1/skills/notes',
    'owners/owner-a/companion-cloud-backups/bot-a-1/disabled-skills/notes',
    'owners/owner-a/chat-workspaces/route', 'owners/owner-a/bot-groups/group/files',
    'owners/owner-a/im-working-dir/telegram-1', 'owners/owner-a/task-copies/projects/site',
    'owners/owner-a/task-copies/project-abc', 'owners/owner-a/learn/staging/run', 'owners/owner-a/learn/backups/skill',
    'owners/owner-a/plugin-market/sources/market', 'owners/owner-a/libraries/canvas',
    'owners/owner-a/libraries-trash/canvas-1', 'dialogues/2026-01-01', 'im-working-dir/telegram-1',
    'bots/bot-a/workspace', 'bots/bot-a/skills/notes', 'skillhub/backups/notes/token', 'cindy-make/source',
    'cindy-make/worktrees/run', 'cindy-make/merge-worktrees/run', 'cindy-make/tools/node/generation',
    'managed-tools/tools/gh/generation', 'llamacpp-runtime/b1-stage', 'llamacpp-runtime/cache', 'ollama-runtime/0.1',
    'pi-package-home/npm/node_modules', 'pi-package-home/git',
    'pi-agent-home/run-tmp/run', 'codex-home/tmp', `codex-accounts/${'a'.repeat(64)}/openai/tmp`,
  ];
  const entries = [
    'owners/owner-a/bots/bot-b/.workspace-before-move-1', 'remote-agent/guest-homes/guest/claude-1/projects',
    'browser-runtime/browser/default/user-data/SingletonLock', 'browser-runtime/browser/default/user-data/SingletonCookie',
    'browser-runtime/browser/default/user-data/SingletonSocket', 'browser-runtime/browser/default/user-data/RunningChromeVersion',
    'logs/latest', 'logs/sessions/task/latest',
  ];
  for (const link of [...folders.map(folder => folder + '/nested/tool'), ...entries])
    linkAt(join(profile, ...link.split('/')), join(outside, 'gone'), directoryLinkType);
  const fingerprint = await sharedProfileFingerprint(profile);
  assert.equal(await sharedProfileFingerprint(profile), fingerprint);
  for (const link of [
    ...folders.filter(folder => !/\/(?:workspace|\.workspace-return-1)$/.test(folder)),
    ...entries.map(entry => entry + '-other').filter(entry => !entry.includes('/.workspace-')),
  ]) {
    const refused = linkProfile(t);
    linkAt(join(refused.profile, ...link.split('/')), join(refused.outside, 'gone'), directoryLinkType);
    await assert.rejects(sharedProfileFingerprint(refused.profile), handoverUnverified, link);
  }
});

test('links where Cindy keeps accounts, databases, settings and plugin files are still refused', async t => {
  const cases: Array<[string, (profile: LinkProfile) => unknown]> = [
    ['accounts folder', ({ profile, outside }) => linkAt(join(profile, 'owners'), outside, directoryLinkType)],
    ['one account folder', ({ owner, outside }) => linkAt(owner, outside, directoryLinkType)],
    ['conversations folder', ({ owner, outside }) => linkAt(join(owner, 'dialogues'), outside, directoryLinkType)],
    ['companions folder', ({ owner, outside }) => linkAt(join(owner, 'bots'), outside, directoryLinkType)],
    ['one companion folder', ({ owner, outside }) => linkAt(join(owner, 'bots', 'bot-a'), outside, directoryLinkType)],
    ['companion file beside its folder', ({ owner, outside }) => linkAt(join(owner, 'bots', 'bot-a', 'profile.json'), join(outside, 'file'))],
    ['database', ({ profile, outside }) => linkAt(join(profile, 'cindy-account.db'), join(outside, 'file'))],
    ['device settings', ({ profile, outside }) => linkAt(join(profile, 'settings.json'), join(outside, 'file'))],
    ['account settings', ({ owner, outside }) => linkAt(join(owner, 'settings.json'), join(outside, 'file'))],
    ['old conversation record', ({ profile, outside }) => linkAt(join(profile, 'dialogues', 'worktree-markers', 'task.json'), join(outside, 'file'))],
    ['worktree record', ({ owner, outside }) => linkAt(join(owner, 'dialogues', 'worktree-markers', 'task.json'), join(outside, 'file'))],
    ['worktree record on a disk that ignores case', ({ owner, outside }) =>
      linkAt(join(owner, 'dialogues', 'Worktree-Markers', 'task.json'), join(outside, 'file'))],
    ['guest settings', ({ profile, outside }) =>
      linkAt(join(profile, 'remote-agent', 'guest-homes', 'guest', 'claude-1', 'settings.json'), join(outside, 'file'))],
    ['installed tool record', ({ profile, outside }) =>
      linkAt(join(profile, 'managed-tools', 'tools', 'gh', 'current.json'), join(outside, 'file'))],
    ['Cindy Make tool record', ({ profile, outside }) =>
      linkAt(join(profile, 'cindy-make', 'tools', 'node', 'current.json'), join(outside, 'file'))],
    ['local model record', ({ profile, outside }) =>
      linkAt(join(profile, 'llamacpp-runtime', 'models', 'model', 'model.json'), join(outside, 'file'))],
    ['plugin library record', ({ owner, outside }) =>
      linkAt(join(owner, 'libraries', 'canvas', '.cindy-library', 'meta.json'), join(outside, 'file'))],
    ['skill change record', ({ owner, outside }) =>
      linkAt(join(owner, 'bots', 'bot-a', 'skills', '.cindy-skill-touches-v1', 'notes'), outside, directoryLinkType)],
    ['repository data of a plugin source', ({ owner, outside }) =>
      linkAt(join(owner, 'plugin-market', 'sources', 'market', '.git'), outside, directoryLinkType)],
    ['conversation-like folder elsewhere', ({ profile, outside }) =>
      linkAt(join(profile, 'other', 'owner-a', 'dialogues', 'site', 'node_modules', 'tool'), outside, directoryLinkType)],
    ['conversation-like folder nested deeper', ({ owner, outside }) =>
      linkAt(join(owner, 'other', 'dialogues', 'site', 'node_modules', 'tool'), outside, directoryLinkType)],
    ['plugin skill outside the profile', ({ owner, outside }) =>
      linkAt(join(owner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide'), outside, directoryLinkType)],
    ['plugin skill of another account', ({ profile, owner }) => {
      const other = join(profile, 'owners', 'owner-b', 'ghost-install-state', 'skill-snapshots', 'helper');
      mkdirSync(other, { recursive: true });
      linkAt(join(owner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide'), other, directoryLinkType);
    }],
    ['plugin skill that climbs out through another link', ({ owner, outside }) => {
      const far = join(outside, 'a', 'b', 'c', 'd');
      const skill = join(owner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide');
      for (const folder of [far, join(outside, 'cindy-brain', 'helper'), join(owner, 'cindy-brain', 'helper')])
        mkdirSync(folder, { recursive: true });
      linkAt(join(owner, 'bots', 'bot-a', 'workspace', 'jump'), far, directoryLinkType);
      linkAt(skill, '../../../bots/bot-a/workspace/jump/../../../../cindy-brain/helper', 'dir');
      assert.deepEqual(readlinkSync(skill).split(/[\\/]/).slice(-6), ['..', '..', '..', '..', 'cindy-brain', 'helper']);
    }],
    ['plugin skill that reaches outside through a companion folder', ({ owner, outside }) => {
      const jump = join(owner, 'bots', 'bot-a', 'workspace', 'jump');
      linkAt(jump, outside, directoryLinkType);
      linkAt(join(owner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide'), jump, directoryLinkType);
    }],
    ['missing plugin skill outside the profile', ({ owner, outside }) =>
      linkAt(join(owner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide'), join(outside, 'gone'), directoryLinkType)],
    ['plugin files', async paths => {
      await linkPluginSkill(paths);
      linkAt(join(paths.owner, 'ghost-install-state', 'skill-snapshots', '_ns', 'tool'), paths.outside, directoryLinkType);
    }],
  ];
  for (const [label, prepare] of cases) {
    const paths = linkProfile(t);
    writeAt(join(paths.outside, 'file'));
    await prepare(paths);
    await assert.rejects(sharedProfileFingerprint(paths.profile), handoverUnverified, label);
  }
});

test('a plugin skill may not reach outside through a second link among the plugin files', async t => {
  const { profile, owner, outside } = linkProfile(t);
  const skill = join(owner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide');
  const plugin = join(owner, 'cindy-brain', 'helper');
  mkdirSync(plugin, { recursive: true });
  linkAt(skill, plugin, directoryLinkType);
  const read = () => readProfileLink(profile, skill, lstatSync(skill, { bigint: true }), 'plugin-skill');
  await read();
  rmSync(plugin, { recursive: true });
  linkAt(plugin, outside, directoryLinkType);
  await assert.rejects(read(), handoverUnverified);
});

test('a link that cannot be read leaves the step and error code in the log, without paths', async t => {
  const paths = linkProfile(t);
  const link = await linkPluginSkill(paths);
  const listed = lstatSync(link, { bigint: true });
  const before = diagnosticLog().length;
  for (const [step, code] of [['readlink', 'EIO'], ['realpath', 'EACCES'], ['lstat', 'EXDEV']] as const) {
    const broken = t.mock.method(fsPromises, step, async () => {
      throw Object.assign(new Error(`${code}: ${step} '${link}'`), { code, path: link });
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(readProfileLink(paths.profile, link, listed, 'plugin-skill'), handoverUnverified, step);
    } finally {
      broken.mock.restore();
      syncBuiltinESMExports();
    }
  }
  const written = diagnosticLog().slice(before);
  assert.deepEqual([...written.matchAll(/profile link verification failed (.+)$/gm)].map(match => JSON.parse(match[1]!)), [
    { operation: 'read-profile-link', stage: 'readlink', code: 'EIO' },
    { operation: 'read-profile-link', stage: 'plugin-target-realpath', code: 'EACCES' },
    { operation: 'read-profile-link', stage: 'link-lstat', code: 'UNKNOWN' },
  ]);
  for (const secret of [link, paths.profile, 'helper--guide', 'EXDEV']) assert.equal(written.includes(secret), false, secret);
});

test('a link replaced after it was listed is refused', async t => {
  const paths = linkProfile(t);
  const plugin = await linkPluginSkill(paths);
  const command = join(paths.owner, 'dialogues', '2026-12-01', 'node_modules', 'tool');
  linkAt(command, paths.outside, directoryLinkType);
  for (const link of [plugin, command]) {
    const kind = profileLinkKind(paths.profile, link);
    assert.ok(kind);
    const listed = lstatSync(link, { bigint: true });
    const target = readlinkSync(link);
    assert.equal(Buffer.from(await readProfileLink(paths.profile, link, listed, kind), 'base64').toString(), target);
    renameSync(link, join(paths.home, kind));
    symlinkSync(target, link, directoryLinkType);
    await assert.rejects(readProfileLink(paths.profile, link, listed, kind), handoverUnverified, kind);
    rmSync(link, { recursive: true });
    await assert.rejects(readProfileLink(paths.profile, link, listed, kind), handoverUnverified, kind);
  }
});

test('a profile with user links is admitted after a restart, and pointing one elsewhere needs another restart', async t => {
  const { profile, owner } = linkProfile(t);
  const modules = join(owner, 'dialogues', '2026-12-01', 'node_modules');
  const link = join(modules, 'current');
  for (const name of ['first', 'second']) mkdirSync(join(modules, name), { recursive: true });
  linkAt(link, join(modules, 'first'), directoryLinkType);
  const start = async (boot: string) => {
    const witness = openRebootWitness(profile);
    try {
      const cutover = await prepareRetirementCutover({
        target: profile, witness, readBoot: async () => ({ machine: 'local', boot: bootNamed(boot) }),
        barrier: {
          assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
          writers: async () => ({ complete: true, pids: [] }),
          transports: async () => ({ telegram: 'unused', discord: 'unused', feishu: 'unused' }),
        },
      });
      (await acquireHostAdmission(profile, {
        verifyRetirement: async root => { await cutover.verifyRetirement(root); },
        fenceDatabases: async () => {},
        sealRetirement: cutover.sealRetirement,
      }, true)).release();
    } finally { witness.close(); }
  };
  await assert.rejects(start('first'), { code: 'WRITER_RESTART_REQUIRED' });
  rmSync(link, { recursive: true });
  symlinkSync(join(modules, 'second'), link, directoryLinkType);
  await assert.rejects(start('second'), { code: 'WRITER_RESTART_REQUIRED' });
  await start('third');
  assert.equal(realpathSync(link), join(modules, 'second'));
});

test('readManagedCodexLinks reuses cached home directory when os.homedir throws during shutdown', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-links-homedir-fallback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const appData = join(root, 'appData');
  const profile = join(root, 'profile');
  const codexAuth = join(home, '.codex', 'auth.json');
  const linkDir = join(profile, 'codex-home');
  const authLink = join(linkDir, 'auth.json');
  mkdirSync(dirname(codexAuth), { recursive: true });
  mkdirSync(appData, { recursive: true });
  mkdirSync(linkDir, { recursive: true });
  writeFileSync(codexAuth, '{}');
  symlinkSync(codexAuth, authLink);

  let failHome = false;
  t.mock.method(os, 'homedir', () => {
    if (failHome) throw Object.assign(new Error('getpwuid failed'), { code: 'ERR_SYSTEM_ERROR' });
    return home;
  });

  const beforeShutdown = await readManagedCodexLinks(profile, { appDataDir: appData, env: {} });
  const stat = lstatSync(authLink, { bigint: true });
  assert.equal(await beforeShutdown.verify(authLink, stat), codexAuth);

  failHome = true;
  const duringShutdown = await readManagedCodexLinks(profile, { appDataDir: appData, env: {} });
  assert.equal(await duringShutdown.verify(authLink, stat), codexAuth);
});

test('Windows profile-singleton 0-byte root lockfile is ignored while forged or non-Windows lockfiles are never skipped', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-win-lockfile-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const profile = join(base, 'Profile');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'settings.json'), '{"theme":"dark"}\n');

  const fp = (platform: NodeJS.Platform) => sharedProfileFingerprint(profile, undefined, platform);

  const baselineWin = await fp('win32');
  const rootLock = join(profile, 'lockfile');
  for (let round = 0; round < 3; round++) {
    writeFileSync(rootLock, '');
    assert.equal(await fp('win32'), baselineWin, `win32 0-byte root lockfile round ${round}`);
    unlinkSync(rootLock);
  }

  writeFileSync(rootLock, '');
  const darwinBaseline = await (async () => {
    unlinkSync(rootLock);
    const b = await fp('darwin');
    writeFileSync(rootLock, '');
    return b;
  })();
  assert.notEqual(await fp('darwin'), darwinBaseline, 'macOS must not skip root lockfile');
  assert.notEqual(await fp('linux'), darwinBaseline, 'Linux must not skip root lockfile');
  unlinkSync(rootLock);

  writeFileSync(rootLock, 'x');
  assert.notEqual(await fp('win32'), baselineWin, 'non-empty root lockfile must stay fingerprinted');
  unlinkSync(rootLock);

  const external = join(base, 'zero-external');
  writeFileSync(external, '');
  linkSync(external, rootLock);
  assert.notEqual(await fp('win32'), baselineWin, 'hard-linked 0-byte lockfile must stay fingerprinted');
  unlinkSync(rootLock);

  symlinkSync(external, rootLock, 'file');
  await assert.rejects(fp('win32'), handoverUnverified, 'symlinked lockfile must be rejected');
  unlinkSync(rootLock);

  mkdirSync(rootLock);
  assert.notEqual(await fp('win32'), baselineWin, 'directory named lockfile must stay fingerprinted');
  rmSync(rootLock, { recursive: true });

  const subDir = join(profile, 'owners', 'owner-a');
  mkdirSync(subDir, { recursive: true });
  const baselineWithSubDir = await fp('win32');
  writeFileSync(join(subDir, 'lockfile'), '');
  assert.notEqual(await fp('win32'), baselineWithSubDir, 'nested 0-byte lockfile must stay fingerprinted');
  unlinkSync(join(subDir, 'lockfile'));

  const clientReg = join(profile, 'host-client-singleton');
  mkdirSync(clientReg, { recursive: true });
  const baselineWithClientReg = await fp('win32');
  const clientLock = join(clientReg, 'lockfile');
  writeFileSync(clientLock, '');
  assert.equal(await fp('win32'), baselineWithClientReg, 'win32 0-byte lockfile inside host-client-singleton is skipped');
  writeFileSync(clientLock, 'non-empty');
  assert.notEqual(await fp('win32'), baselineWithClientReg, 'non-empty lockfile inside host-client-singleton stays fingerprinted');
  unlinkSync(clientLock);
  symlinkSync(external, clientLock, 'file');
  await assert.rejects(fp('win32'), handoverUnverified, 'symlinked lockfile inside host-client-singleton must be rejected');
  unlinkSync(clientLock);
});
