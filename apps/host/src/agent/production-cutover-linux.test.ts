import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { linuxCutoverPaths, publishLinuxRetirement } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { prepareBuiltInSkills } from '../../../desktop/src/main/maker-host/built-in-skills.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { admitHostProfile } from './handover-admission.js';
import { openLinuxCutover } from './linux-production-cutover.js';
import { importLinuxProfileOnce, snapshotLinuxImportEntry } from './linux-profile-import.js';
import { readManagedSkillLinks } from './managedSkillLinksCore.js';

const BUNDLED_SYSTEM_SKILLS = fileURLToPath(new URL('../../../desktop/resources/system-skills', import.meta.url));

test('only the released log pointer is omitted from the independent Host copy', {
  skip: process.platform !== 'linux',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'source-profile-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const target = join(root, 'target');
  const logs = join(source, 'logs');
  await mkdir(logs, { recursive: true });
  await mkdir(target);
  const main = 'main-2026-12-13.log';
  const pointer = join(logs, 'current.log');
  await writeFile(join(logs, main), 'released log');
  await writeFile(join(source, 'settings.json'), 'settings');
  const copy = () => importLinuxProfileOnce(source, target, () => {});
  for (const bad of ['../settings.json', join(logs, main), '/dev/null', 'main-2026-02-30.log', 'missing']) {
    await symlink(bad, pointer);
    await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
    assert.equal(await readlink(pointer), bad);
    await rm(pointer);
  }
  const dir = 'main-2026-12-12.log';
  await mkdir(join(logs, dir));
  await symlink(dir, pointer);
  await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
  await rm(pointer);
  await rm(join(logs, dir), { recursive: true });
  await symlink(main, pointer);
  await mkdir(join(source, 'nested', 'logs'), { recursive: true });
  const other = join(source, 'nested', 'logs', 'current.log');
  await symlink(main, other);
  await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
  await rm(other);
  const instance = join(source, '.dev-instances');
  await mkdir(instance);
  const registered = join(instance, '1.json');
  await symlink(main, registered);
  await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
  await rm(registered);
  const socket = join(source, 'SingletonSocket');
  await symlink('/tmp/not-a-socket', socket);
  await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
  await rm(socket);
  const name = 'cindy-local-v1.db';
  const file = join(source, name);
  const writer = spawnSync(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(body); INSERT INTO messages VALUES ('committed')");
    process.kill(process.pid, 'SIGKILL');
  `, file], { timeout: 5000 });
  assert.equal(writer.signal, 'SIGKILL');
  const original = await Promise.all([file, file + '-wal', file + '-shm'].map(path => readFile(path)));
  assert.ok(original[1].length > 0);
  await copy();
  await copy();
  const imported = new DatabaseSync(join(target, name), { readOnly: true });
  try { assert.equal(imported.prepare('SELECT body FROM messages').get()?.body, 'committed'); }
  finally { imported.close(); }
  assert.deepEqual(await Promise.all([file, file + '-wal', file + '-shm'].map(path => readFile(path))), original);
  assert.equal(await readlink(pointer), main);
  await assert.rejects(lstat(join(target, 'logs', 'current.log')), { code: 'ENOENT' });
  assert.equal(await readFile(join(target, 'logs', main), 'utf8'), 'released log');
  assert.equal(await readFile(join(target, 'settings.json'), 'utf8'), 'settings');
});

for (const region of ['cn', 'global'] as const) {
  test(`snapshot omits managed built-in skill links while keeping digest parity and rejecting untrusted links (${region})`, {
    skip: process.platform === 'win32',
  }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), `linux-import-skills-${region}-`)));
    t.after(() => rm(root, { recursive: true, force: true }));
    const appData = join(root, 'app-data');
    const home = join(root, 'home');
    const paths = linuxCutoverPaths(appData, region);
    await mkdir(paths.source, { recursive: true, mode: 0o700 });
    await mkdir(home, { recursive: true, mode: 0o700 });
    configureAppDataDir(appData);
    const prepared = await prepareBuiltInSkills({
      bundledRoot: BUNDLED_SYSTEM_SKILLS,
      userDataDir: paths.source,
      appDataDir: appData,
      homeDir: home,
    });
    assert.ok(prepared.descriptors.length > 0);
    const managedLinks = await readManagedSkillLinks(paths.source, appData);
    const anchorDirectory = (_fd: number, directory: string) => directory;
    const stage = join(root, 'stage');
    await mkdir(stage, { mode: 0o700 });

    const dirs = region === 'cn' ? ['shared-system-skills', 'managed-agent-skills'] : ['managed-agent-skills'];
    for (const dirName of dirs) {
      const copyDigest = await snapshotLinuxImportEntry(
        join(paths.source, dirName),
        join(stage, dirName),
        () => {},
        { managedLinks, anchorDirectory },
      );
      assert.equal(typeof copyDigest, 'string');
      const verifyDigest = await snapshotLinuxImportEntry(
        join(stage, dirName),
        undefined,
        () => {},
        { anchorDirectory },
      );
      assert.equal(verifyDigest, copyDigest);
    }

    const stagedSkillsDir = join(stage, 'managed-agent-skills', 'cindy', 'skills');
    assert.deepEqual(await readdir(stagedSkillsDir), []);
    for (const descriptor of prepared.descriptors) {
      assert.ok((await lstat(descriptor.nativeClaudePath)).isSymbolicLink());
    }
    if (region === 'cn') {
      assert.ok((await lstat(join(paths.source, 'shared-system-skills', '.active'))).isSymbolicLink());
      await assert.rejects(lstat(join(stage, 'shared-system-skills', '.active')), { code: 'ENOENT' });
    }

    const skillsDir = join(paths.source, 'managed-agent-skills', 'cindy', 'skills');
    const firstSkill = prepared.descriptors[0]!;
    const originalTarget = await readlink(firstSkill.nativeClaudePath);
    const unknownLink = join(skillsDir, 'not-a-built-in');
    await symlink(originalTarget, unknownLink);
    await assert.rejects(
      snapshotLinuxImportEntry(join(paths.source, 'managed-agent-skills'), undefined, () => {}, { managedLinks, anchorDirectory }),
      { code: 'HANDOVER_UNVERIFIED' },
    );
    await rm(unknownLink);

    const decoy = join(root, 'decoy');
    await mkdir(decoy);
    await writeFile(join(decoy, 'SKILL.md'), 'decoy');
    await rm(firstSkill.nativeClaudePath);
    await symlink(decoy, firstSkill.nativeClaudePath);
    await assert.rejects(
      snapshotLinuxImportEntry(join(paths.source, 'managed-agent-skills'), undefined, () => {}, { managedLinks, anchorDirectory }),
      { code: 'HANDOVER_UNVERIFIED' },
    );
    const resolvedSkillDir = await realpath(originalTarget);
    await rm(firstSkill.nativeClaudePath);
    await symlink(resolvedSkillDir, firstSkill.nativeClaudePath);
    await assert.rejects(
      snapshotLinuxImportEntry(join(paths.source, 'managed-agent-skills'), undefined, () => {}, { managedLinks, anchorDirectory }),
      { code: 'HANDOVER_UNVERIFIED' },
    );
    await rm(firstSkill.nativeClaudePath);
    await symlink(originalTarget, firstSkill.nativeClaudePath);

    const activeBundleDir = await realpath(join(appData, 'Cindy', 'shared-system-skills', '.active'));
    await rename(activeBundleDir, `${activeBundleDir}.gone`);
    await assert.rejects(
      snapshotLinuxImportEntry(join(paths.source, 'managed-agent-skills'), undefined, () => {}, { managedLinks, anchorDirectory }),
      { code: 'HANDOVER_UNVERIFIED' },
    );
    await rename(`${activeBundleDir}.gone`, activeBundleDir);

    const escapeLink = join(paths.source, 'managed-agent-skills', 'escape');
    await symlink(root, escapeLink);
    await assert.rejects(
      snapshotLinuxImportEntry(join(paths.source, 'managed-agent-skills'), undefined, () => {}, { managedLinks, anchorDirectory }),
      { code: 'HANDOVER_UNVERIFIED' },
    );
    await rm(escapeLink);

    const parked = `${skillsDir}.parked`;
    await rename(skillsDir, parked);
    await symlink(parked, skillsDir);
    await assert.rejects(
      snapshotLinuxImportEntry(join(paths.source, 'managed-agent-skills'), undefined, () => {}, { managedLinks, anchorDirectory }),
      { code: 'HANDOVER_UNVERIFIED' },
    );
    await rm(skillsDir);
    await rename(parked, skillsDir);

    if (region === 'cn') {
      const activePath = join(paths.source, 'shared-system-skills', '.active');
      const stray = join(paths.source, 'shared-system-skills', '.active.next-stray');
      await symlink(await readlink(activePath), stray);
      await assert.rejects(
        snapshotLinuxImportEntry(join(paths.source, 'shared-system-skills'), undefined, () => {}, { managedLinks, anchorDirectory }),
        { code: 'HANDOVER_UNVERIFIED' },
      );
      await rm(stray);
    } else {
      const spoofedDir = join(paths.source, 'shared-system-skills');
      await mkdir(spoofedDir);
      await symlink(await realpath(join(appData, 'Cindy', 'shared-system-skills', '.active')), join(spoofedDir, '.active'));
      await assert.rejects(
        snapshotLinuxImportEntry(spoofedDir, undefined, () => {}, { managedLinks, anchorDirectory }),
        { code: 'HANDOVER_UNVERIFIED' },
      );
      await rm(spoofedDir, { recursive: true });
    }

    const logsDir = join(paths.source, 'logs');
    await mkdir(logsDir);
    await symlink(originalTarget, join(logsDir, firstSkill.name));
    await assert.rejects(
      snapshotLinuxImportEntry(logsDir, undefined, () => {}, { sourceLogRoot: true, managedLinks, anchorDirectory }),
      { code: 'HANDOVER_UNVERIFIED' },
    );
  });

  test(`Linux cutover imports a profile containing prepared built-in skill links and rebuilds them on target (${region})`, {
    skip: process.platform !== 'linux' || process.getuid?.() === 0,
  }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), `linux-cutover-skills-${region}-`)));
    const appData = join(root, 'app-data');
    const home = join(root, 'home');
    const drizzle = join(root, 'drizzle');
    const paths = linuxCutoverPaths(appData, region);
    const registry = join(paths.source, '.dev-instances');
    t.after(async () => {
      await chmod(registry, 0o700).catch(() => {});
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(appData, { mode: 0o700 });
    await mkdir(paths.source, { mode: 0o700 });
    await mkdir(registry, { mode: 0o700 });
    await mkdir(home, { mode: 0o700 });
    await mkdir(drizzle, { mode: 0o700 });
    await writeFile(join(drizzle, '0000_test.sql'), 'SELECT 1');
    await writeFile(join(paths.source, 'settings.json'), JSON.stringify({ region }));
    const previousAppDataEnv = process.env.CINDY_HOST_APP_DATA_DIR;
    const previousRegionEnv = process.env.CINDY_HOST_REGION;
    process.env.CINDY_HOST_APP_DATA_DIR = appData;
    process.env.CINDY_HOST_REGION = region;
    t.after(() => {
      if (previousAppDataEnv === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previousAppDataEnv;
      if (previousRegionEnv === undefined) delete process.env.CINDY_HOST_REGION;
      else process.env.CINDY_HOST_REGION = previousRegionEnv;
    });
    configureAppDataDir(appData);

    const prepared = await prepareBuiltInSkills({
      bundledRoot: BUNDLED_SYSTEM_SKILLS,
      userDataDir: paths.source,
      appDataDir: appData,
      homeDir: home,
    });
    assert.ok(prepared.descriptors.length > 0);
    publishLinuxRetirement(paths, paths.source, 'linux:01234567-89ab-4cde-8123-0123456789ab', 'local-v1', 1);
    const startNs = (await stat(registry, { bigint: true })).mtimeNs + 1n;
    const cutover = await openLinuxCutover(paths, async () => ({ startNs, boot: 'linux:after-reboot' }));
    try {
      const host = await admitHostProfile(paths.target, drizzle, cutover.cutover);
      try {
        host.admission!.assertCurrent();
        assert.deepEqual(JSON.parse(await readFile(join(paths.target, 'settings.json'), 'utf8')), { region });
        assert.deepEqual(await readdir(join(paths.target, 'managed-agent-skills', 'cindy', 'skills')), []);
        if (region === 'cn') {
          await assert.rejects(lstat(join(paths.target, 'shared-system-skills', '.active')), { code: 'ENOENT' });
        }
        const rebuilt = await prepareBuiltInSkills({
          bundledRoot: BUNDLED_SYSTEM_SKILLS,
          userDataDir: paths.target,
          appDataDir: appData,
          homeDir: home,
        });
        assert.equal(rebuilt.descriptors.length, prepared.descriptors.length);
        for (const descriptor of rebuilt.descriptors) {
          assert.ok((await lstat(descriptor.nativeClaudePath)).isSymbolicLink());
        }
        host.admission!.assertCurrent();
      } finally { host.release(); }
    } finally { cutover.release(); }
  });
}
