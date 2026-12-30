import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  enterLegacyWriter,
  isHostProfileAdopted,
} from '@cindy/maker-core/handover-gate';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { linuxCutoverPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import {
  DISABLED_HOSTLESS_EXECUTABLE_SUFFIX,
  disableHostlessCustomVersions,
  inspectCustomVersionHandoverState,
  prepareCustomVersionForHandover,
} from '../../../desktop/src/main/profileHandoverCustomVersion.js';
import { managedRoute } from '../../../desktop/src/main/profileHandoverLauncher.js';
import { admitHostProfile } from './handover-admission.js';
import { importLinuxProfileOnce } from './linux-profile-import.js';
import { openRebootWitness } from './reboot-witness.js';
import { prepareRetirementCutover, sharedProfileFingerprint } from './retirement-coordinator.js';

const MACHINE = 'a'.repeat(64);
const bootId = (platform: NodeJS.Platform) =>
  platform === 'win32' ? `win32:v2:${randomUUID()}` : `${platform}:${randomUUID()}`;

function createFixture(t: test.TestContext, platform: NodeJS.Platform = process.platform) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `cindy-custom-cutover-${platform}-`)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appData = join(root, 'appData');
  const drizzle = join(root, 'drizzle');
  mkdirSync(appData, { recursive: true, mode: 0o700 });
  mkdirSync(drizzle, { recursive: true, mode: 0o700 });
  writeFileSync(join(drizzle, '0000_base.sql'), 'CREATE TABLE sample(id TEXT);\n');
  const paths = linuxCutoverPaths(appData, 'global');
  mkdirSync(paths.source, { recursive: true, mode: 0o700 });
  mkdirSync(join(paths.source, '.dev-instances'), { recursive: true, mode: 0o700 });
  writeFileSync(join(paths.source, 'settings.json'), '{"theme":"dark"}\n');
  const install = {
    platform,
    version: '1.0.0',
    region: 'global' as const,
    appData,
    source: paths.source,
  };
  return { root, appData, drizzle, paths, source: paths.source, target: paths.target, install };
}

function seedCustomVersionBundle(source: string, versionId: string, options: { withHost?: boolean; directRuntimeExecutable?: boolean } = {}) {
  const versionDir = join(source, 'cindy-versions', 'versions', versionId);
  const runtimeDir = join(versionDir, 'runtime');
  let executablePath: string;
  let resourcesRel: string;
  let executableRel: string;
  let frameworks: string;
  if (options.directRuntimeExecutable) {
    mkdirSync(join(runtimeDir, 'resources'), { recursive: true, mode: 0o700 });
    executableRel = process.platform === 'win32' ? 'runtime/Cindy.exe' : 'runtime/Cindy';
    resourcesRel = 'runtime/resources';
    executablePath = join(versionDir, executableRel);
    frameworks = join(runtimeDir, 'resources');
    writeFileSync(executablePath, 'direct-runtime-binary');
    if (options.withHost) {
      mkdirSync(join(runtimeDir, 'resources', 'cindy-host'), { recursive: true, mode: 0o700 });
      writeFileSync(join(runtimeDir, 'resources', 'cindy-host', 'release.json'), '{"version":"1.0.0"}\n');
    }
  } else {
    const appDir = join(runtimeDir, 'Cindy.app');
    frameworks = join(appDir, 'Contents', 'Frameworks');
    const resourcesDir = join(appDir, 'Contents', 'Resources');
    mkdirSync(join(frameworks, 'A'), { recursive: true, mode: 0o700 });
    mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true, mode: 0o700 });
    mkdirSync(resourcesDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(frameworks, 'A', 'ElectronFramework'), 'binary-fixture');
    if (process.platform !== 'win32') {
      symlinkSync('A', join(frameworks, 'Current'));
    }
    executableRel = 'runtime/Cindy.app/Contents/MacOS/Cindy';
    resourcesRel = 'runtime/Cindy.app/Contents/Resources';
    executablePath = join(versionDir, executableRel);
    writeFileSync(executablePath, 'app-bundle-binary');
    if (options.withHost) {
      mkdirSync(join(resourcesDir, 'cindy-host'), { recursive: true, mode: 0o700 });
      writeFileSync(join(resourcesDir, 'cindy-host', 'release.json'), '{"version":"1.0.0"}\n');
    }
  }
  const versionJson = JSON.stringify({
    protocol: 1,
    id: versionId,
    title: 'Custom Build',
    executable: executableRel,
    resources: resourcesRel,
  }) + '\n';
  writeFileSync(join(versionDir, 'version.json'), versionJson);
  const originalJson = JSON.stringify({
    protocol: 1,
    executable: '/Applications/Cindy.app/Contents/MacOS/Cindy',
    resources: '/Applications/Cindy.app/Contents/Resources',
    appPath: '/Applications/Cindy.app/Contents/Resources/app.asar',
    profile: { userData: source, appName: 'Cindy', region: 'global', passive: false },
  }) + '\n';
  writeFileSync(join(source, 'cindy-versions', 'original.json'), originalJson);
  return { versionDir, runtimeDir, frameworks, executablePath, versionJson, originalJson };
}

const retiredBarrier = {
  assertCurrent() {},
  writers: async () => ({ complete: true, pids: [] as number[] }),
  observedTreeExited: async () => false,
  assertRebootWindowCovered() {},
  transports: async () => ({
    telegram: 'closed' as const,
    discord: 'closed' as const,
    feishu: 'closed' as const,
  }),
};

async function runSameDirCutover(
  source: string,
  drizzle: string,
  platform: 'darwin' | 'win32',
  boot1: string,
  boot2: string,
) {
  const witness = openRebootWitness(source);
  try {
    const preflight = await prepareRetirementCutover({
      target: source,
      barrier: retiredBarrier,
      witness,
      readBoot: async () => ({ machine: MACHINE, boot: boot1 }),
    });
    await assert.rejects(preflight.verifyRetirement(source), { code: 'WRITER_RESTART_REQUIRED' });
    const witnessAfterPreflight = witness.read();
    assert.ok(witnessAfterPreflight);
    assert.equal(witnessAfterPreflight.boot, boot1);

    const afterReboot = await prepareRetirementCutover({
      target: source,
      barrier: retiredBarrier,
      witness,
      readBoot: async () => ({ machine: MACHINE, boot: boot2 }),
    });
    const adopted = await admitHostProfile(source, drizzle, afterReboot);
    try {
      assert.equal(isHostProfileAdopted(source), true);
      assert.equal(adopted.admission?.profile, source);
      const shutdownFingerprint = await afterReboot.rememberShutdown();

      const cleanReopen = await prepareRetirementCutover({
        target: source,
        barrier: retiredBarrier,
        witness,
        readBoot: async () => ({ machine: MACHINE, boot: boot2 }),
        cleanRestart: fp => fp === shutdownFingerprint,
      });
      await cleanReopen.verifyRetirement(source);
      return { platform, shutdownFingerprint };
    } finally {
      adopted.release();
    }
  } finally {
    witness.close();
  }
}

test('selected custom version resets selection to original, preserves bundle files with nested symlinks, completes Host cutover, and blocks Host-less legacy launch', async t => {
  if (process.platform === 'linux') return;
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const f = createFixture(t, platform);
  const versionId = randomUUID();
  const seeded = seedCustomVersionBundle(f.source, versionId);
  writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), JSON.stringify({ id: versionId }) + '\n');
  mkdirSync(join(f.source, 'cindy-versions', 'launches'), { recursive: true, mode: 0o700 });
  const completedLaunch = join(f.source, 'cindy-versions', 'launches', `${randomUUID()}.json`);
  writeFileSync(completedLaunch, JSON.stringify({ state: 'ready', parentPid: 999_999 }) + '\n');

  assert.equal(inspectCustomVersionHandoverState(f.source, platform), 'reset-selection');
  assert.equal(await managedRoute(f.install), 'retire');
  assert.equal(existsSync(join(f.source, 'handover-reboot.sqlite')), false);

  assert.equal(prepareCustomVersionForHandover(f.source, platform), true);
  assert.deepEqual(JSON.parse(readFileSync(join(f.source, 'cindy-versions', 'selected.json'), 'utf8')), {
    id: 'original',
  });
  assert.equal(readFileSync(join(seeded.versionDir, 'version.json'), 'utf8'), seeded.versionJson);
  assert.equal(readFileSync(join(f.source, 'cindy-versions', 'original.json'), 'utf8'), seeded.originalJson);
  if (process.platform !== 'win32') {
    assert.equal(readlinkSync(join(seeded.frameworks, 'Current')), 'A');
  }

  const boot1 = bootId(platform);
  const boot2 = bootId(platform);
  await retireDesktopTransports(
    f.source,
    () => ({ dataOwnerId: 'owner-1', generation: 1 }),
    () => true,
    async () => {},
    undefined,
    true,
  );
  assert.equal(existsSync(join(f.source, 'handover-reboot.sqlite')), true);
  assert.equal(await managedRoute(f.install), 'coordinate');

  await runSameDirCutover(f.source, f.drizzle, platform, boot1, boot2);

  assert.deepEqual(JSON.parse(readFileSync(join(f.source, 'cindy-versions', 'selected.json'), 'utf8')), {
    id: 'original',
  });
  assert.equal(existsSync(seeded.executablePath), false);
  assert.equal(existsSync(seeded.executablePath + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX), true);
  assert.equal(readFileSync(join(seeded.versionDir, 'version.json'), 'utf8'), seeded.versionJson);
  assert.equal(readFileSync(join(seeded.frameworks, 'A', 'ElectronFramework'), 'utf8'), 'binary-fixture');
  if (process.platform !== 'win32') {
    assert.equal(readlinkSync(join(seeded.frameworks, 'Current')), 'A');
  }
  assert.throws(() => enterLegacyWriter(f.source), { code: 'HOST_PROFILE_ADOPTED' });
});

test('disabling an executable directly inside runtime preserves sharedProfileFingerprint and keeps Host-bundled versions intact after adoption', async t => {
  if (process.platform === 'linux') return;
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const f = createFixture(t, platform);
  const directOldId = randomUUID();
  const hostBundledId = randomUUID();
  const directOld = seedCustomVersionBundle(f.source, directOldId, { directRuntimeExecutable: true });
  const hostBundled = seedCustomVersionBundle(f.source, hostBundledId, { withHost: true });

  const fingerprintBeforeDisable = await sharedProfileFingerprint(f.source);
  const directDisable = disableHostlessCustomVersions(f.source, platform);
  assert.deepEqual(directDisable.disabled, [directOldId]);
  assert.deepEqual(directDisable.keptWithHost, [hostBundledId]);
  assert.equal(existsSync(directOld.executablePath), false);
  assert.equal(existsSync(directOld.executablePath + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX), true);
  assert.equal(existsSync(hostBundled.executablePath), true);
  assert.equal(await sharedProfileFingerprint(f.source), fingerprintBeforeDisable);

  const f2 = createFixture(t, platform);
  const hostlessId = randomUUID();
  const bundledId = randomUUID();
  const hostless = seedCustomVersionBundle(f2.source, hostlessId, { directRuntimeExecutable: true });
  const bundled = seedCustomVersionBundle(f2.source, bundledId, { withHost: true });
  const boot1 = bootId(platform);
  const boot2 = bootId(platform);
  const witness = openRebootWitness(f2.source);
  try {
    const preflight = await prepareRetirementCutover({
      target: f2.source,
      barrier: retiredBarrier,
      witness,
      readBoot: async () => ({ machine: MACHINE, boot: boot1 }),
    });
    await assert.rejects(preflight.verifyRetirement(f2.source), { code: 'WRITER_RESTART_REQUIRED' });
    assert.equal(existsSync(hostless.executablePath), true);
    assert.equal(existsSync(hostless.executablePath + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX), false);

    const afterReboot = await prepareRetirementCutover({
      target: f2.source,
      barrier: retiredBarrier,
      witness,
      readBoot: async () => ({ machine: MACHINE, boot: boot2 }),
    });
    const adopted = await admitHostProfile(f2.source, f2.drizzle, afterReboot);
    try {
      assert.equal(existsSync(hostless.executablePath), false);
      assert.equal(existsSync(hostless.executablePath + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX), true);
      assert.equal(existsSync(bundled.executablePath), true);
      assert.equal(existsSync(bundled.executablePath + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX), false);
      const shutdownFp = await afterReboot.rememberShutdown();
      const reopen = await prepareRetirementCutover({
        target: f2.source,
        barrier: retiredBarrier,
        witness,
        readBoot: async () => ({ machine: MACHINE, boot: boot2 }),
        cleanRestart: fp => fp === shutdownFp,
      });
      await reopen.verifyRetirement(f2.source);
    } finally {
      adopted.release();
    }
  } finally {
    witness.close();
  }
});

test('old versions directory without selected.json and selected missing version both cut over cleanly while preserving files', async t => {
  if (process.platform === 'linux') return;
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';

  const oldOnly = createFixture(t, platform);
  const oldId = randomUUID();
  const oldSeeded = seedCustomVersionBundle(oldOnly.source, oldId);
  assert.equal(inspectCustomVersionHandoverState(oldOnly.source, platform), 'allow');
  assert.equal(await managedRoute(oldOnly.install), 'retire');
  assert.equal(prepareCustomVersionForHandover(oldOnly.source, platform), true);
  assert.equal(existsSync(join(oldOnly.source, 'cindy-versions', 'selected.json')), false);
  await runSameDirCutover(oldOnly.source, oldOnly.drizzle, platform, bootId(platform), bootId(platform));
  assert.equal(readFileSync(join(oldSeeded.versionDir, 'version.json'), 'utf8'), oldSeeded.versionJson);

  const missingTarget = createFixture(t, platform);
  mkdirSync(join(missingTarget.source, 'cindy-versions'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(missingTarget.source, 'cindy-versions', 'selected.json'),
    JSON.stringify({ id: randomUUID() }) + '\n',
  );
  assert.equal(inspectCustomVersionHandoverState(missingTarget.source, platform), 'reset-selection');
  assert.equal(await managedRoute(missingTarget.install), 'retire');
  assert.equal(prepareCustomVersionForHandover(missingTarget.source, platform), true);
  assert.deepEqual(JSON.parse(readFileSync(join(missingTarget.source, 'cindy-versions', 'selected.json'), 'utf8')), {
    id: 'original',
  });
  await runSameDirCutover(missingTarget.source, missingTarget.drizzle, platform, bootId(platform), bootId(platform));
});

test('power cut mid-handover with custom versions resumes cleanly on reopen before preflight, after preflight witness, and after adoption crash', async t => {
  if (process.platform === 'linux') return;
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const f = createFixture(t, platform);
  const versionId = randomUUID();
  const seeded = seedCustomVersionBundle(f.source, versionId);
  writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), JSON.stringify({ id: versionId }) + '\n');

  assert.equal(prepareCustomVersionForHandover(f.source, platform), true);
  const boot1 = bootId(platform);
  const boot2 = bootId(platform);
  const boot3 = bootId(platform);
  await retireDesktopTransports(
    f.source,
    () => ({ dataOwnerId: 'owner-crash', generation: 2 }),
    () => true,
    async () => {},
    undefined,
    true,
  );

  assert.equal(await managedRoute(f.install), 'coordinate');
  const witness = openRebootWitness(f.source);
  try {
    const preflight = await prepareRetirementCutover({
      target: f.source,
      barrier: retiredBarrier,
      witness,
      readBoot: async () => ({ machine: MACHINE, boot: boot1 }),
    });
    await assert.rejects(preflight.verifyRetirement(f.source), { code: 'WRITER_RESTART_REQUIRED' });
    const savedWitness = witness.read();
    assert.ok(savedWitness);

    assert.equal(await managedRoute(f.install), 'coordinate');
    const sameBootRetry = await prepareRetirementCutover({
      target: f.source,
      barrier: retiredBarrier,
      witness,
      readBoot: async () => ({ machine: MACHINE, boot: boot1 }),
    });
    await assert.rejects(sameBootRetry.verifyRetirement(f.source), { code: 'WRITER_RESTART_REQUIRED' });
    assert.equal(witness.read()?.fingerprint, savedWitness.fingerprint);

    const afterReboot = await prepareRetirementCutover({
      target: f.source,
      barrier: retiredBarrier,
      witness,
      readBoot: async () => ({ machine: MACHINE, boot: boot2 }),
    });
    const adopted = await admitHostProfile(f.source, f.drizzle, afterReboot);
    try {
      assert.equal(isHostProfileAdopted(f.source), true);
    } finally {
      adopted.release();
    }

    const crashRecoveryBeforeReboot = await prepareRetirementCutover({
      target: f.source,
      barrier: retiredBarrier,
      witness,
      readBoot: async () => ({ machine: MACHINE, boot: boot2 }),
      cleanRestart: () => false,
    });
    await assert.rejects(crashRecoveryBeforeReboot.verifyRetirement(f.source), { code: 'WRITER_RESTART_REQUIRED' });

    const crashRecoveryAfterReboot = await prepareRetirementCutover({
      target: f.source,
      barrier: retiredBarrier,
      witness,
      readBoot: async () => ({ machine: MACHINE, boot: boot3 }),
      cleanRestart: () => false,
    });
    await crashRecoveryAfterReboot.verifyRetirement(f.source);
    assert.equal(readFileSync(join(seeded.versionDir, 'version.json'), 'utf8'), seeded.versionJson);
  } finally {
    witness.close();
  }
});

test('Linux profile import preserves cindy-versions untouched in source without copying nested bundles to target', {
  skip: process.platform !== 'linux',
}, async t => {
  const f = createFixture(t, 'linux');
  const versionId = randomUUID();
  const seeded = seedCustomVersionBundle(f.source, versionId);
  writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), JSON.stringify({ id: versionId }) + '\n');
  mkdirSync(f.target, { recursive: true, mode: 0o700 });

  assert.equal(prepareCustomVersionForHandover(f.source, 'linux'), true);
  const imported = await importLinuxProfileOnce(f.source, f.target, () => {});
  imported.finish();
  assert.equal(existsSync(join(f.target, 'settings.json')), true);
  assert.equal(existsSync(join(f.target, 'cindy-versions')), false);
  assert.equal(existsSync(join(f.source, 'cindy-versions', 'versions', versionId, 'version.json')), true);
  assert.equal(readlinkSync(join(seeded.frameworks, 'Current')), 'A');
  assert.deepEqual(JSON.parse(readFileSync(join(f.source, 'cindy-versions', 'selected.json'), 'utf8')), {
    id: 'original',
  });
});

test('retirement coordinator still rejects tampered symlinks and hardlinks inside cindy-versions', {
  skip: process.platform === 'win32',
}, async t => {
  const cases: Array<{ name: string; tamper: (root: string) => void }> = [
    {
      name: 'symlinked cindy-versions root',
      tamper: root => {
        const outside = mkdtempSync(join(tmpdir(), 'cindy-outside-'));
        t.after(() => rmSync(outside, { recursive: true, force: true }));
        symlinkSync(outside, join(root, 'cindy-versions'));
      },
    },
    {
      name: 'symlinked versions directory',
      tamper: root => {
        const outside = mkdtempSync(join(tmpdir(), 'cindy-outside-'));
        t.after(() => rmSync(outside, { recursive: true, force: true }));
        mkdirSync(join(root, 'cindy-versions'), { recursive: true });
        symlinkSync(outside, join(root, 'cindy-versions', 'versions'));
      },
    },
    {
      name: 'symlinked runtime inside version directory',
      tamper: root => {
        const outside = mkdtempSync(join(tmpdir(), 'cindy-outside-'));
        t.after(() => rmSync(outside, { recursive: true, force: true }));
        const vdir = join(root, 'cindy-versions', 'versions', randomUUID());
        mkdirSync(vdir, { recursive: true });
        symlinkSync(outside, join(vdir, 'runtime'));
      },
    },
    {
      name: 'hardlinked selected.json',
      tamper: root => {
        mkdirSync(join(root, 'cindy-versions'), { recursive: true });
        const decoy = join(root, 'decoy.json');
        writeFileSync(decoy, '{"id":"original"}\n');
        linkSync(decoy, join(root, 'cindy-versions', 'selected.json'));
      },
    },
    {
      name: 'hardlinked launches record',
      tamper: root => {
        mkdirSync(join(root, 'cindy-versions', 'launches'), { recursive: true });
        const decoy = join(root, 'decoy-launch.json');
        writeFileSync(decoy, '{}');
        linkSync(decoy, join(root, 'cindy-versions', 'launches', `${randomUUID()}.json`));
      },
    },
    {
      name: 'hardlinked pending.json',
      tamper: root => {
        mkdirSync(join(root, 'cindy-versions'), { recursive: true });
        const decoy = join(root, 'decoy-pending.json');
        writeFileSync(decoy, '{}');
        linkSync(decoy, join(root, 'cindy-versions', 'pending.json'));
      },
    },
  ];

  for (const scenario of cases) {
    const f = createFixture(t, 'darwin');
    scenario.tamper(f.source);
    assert.equal(inspectCustomVersionHandoverState(f.source, 'darwin'), 'refuse', scenario.name);
    const witness = openRebootWitness(f.source);
    try {
      const cutover = await prepareRetirementCutover({
        target: f.source,
        barrier: retiredBarrier,
        witness,
        readBoot: async () => ({ machine: MACHINE, boot: bootId('darwin') }),
      });
      await assert.rejects(cutover.verifyRetirement(f.source), { code: 'HANDOVER_UNVERIFIED' }, scenario.name);
    } finally {
      witness.close();
    }
  }
  assert.equal(lstatSync(tmpdir()).isDirectory(), true);
});

test('standalone Host attach on an unadopted profile leaves hostless custom version executables untouched', async t => {
  const f = createFixture(t);
  const versionId = randomUUID();
  const seeded = seedCustomVersionBundle(f.source, versionId, { directRuntimeExecutable: true });
  writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), JSON.stringify({ id: versionId }) + '\n');

  const occupancy = await admitHostProfile(f.source, f.drizzle);
  try {
    assert.equal(occupancy.admission, null);
    assert.notEqual(occupancy.attachedAdmission, null);
    assert.equal(existsSync(seeded.executablePath), true);
    assert.equal(existsSync(seeded.executablePath + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX), false);
    assert.deepEqual(JSON.parse(readFileSync(join(f.source, 'cindy-versions', 'selected.json'), 'utf8')), { id: versionId });
  } finally {
    occupancy.release();
  }
});
