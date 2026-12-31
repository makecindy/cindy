import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { constants, existsSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { linuxCutoverPaths, publishLinuxRetirement } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { prepareBuiltInSkills } from '../../../desktop/src/main/maker-host/built-in-skills.js';
import { prepareCodexGlobalPluginsBridge } from '../../../desktop/src/main/maker-host/codex-global-plugins.js';
import { prepareCodexGlobalSkillsLinks } from '../../../desktop/src/main/maker-host/codex-global-skills.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { admitHostProfile } from './handover-admission.js';
import { openLinuxCutover } from './linux-production-cutover.js';
import { importLinuxProfileOnce, snapshotLinuxImportEntry, verifyStaleChromiumSingleton } from './linux-profile-import.js';
import { readManagedCodexLinks } from './managedCodexLinksCore.js';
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

const supportsPosixDirFd = Boolean(constants.O_DIRECTORY && constants.O_NOFOLLOW);

test('snapshotLinuxImportEntry copies allowed user, plugin-skill, and codex skill/plugin links, rewrites targets safely, skips auth, and rejects tampering', {
  skip: !supportsPosixDirFd,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'linux-import-profile-links-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const appData = join(root, 'app-data');
  const source = join(appData, 'CindyGlobal');
  const targetProfile = join(appData, 'CindyHost', 'global');
  const outside = join(root, 'outside-workspace');
  const localLib = join(root, 'lib', 'pkg');
  const aliasToSource = join(root, 'my-cindy');
  const owner = join(source, 'owners', 'owner-a');
  const anchorDirectory = (_fd: number, directory: string) => directory;

  const writeAt = async (file: string, content = 'content') => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  const linkAt = async (file: string, target: string) => {
    await mkdir(dirname(file), { recursive: true });
    await symlink(target, file);
  };

  await writeAt(join(home, '.codex', 'auth.json'), '{"token":"ok"}');
  await writeAt(join(home, '.codex', 'skills', 'user-codex', 'SKILL.md'), '# user codex skill\n');
  await writeAt(join(home, '.agents', 'skills', 'user-agent', 'SKILL.md'), '# user agent skill\n');
  await writeAt(join(home, '.codex', 'plugins', 'cache', 'direct-market', 'demo-plugin', '.codex-plugin', 'plugin.json'), '{"name":"demo-plugin"}');
  await writeAt(join(home, '.codex', 'plugins', 'cache', 'overlay-market', 'routed-plugin', '.codex-plugin', 'plugin.json'), '{"name":"routed-plugin"}');
  await writeAt(join(home, '.codex', 'plugins', 'cache', 'overlay-market', 'routed-plugin', 'skills', 'routed-skill', 'SKILL.md'), '---\nname: routed-skill\ndescription: demo\n---\nbody\n');
  await writeAt(join(home, '.codex', 'plugins', 'cache', 'overlay-market', 'sibling-plugin', '.codex-plugin', 'plugin.json'), '{"name":"sibling-plugin"}');
  const sharedLearnSkill = join(appData, 'Cindy', 'shared-system-skills', '.versions', 'v108-abc', 'learn', 'SKILL.md');
  await writeAt(sharedLearnSkill, '# builtin learn skill\n');
  await writeAt(join(outside, 'README.md'), 'external workspace file');
  await writeAt(join(outside, 'data.txt'), 'external-data');
  await mkdir(join(outside, 'sub'), { recursive: true });
  await writeAt(join(localLib, 'index.js'), 'module.exports = "local-pkg";\n');
  await mkdir(targetProfile, { recursive: true });
  await symlink(source, aliasToSource);

  const nodeModulesDir = join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules');
  await writeAt(join(nodeModulesDir, 'tool', 'cli.js'), 'cli');
  await linkAt(join(nodeModulesDir, '.bin', 'tool'), join('..', 'tool', 'cli.js'));
  await linkAt(join(nodeModulesDir, 'local-pkg'), relative(nodeModulesDir, localLib));
  await linkAt(join(nodeModulesDir, 'removed'), join(outside, 'gone', 'pkg'));
  await linkAt(join(nodeModulesDir, 'internal-gone'), join(source, 'owners', 'owner-a', 'dialogues', 'gone', 'pkg'));
  await linkAt(join(nodeModulesDir, 'sibling-prefix'), source + '-other/pkg');
  await linkAt(join(nodeModulesDir, 'dotdot-escape'), `${join(source, 'owners')}/../../outside-workspace/README.md`);
  await linkAt(join(owner, 'bots', 'bot-a', 'workspace'), outside);
  await writeAt(join(owner, 'bots', 'bot-b', 'workspace', 'app.py'), 'print(1)');
  await writeAt(join(owner, 'bots', 'bot-b', 'workspace', 'data.txt'), 'internal-wrong-data');
  await linkAt(join(owner, 'bots', 'bot-b', 'workspace', 'through'), join(outside, 'sub'));
  await linkAt(join(owner, 'bots', 'bot-b', 'workspace', '.venv', 'bin', 'python3'), '/usr/bin/python3');
  await linkAt(join(owner, 'bots', 'bot-b', 'workspace', '.venv', 'bin', 'python'), 'python3');
  await linkAt(join(owner, 'bots', 'bot-c', 'workspace'), join(source, 'owners', 'owner-a', 'bots', 'bot-b', 'workspace'));
  await linkAt(join(owner, 'bots', 'bot-c', 'skills', 's1', 'through-data.txt'), `${join(source, 'owners', 'owner-a', 'bots', 'bot-b', 'workspace', 'through')}/../data.txt`);
  await linkAt(join(owner, 'bots', 'bot-c', 'skills', 's1', 'via-alias.py'), join(aliasToSource, 'owners', 'owner-a', 'bots', 'bot-b', 'workspace', 'app.py'));
  await linkAt(join(owner, 'bots', 'bot-c', 'skills', 's1', 'rel-loopback.py'), '../../../../../../../CindyGlobal/owners/owner-a/bots/bot-b/workspace/app.py');

  const approvedSkillDir = join(owner, 'ghost-install-state', 'skill-snapshots', 'helper', 'rev-1', 'skills', 'guide');
  const approvedSkillMd = join(approvedSkillDir, 'SKILL.md');
  await writeAt(approvedSkillMd, '# plugin guide skill\n');
  await linkAt(join(owner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide'), approvedSkillDir);

  const codexHome = join(source, 'codex-home');
  await linkAt(join(codexHome, 'auth.json'), join(home, '.codex', 'auth.json'));
  const skillsPrepared = await prepareCodexGlobalSkillsLinks(codexHome, {
    homeDir: home,
    appDataDir: appData,
    managedSkills: [
      { claudeCommandName: 'learn', path: sharedLearnSkill },
      { claudeCommandName: 'helper--guide', path: approvedSkillMd },
    ],
  });
  assert.ok(skillsPrepared.sources.length >= 4);
  const pluginsPrepared = await prepareCodexGlobalPluginsBridge(codexHome, {
    homeDir: home,
    capabilityRouting: {
      overrides: [
        {
          capabilityId: 'routed-skill',
          source: {
            kind: 'harness-plugin',
            harness: 'codex',
            surface: 'skill',
            id: 'routed-skill',
            containerId: 'routed-plugin@overlay-market',
            artifactId: 'routed-skill',
          },
          invocation: 'explicit-only',
        },
      ],
    },
  });
  assert.equal(pluginsPrepared.routingFailures.length, 0);
  await writeAt(join(source, 'cindy-versions', 'selected.json'), '{"id":"v1"}');
  await linkAt(join(codexHome, 'tmp', 'ephemeral-link'), '../missing');
  await linkAt(join(codexHome, 'tmp', 'internal-root'), source);
  await linkAt(join(codexHome, 'tmp', 'internal-ws'), join(source, 'owners', 'owner-a', 'bots', 'bot-b', 'workspace'));
  await linkAt(join(codexHome, 'tmp', 'versions-ref'), join(source, 'cindy-versions', 'selected.json'));

  await writeAt(join(source, 'logs', 'main-2026-12-31.log'), 'log line');
  await linkAt(join(source, 'logs', 'current.log'), 'main-2026-12-31.log');
  await linkAt(join(source, 'logs', 'latest'), 'main-2026-12-31.log');
  await linkAt(join(source, 'logs', 'sessions', 'task-1', 'latest'), 'run.log');

  const managedCodexLinks = await readManagedCodexLinks(source, { homeDir: home, appDataDir: appData, env: {} });

  for (const dirName of ['owners', 'codex-home', 'logs'] as const) {
    const srcEntry = join(source, dirName);
    const dstEntry = join(targetProfile, dirName);
    const copyDigest = await snapshotLinuxImportEntry(srcEntry, dstEntry, () => {}, {
      sourceLogRoot: dirName === 'logs',
      profileRoot: source,
      logicalPath: srcEntry,
      rewriteLinkTargets: { from: [source], to: targetProfile, canonicalFrom: source },
      managedCodexLinks: dirName === 'logs' ? undefined : managedCodexLinks,
      anchorDirectory,
    });
    assert.equal(typeof copyDigest, 'string');
    const verifyDigest = await snapshotLinuxImportEntry(dstEntry, undefined, () => {}, {
      profileRoot: targetProfile,
      logicalPath: dstEntry,
      allowPreservedLinks: true,
      anchorDirectory,
    });
    assert.equal(verifyDigest, copyDigest);
  }

  const targetOwner = join(targetProfile, 'owners', 'owner-a');
  const copiedNodeModules = join(targetOwner, 'dialogues', '2026-12-01', 'site', 'node_modules');
  const copiedBin = join(copiedNodeModules, '.bin', 'tool');
  const copiedLocalPkg = join(copiedNodeModules, 'local-pkg');
  const copiedGone = join(copiedNodeModules, 'removed');
  const copiedWorkspace = join(targetOwner, 'bots', 'bot-a', 'workspace');
  const copiedVenv = join(targetOwner, 'bots', 'bot-b', 'workspace', '.venv', 'bin', 'python3');
  assert.ok((await lstat(copiedBin)).isSymbolicLink());
  assert.equal(await readlink(copiedBin), join('..', 'tool', 'cli.js'));
  assert.equal(await readlink(copiedLocalPkg), relative(copiedNodeModules, localLib));
  assert.equal(await readFile(join(copiedLocalPkg, 'index.js'), 'utf8'), 'module.exports = "local-pkg";\n');
  assert.ok((await lstat(copiedGone)).isSymbolicLink());
  assert.equal(await readlink(copiedGone), join(outside, 'gone', 'pkg'));
  assert.equal(await readlink(join(copiedNodeModules, 'internal-gone')), join(targetOwner, 'dialogues', 'gone', 'pkg'));
  assert.equal(await readlink(join(copiedNodeModules, 'sibling-prefix')), source + '-other/pkg');
  assert.equal(await readlink(join(copiedNodeModules, 'dotdot-escape')), `${join(source, 'owners')}/../../outside-workspace/README.md`);
  assert.ok((await lstat(copiedWorkspace)).isSymbolicLink());
  assert.equal(await readlink(copiedWorkspace), outside);
  assert.equal(await readlink(copiedVenv), '/usr/bin/python3');
  assert.equal(await readlink(join(targetOwner, 'bots', 'bot-c', 'workspace')), join(targetOwner, 'bots', 'bot-b', 'workspace'));
  assert.equal(
    await readlink(join(targetOwner, 'bots', 'bot-c', 'skills', 's1', 'through-data.txt')),
    `${join(targetOwner, 'bots', 'bot-b', 'workspace', 'through')}/../data.txt`,
  );
  assert.equal(await readFile(join(targetOwner, 'bots', 'bot-c', 'skills', 's1', 'through-data.txt'), 'utf8'), 'external-data');
  assert.equal(
    await readlink(join(targetOwner, 'bots', 'bot-c', 'skills', 's1', 'via-alias.py')),
    join(targetOwner, 'bots', 'bot-b', 'workspace', 'app.py'),
  );
  assert.equal(await readlink(join(targetProfile, 'codex-home', 'tmp', 'ephemeral-link')), '../missing');
  assert.equal(await readlink(join(targetProfile, 'codex-home', 'tmp', 'internal-root')), targetProfile);
  assert.equal(await readlink(join(targetProfile, 'codex-home', 'tmp', 'internal-ws')), join(targetOwner, 'bots', 'bot-b', 'workspace'));
  assert.equal(await readlink(join(targetProfile, 'codex-home', 'tmp', 'versions-ref')), join(source, 'cindy-versions', 'selected.json'));
  assert.equal(await readlink(join(targetProfile, 'logs', 'latest')), 'main-2026-12-31.log');
  assert.equal(await readlink(join(targetProfile, 'logs', 'sessions', 'task-1', 'latest')), 'run.log');

  await assert.rejects(lstat(join(targetProfile, 'codex-home', 'auth.json')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(targetProfile, 'logs', 'current.log')), { code: 'ENOENT' });

  await rm(source, { recursive: true, force: true });
  assert.equal(await readFile(join(targetOwner, 'bots', 'bot-c', 'skills', 's1', 'via-alias.py'), 'utf8'), 'print(1)');
  assert.equal(await readFile(join(targetOwner, 'bots', 'bot-c', 'skills', 's1', 'rel-loopback.py'), 'utf8'), 'print(1)');
  assert.equal(await readFile(join(targetOwner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide', 'SKILL.md'), 'utf8'), '# plugin guide skill\n');
  assert.equal(await readFile(join(targetProfile, 'codex-home', 'skills', 'xdt-codex', 'user-codex', 'SKILL.md'), 'utf8'), '# user codex skill\n');
  assert.equal(await readFile(join(targetProfile, 'codex-home', 'skills', 'xdt-agents', 'user-agent', 'SKILL.md'), 'utf8'), '# user agent skill\n');
  assert.equal(await readFile(join(targetProfile, 'codex-home', 'skills', 'cindy-learn', 'SKILL.md'), 'utf8'), '# builtin learn skill\n');
  assert.equal(await readFile(join(targetProfile, 'codex-home', 'skills', 'cindy-helper--guide', 'SKILL.md'), 'utf8'), '# plugin guide skill\n');
  assert.equal(await readFile(join(targetProfile, 'codex-home', 'plugins', 'cache', 'direct-market', 'demo-plugin', '.codex-plugin', 'plugin.json'), 'utf8'), '{"name":"demo-plugin"}');
  assert.equal(await readFile(join(targetProfile, 'codex-home', 'plugins', 'cache', 'overlay-market', 'sibling-plugin', '.codex-plugin', 'plugin.json'), 'utf8'), '{"name":"sibling-plugin"}');

  await writeFile(join(outside, 'README.md'), 'mutated external workspace file');
  const ownersVerifyBeforeTamper = await snapshotLinuxImportEntry(join(targetProfile, 'owners'), undefined, () => {}, {
    profileRoot: targetProfile,
    logicalPath: join(targetProfile, 'owners'),
    allowPreservedLinks: true,
    anchorDirectory,
  });
  await rm(copiedBin);
  await symlink('../tool/tampered.js', copiedBin);
  const ownersVerifyAfterTamper = await snapshotLinuxImportEntry(join(targetProfile, 'owners'), undefined, () => {}, {
    profileRoot: targetProfile,
    logicalPath: join(targetProfile, 'owners'),
    allowPreservedLinks: true,
    anchorDirectory,
  });
  assert.notEqual(ownersVerifyAfterTamper, ownersVerifyBeforeTamper);

  await linkAt(join(targetProfile, 'codex-home', 'auth.json'), join(home, '.codex', 'auth.json'));
  await assert.rejects(
    snapshotLinuxImportEntry(join(targetProfile, 'codex-home'), undefined, () => {}, {
      profileRoot: targetProfile,
      logicalPath: join(targetProfile, 'codex-home'),
      allowPreservedLinks: true,
      anchorDirectory,
    }),
    { code: 'HANDOVER_UNVERIFIED' },
  );

  const rejectedLinks: Array<[string, string]> = [
    ['owners/owner-a/settings.json', join(outside, 'README.md')],
    ['owners/owner-a/dialogues/worktree-markers/task.json', join(outside, 'README.md')],
    ['owners/owner-a/bots/bot-a/profile.json', join(outside, 'README.md')],
    ['owners/owner-a/libraries/canvas/.cindy-library/meta.json', join(outside, 'README.md')],
    ['owners/owner-a/bots/bot-a/skills/.cindy-skill-touches-v1/notes', outside],
    ['owners/owner-a/plugin-market/sources/market/.git', outside],
    ['owners/owner-a/ghost-install-state/agent-skills/skills/escaped--guide', outside],
    ['llamacpp-runtime/models/m/model.json', join(outside, 'README.md')],
    ['managed-tools/tools/gh/current.json', join(outside, 'README.md')],
    ['codex-home/auth.json', join(outside, 'README.md')],
    ['codex-home/skills/cindy-escaped', outside],
  ];
  for (const [relLink, linkTarget] of rejectedLinks) {
    const badProfile = join(root, 'bad-' + relLink.replace(/[^a-z0-9]/gi, '_'));
    const topDir = relLink.split('/')[0]!;
    await linkAt(join(badProfile, ...relLink.split('/')), linkTarget);
    const badCodex = await readManagedCodexLinks(badProfile, { homeDir: home, appDataDir: appData, env: {} });
    await assert.rejects(
      snapshotLinuxImportEntry(join(badProfile, topDir), undefined, () => {}, {
        profileRoot: badProfile,
        logicalPath: join(badProfile, topDir),
        managedCodexLinks: badCodex,
        anchorDirectory,
      }),
      { code: 'HANDOVER_UNVERIFIED' },
      relLink,
    );
  }
});

test('snapshotLinuxImportEntry copies user-directory hard links independently, catches mid-copy mutation, and rejects protected hard links', {
  skip: !supportsPosixDirFd,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'linux-import-hardlinks-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'CindyGlobal');
  const target = join(root, 'CindyHost', 'global');
  const pnpmStore = join(root, 'pnpm-store');
  const gitOrigin = join(root, 'git-origin');
  const anchorDirectory = (_fd: number, directory: string) => directory;

  await mkdir(pnpmStore, { recursive: true });
  await mkdir(gitOrigin, { recursive: true });
  await mkdir(target, { recursive: true });

  const storeFile = join(pnpmStore, 'pkg-index.js');
  const gitObject = join(gitOrigin, 'pack-obj');
  await writeFile(storeFile, 'module.exports = "from-pnpm-store";\n');
  await writeFile(gitObject, 'git-object-bytes');

  const dialoguePkg = join(source, 'owners', 'owner-a', 'dialogues', '2026-12-01', 'app', 'node_modules', 'dep', 'index.js');
  const dialogueGitObj = join(source, 'owners', 'owner-a', 'dialogues', '2026-12-01', 'repo', '.git', 'objects', 'ab', 'cd1234');
  const workspaceFile = join(source, 'owners', 'owner-a', 'bots', 'bot-a', 'workspace', 'shared.js');
  await mkdir(dirname(dialoguePkg), { recursive: true });
  await mkdir(dirname(dialogueGitObj), { recursive: true });
  await mkdir(dirname(workspaceFile), { recursive: true });
  await link(storeFile, dialoguePkg);
  await link(gitObject, dialogueGitObj);
  await link(storeFile, workspaceFile);

  const srcOwners = join(source, 'owners');
  const dstOwners = join(target, 'owners');
  const copyDigest = await snapshotLinuxImportEntry(srcOwners, dstOwners, () => {}, {
    profileRoot: source,
    logicalPath: srcOwners,
    anchorDirectory,
  });
  assert.equal(typeof copyDigest, 'string');
  const verifyDigest = await snapshotLinuxImportEntry(dstOwners, undefined, () => {}, {
    profileRoot: target,
    logicalPath: dstOwners,
    allowPreservedLinks: true,
    anchorDirectory,
  });
  assert.equal(verifyDigest, copyDigest);

  const copiedPkg = join(target, 'owners', 'owner-a', 'dialogues', '2026-12-01', 'app', 'node_modules', 'dep', 'index.js');
  const copiedGitObj = join(target, 'owners', 'owner-a', 'dialogues', '2026-12-01', 'repo', '.git', 'objects', 'ab', 'cd1234');
  const copiedPkgStat = await lstat(copiedPkg, { bigint: true });
  const srcPkgStat = await lstat(dialoguePkg, { bigint: true });
  assert.equal(copiedPkgStat.nlink, 1n);
  assert.notEqual(copiedPkgStat.ino, srcPkgStat.ino);
  await writeFile(storeFile, 'mutated-external-store');
  assert.equal(await readFile(copiedPkg, 'utf8'), 'module.exports = "from-pnpm-store";\n');
  assert.equal(await readFile(copiedGitObj, 'utf8'), 'git-object-bytes');

  const raceSource = join(root, 'race-source');
  const raceTarget = join(root, 'race-target');
  const raceStore = join(root, 'race-store.bin');
  const raceFile = join(raceSource, 'owners', 'owner-a', 'dialogues', '2026-12-01', 'app', 'large.bin');
  await mkdir(dirname(raceFile), { recursive: true });
  await mkdir(raceTarget, { recursive: true });
  await writeFile(raceStore, Buffer.alloc(300 * 1024, 0x41));
  await link(raceStore, raceFile);
  const raceTargetFile = join(raceTarget, 'owners', 'owner-a', 'dialogues', '2026-12-01', 'app', 'large.bin');
  let mutated = false;
  await assert.rejects(
    snapshotLinuxImportEntry(join(raceSource, 'owners'), join(raceTarget, 'owners'), () => {
      if (!mutated && existsSync(raceTargetFile)) {
        mutated = true;
        spawnSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], Buffer.alloc(300 * 1024, 0x42))', raceStore]);
      }
    }, {
      profileRoot: raceSource,
      logicalPath: join(raceSource, 'owners'),
      anchorDirectory,
    }),
    { code: 'HANDOVER_UNVERIFIED' },
  );
  assert.equal(mutated, true);

  for (const relProtected of [
    'owners/owner-a/settings.json',
    'owners/owner-a/dialogues/worktree-markers/task.json',
    'owners/owner-a/bots/bot-a/profile.json',
  ]) {
    const badProfile = join(root, 'bad-hl-' + relProtected.replace(/[^a-z0-9]/gi, '_'));
    const badTarget = join(root, 'bad-hl-dst-' + relProtected.replace(/[^a-z0-9]/gi, '_'));
    const badPath = join(badProfile, ...relProtected.split('/'));
    await mkdir(dirname(badPath), { recursive: true });
    await mkdir(badTarget, { recursive: true });
    await link(gitObject, badPath);
    await assert.rejects(
      snapshotLinuxImportEntry(join(badProfile, 'owners'), join(badTarget, 'owners'), () => {}, {
        profileRoot: badProfile,
        logicalPath: join(badProfile, 'owners'),
        anchorDirectory,
      }),
      { code: 'HANDOVER_UNVERIFIED' },
      relProtected,
    );
  }
});

test('verifyStaleChromiumSingleton admits stale crashed singletons and rejects live or forged ones', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'linux-import-singleton-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'CindyGlobal');
  await mkdir(profile, { recursive: true });

  const localHost = hostname();
  const lockPath = join(profile, 'SingletonLock');
  const cookiePath = join(profile, 'SingletonCookie');
  const socketPath = join(profile, 'SingletonSocket');
  await symlink(`${localHost}-424242`, lockPath);
  await symlink('1234567890123456789', cookiePath);
  await symlink(join(root, 'gone-chrome', 'SingletonSocket'), socketPath);

  const lockStat = await lstat(lockPath, { bigint: true });
  const cookieStat = await lstat(cookiePath, { bigint: true });
  const socketStat = await lstat(socketPath, { bigint: true });

  await verifyStaleChromiumSingleton(lockPath, 'SingletonLock', lockStat, { isPidAlive: () => false });
  await verifyStaleChromiumSingleton(lockPath, 'SingletonLock', lockStat, {
    isPidAlive: () => true,
    bootStartNs: lockStat.mtimeNs + 1_000_000_000n,
    readCmdline: async () => '/usr/bin/unrelated-daemon',
  });
  await verifyStaleChromiumSingleton(cookiePath, 'SingletonCookie', cookieStat);
  await verifyStaleChromiumSingleton(socketPath, 'SingletonSocket', socketStat);

  await assert.rejects(
    verifyStaleChromiumSingleton(lockPath, 'SingletonLock', lockStat, {
      isPidAlive: () => true,
      bootStartNs: lockStat.mtimeNs - 1n,
    }),
    { code: 'HANDOVER_UNVERIFIED' },
  );
  await assert.rejects(
    verifyStaleChromiumSingleton(lockPath, 'SingletonLock', lockStat, {
      isPidAlive: () => true,
      bootStartNs: null,
    }),
    { code: 'HANDOVER_UNVERIFIED' },
  );
  await assert.rejects(
    verifyStaleChromiumSingleton(lockPath, 'SingletonLock', lockStat, {
      isPidAlive: () => true,
      bootStartNs: lockStat.mtimeNs + 1_000_000_000n,
      readCmdline: async () => `/opt/cindy/Cindy --user-data-dir=${profile}`,
    }),
    { code: 'HANDOVER_UNVERIFIED' },
  );

  const foreignLock = join(root, 'foreign-SingletonLock');
  await symlink(`${localHost}-other-424242`, foreignLock);
  const foreignLockStat = await lstat(foreignLock, { bigint: true });
  await assert.rejects(
    verifyStaleChromiumSingleton(foreignLock, 'SingletonLock', foreignLockStat, { isPidAlive: () => false }),
    { code: 'HANDOVER_UNVERIFIED' },
  );

  const existingSocket = join(root, 'live-chrome', 'SingletonSocket');
  await mkdir(dirname(existingSocket), { recursive: true });
  await writeFile(existingSocket, 'live');
  for (const [name, badTarget] of [
    ['SingletonLock', '/etc/passwd'],
    ['SingletonLock', 'host-notapid'],
    ['SingletonCookie', '../secret'],
    ['SingletonSocket', '/tmp/not-a-socket'],
    ['SingletonSocket', `${join(root, 'gone')}/../SingletonSocket`],
    ['SingletonSocket', existingSocket],
  ] as const) {
    const badPath = join(root, 'bad-' + name + '-' + Math.random().toString(16).slice(2));
    await symlink(badTarget, badPath);
    const badStat = await lstat(badPath, { bigint: true });
    await assert.rejects(
      verifyStaleChromiumSingleton(badPath, name, badStat, { isPidAlive: () => false }),
      { code: 'HANDOVER_UNVERIFIED' },
      `${name} -> ${badTarget}`,
    );
  }
});
