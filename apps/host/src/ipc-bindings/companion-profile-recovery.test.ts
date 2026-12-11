import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  botProfileDir, ensureBotWorkspaceDir, migrateBotSkillsIntoProfileFolder,
} from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { __testing as lockTesting, withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { recoverWorkspaceMovesAtStartup } from '../../../desktop/src/main/workspace-migration/service.js';

const fsp = fs.promises;
const run = promisify(execFile);
const app = fileURLToPath(new URL('../../', import.meta.url));
const crashScript = fileURLToPath(new URL('../test-support/companion-profile-crash.ts', import.meta.url));
const botId = 'restart-fixture';
const skillAdmission = { ownerId: 'fixture-owner', assertWritable() {}, async verifyBot() {}, async readProjectMode() { return false; } };
const nodeImports = ['--import', './src/loaders/test-region.mjs', '--import', 'tsx',
  '--import', './src/loaders/register-raw.mjs'];

function testNodeImports() {
  return process.env.CINDY_TEST_SLOW_FS === '1'
    ? [...nodeImports, '--import', './src/loaders/test-slow-fs.ts']
    : nodeImports;
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'cindy-companion-recovery-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const owner = path.join(root, 'owner');
  const legacy = path.join(root, 'legacy');
  const home = botProfileDir(owner, botId);
  return { owner, legacy, home, root };
}

async function crash(t: TestContext, mode: 'workspace' | 'skills', owner: string, legacy: string) {
  await assert.rejects(
    run(process.execPath, [...testNodeImports(), crashScript, mode, owner, legacy, botId], { cwd: app, signal: t.signal }),
    { code: mode === 'workspace' ? 82 : 83 },
  );
}

async function ageExitedLock(file: string) {
  try {
    await fsp.utimes(file, new Date(0), new Date(0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function provisionCrash(t: TestContext) {
  const f = fixture(t);
  const custom = path.join(f.root, 'custom');
  const settings = path.join(f.owner, 'buddy-workspace-settings.json');
  await fsp.mkdir(f.owner);
  await fsp.mkdir(custom);
  await fsp.writeFile(settings, JSON.stringify({ directory: custom }));
  await crash(t, 'workspace', f.owner, f.legacy);
  await ageExitedLock(path.join(f.owner, 'workspace-migrations', '.mutation.lock'));
  const [directory] = await fsp.readdir(custom);
  const target = path.join(custom, directory);
  await fsp.writeFile(settings, JSON.stringify({ directory: null }));
  assert.equal(fs.existsSync(path.join(f.home, 'workspace')), false);
  return { ...f, target, settings };
}

test('reopens the receipt target after a crash and a switch to the default workspace root', { timeout: 20_000 }, async t => {
  const f = await provisionCrash(t);
  await recoverWorkspaceMovesAtStartup(f.owner, true);
  const blocked = await ensureBotWorkspaceDir(f.owner, botId, f.legacy, () => { throw new Error('held'); })
    .then(() => null, (error: unknown) => error);
  assert.equal(fs.existsSync(path.join(f.home, 'workspace')), false);
  const workspace = await ensureBotWorkspaceDir(f.owner, botId, f.legacy);
  assert.match(String(blocked), /held/);
  assert.equal(await fsp.realpath(workspace), await fsp.realpath(f.target));
  assert.equal(await fsp.readFile(path.join(workspace, 'note.md'), 'utf8'), 'retained workspace note');
  assert.deepEqual(JSON.parse(await fsp.readFile(f.settings, 'utf8')), { directory: null });
});

test('refuses to link a replacement directory at the receipt target', { timeout: 20_000 }, async t => {
  const f = await provisionCrash(t);
  const original = f.target + '-original';
  await fsp.rename(f.target, original);
  await fsp.mkdir(f.target);
  await assert.rejects(ensureBotWorkspaceDir(f.owner, botId, f.legacy), /MOVED_WORKSPACE_UNAVAILABLE/);
  assert.equal(fs.existsSync(path.join(f.home, 'workspace')), false);
  assert.equal(await fsp.readFile(path.join(original, 'note.md'), 'utf8'), 'retained workspace note');
});

test('withdraws the new link if the workspace volume disappears at publication', { timeout: 20_000 }, async t => {
  const f = await provisionCrash(t);
  const volume = path.dirname(f.target);
  const offline = volume + '-offline';
  const workspace = path.join(f.home, 'workspace');
  const journalDir = path.join(f.owner, 'workspace-migrations');
  const journal = path.join(journalDir, (await fsp.readdir(journalDir)).find(name => name.endsWith('.json'))!);
  const receipt = await fsp.readFile(journal);
  const symlink = fsp.symlink;
  const publication = t.mock.method(fsp, 'symlink', async (...args: Parameters<typeof symlink>) => {
    if (args[1] === workspace) await fsp.rename(volume, offline);
    return symlink(...args);
  });
  await assert.rejects(ensureBotWorkspaceDir(f.owner, botId, f.legacy), /MOVED_WORKSPACE_UNAVAILABLE/);
  await assert.rejects(fsp.lstat(workspace), { code: 'ENOENT' });
  assert.deepEqual(await fsp.readFile(journal), receipt);
  assert.equal(await fsp.readFile(path.join(offline, path.basename(f.target), 'note.md'), 'utf8'), 'retained workspace note');
  publication.mock.restore();
  await fsp.rename(offline, volume);
  assert.equal(await ensureBotWorkspaceDir(f.owner, botId, f.legacy), workspace);
  assert.equal(await fsp.readFile(path.join(workspace, 'note.md'), 'utf8'), 'retained workspace note');
});

test('withdraws the new link if the workspace volume disappears during parent sync', {
  skip: process.platform === 'win32',
  timeout: 20_000,
}, async t => {
  const f = await provisionCrash(t);
  const workspace = path.join(f.home, 'workspace');
  const volume = path.dirname(f.target);
  const offline = volume + '-offline';
  const journalDir = path.join(f.owner, 'workspace-migrations');
  const journal = path.join(journalDir, (await fsp.readdir(journalDir)).find(name => name.endsWith('.json'))!);
  const receipt = await fsp.readFile(journal);
  let disconnected = false;
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === f.home && args[1] === 'r' && !disconnected) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        await fsp.rename(volume, offline);
        disconnected = true;
      };
    }
    return handle;
  });
  await assert.rejects(ensureBotWorkspaceDir(f.owner, botId, f.legacy), /MOVED_WORKSPACE_UNAVAILABLE/);
  assert.equal(disconnected, true);
  await assert.rejects(fsp.lstat(workspace), { code: 'ENOENT' });
  assert.deepEqual(await fsp.readFile(journal), receipt);
  const original = path.join(offline, path.basename(f.target), 'note.md');
  assert.equal(await fsp.readFile(original, 'utf8'), 'retained workspace note');
  await fsp.rename(offline, volume);
  assert.equal(await ensureBotWorkspaceDir(f.owner, botId, f.legacy), workspace);
  assert.equal(await fsp.readFile(path.join(workspace, 'note.md'), 'utf8'), 'retained workspace note');
});

async function seedLegacySkills(legacy: string, home: string) {
  const old = path.join(legacy, 'bot-skills', path.basename(home), 'skills');
  for (const skill of ['alpha', 'bravo']) {
    const entry = path.join(old, skill);
    await fsp.mkdir(entry, { recursive: true });
    await fsp.writeFile(path.join(entry, 'SKILL.md'), 'legacy ' + skill);
  }
}

async function skillMigrationLock(legacy: string) {
  const directory = path.join(legacy, '.cindy-bot-skills-locks');
  const locks = (await fsp.readdir(directory)).filter(name => name.endsWith('.lock'));
  assert.equal(locks.length, 1);
  return path.join(directory, locks[0]);
}

const caseSensitiveVolume = process.env.CINDY_CASE_TEST_DIR;
if (caseSensitiveVolume) {
  test('different database bot IDs can migrate concurrently on a case-sensitive volume', { timeout: 20_000 }, async t => {
    const root = await fsp.mkdtemp(path.join(caseSensitiveVolume, 'cindy-skills-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const owner = path.join(root, 'owner');
    const legacy = path.join(root, 'legacy');
    const names = ['Bravo', 'bravo'];
    const homes = names.map(id => botProfileDir(owner, id));
    for (let i = 0; i < names.length; i++) {
      await fsp.mkdir(homes[i], { recursive: true });
      const old = path.join(legacy, 'bot-skills', names[i], 'skills', 'item');
      await fsp.mkdir(old, { recursive: true });
      await fsp.writeFile(path.join(old, 'SKILL.md'), names[i]);
    }
    const [upper, lower] = await Promise.all(homes.map(home => fsp.stat(home, { bigint: true })));
    assert.notEqual(upper.ino, lower.ino);
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const copy = fsp.copyFile;
    let paused = false;
    t.mock.method(fsp, 'copyFile', async (...args: Parameters<typeof copy>) => {
      if (!paused && String(args[1]).startsWith(homes[0] + path.sep)) {
        paused = true;
        ready.resolve();
        await release.promise;
      }
      return copy(...args);
    });
    const invoke = (id: string) => migrateBotSkillsIntoProfileFolder(owner, id, legacy, undefined, skillAdmission);
    const first = invoke(names[0]);
    try {
      await Promise.race([ready.promise, first.then(() => assert.fail('First copy did not pause'))]);
      assert.equal(await invoke(names[1]), true);
      assert.equal(await fsp.readFile(path.join(homes[1], 'skills', 'item', 'SKILL.md'), 'utf8'), names[1]);
      assert.equal(fs.existsSync(path.join(homes[0], 'skills', 'item', 'SKILL.md')), false);
    } finally {
      release.resolve();
      await first;
    }
    assert.equal(await fsp.readFile(path.join(homes[0], 'skills', 'item', 'SKILL.md'), 'utf8'), names[0]);
  });
}

test('physical aliases use one skill migration lock across processes', { timeout: 20_000 }, async t => {
  const { root } = fixture(t);
  const profile = path.join(root, 'Profile');
  const ownerAt = (dir: string) => path.join(dir, 'owners', 'owner');
  const homeAt = (dir: string) => botProfileDir(ownerAt(dir), botId);
  await seedLegacySkills(profile, homeAt(profile));
  const alias = path.join(root, 'profile-link');
  await fsp.symlink(profile, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const paths = { original: profile, symlink: alias, dot: profile + path.sep + '.' };
  const { dev, ino } = await fsp.stat(profile, { bigint: true });
  const variants: Record<string, string> = { ...paths, case: path.join(root, 'profile') };
  if (process.platform === 'darwin') variants.apfs = path.join('/System/Volumes/Data', await fsp.realpath(profile));
  const targets: Record<string, string> = {};
  const link = fsp.link;
  let target: string | undefined;
  const capture = t.mock.method(fsp, 'link', async (...args: Parameters<typeof link>) => {
    if (!String(args[1]).endsWith('.lock')) return link(...args);
    target = String(args[1]);
    throw Object.assign(new Error('stop after lock path selection'), { code: 'ENOTSUP' });
  });
  for (const [name, dir] of Object.entries(variants)) {
    const stat = await fsp.stat(dir, { bigint: true }).catch(() => null);
    if (stat?.dev !== dev || stat.ino !== ino) continue;
    target = undefined;
    await assert.rejects(migrateBotSkillsIntoProfileFolder(ownerAt(dir), botId, dir, undefined, skillAdmission), /MIGRATION_LOCK_UNAVAILABLE/);
    assert.ok(target, name);
    targets[name] = target;
  }
  capture.mock.restore();
  assert.ok(targets.original && targets.symlink && targets.dot);
  if (process.platform === 'darwin' && !targets.apfs) t.diagnostic('system temporary volume has no APFS data-volume alias');
  const lockUrl = new URL('../../../desktop/src/main/device-link/crossProcessLock.ts', import.meta.url).href;
  const child = `
    const { withSecurityBoundaryLock } = await import(process.argv[1]);
    const results = {};
    for (const [name, target] of Object.entries(JSON.parse(process.argv[2]))) {
      results[name] = await withSecurityBoundaryLock(target, { label: 'fixture child', waitMs: 0 },
        async result => result.held ? 'held' : result.reason);
    }
    process.stdout.write(JSON.stringify(results));
  `;
  await withSecurityBoundaryLock(targets.original, { label: 'fixture parent', waitMs: 0 }, async status => {
    assert.equal(status.held, true);
    const { stdout } = await run(process.execPath, [
      ...testNodeImports(), '--input-type=module', '-e', child, lockUrl, JSON.stringify(targets),
    ], { cwd: app, signal: t.signal });
    const outcomes = JSON.parse(stdout) as Record<string, string>;
    t.diagnostic(JSON.stringify(outcomes));
    for (const name of Object.keys(targets)) assert.equal(outcomes[name], 'busy', name);
  });
});

test('denies migration before publishing any lock in a read-only lock directory', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
  timeout: 15_000,
}, async t => {
  const { owner, legacy, home } = fixture(t);
  await seedLegacySkills(legacy, home);
  const directory = path.join(legacy, '.cindy-bot-skills-locks');
  await fsp.mkdir(directory, { mode: 0o500 });
  let attempts = 0;
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (path.dirname(String(args[0])) === directory && args[1] === 'wx') attempts++;
    return open(...args);
  });
  try {
    await assert.rejects(migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), { message: 'MIGRATION_LOCK_UNAVAILABLE' });
    assert.deepEqual(await fsp.readdir(directory), []);
    assert.equal(attempts, 0);
  } finally {
    await fsp.chmod(directory, 0o700);
  }
  assert.equal(await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), true);
});

test('preserves a regular file occupying the lock directory name', { timeout: 15_000 }, async t => {
  const { owner, legacy, home } = fixture(t);
  await seedLegacySkills(legacy, home);
  const directory = path.join(legacy, '.cindy-bot-skills-locks');
  await fsp.writeFile(directory, 'original file');
  const result = migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission);
  await assert.rejects(result, { message: 'MIGRATION_LOCK_UNAVAILABLE' });
  assert.equal(await fsp.readFile(directory, 'utf8'), 'original file');
  assert.equal(fs.existsSync(path.join(home, 'skills')), false);
});

test('reports permission and filesystem errors at lock publication without retrying', { timeout: 15_000 }, async t => {
  const { owner, legacy, home } = fixture(t);
  await seedLegacySkills(legacy, home);
  const link = fsp.link;
  let code = '';
  let attempts = 0;
  const publication = t.mock.method(fsp, 'link', async (...args: Parameters<typeof link>) => {
    if (!String(args[1]).endsWith('.lock')) return link(...args);
    attempts++;
    throw Object.assign(new Error('fixture storage failure at publication'), { code });
  });
  const results: Array<[string, string, number]> = [];
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + (attempts > 1 ? 4_000 : 0));
  for (code of ['EACCES', 'EPERM', 'EROFS', 'ENOTDIR']) {
    attempts = 0;
    const outcome = await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission)
      .then(() => 'migrated', (error: Error) => error.message);
    results.push([code, outcome, attempts]);
  }
  t.diagnostic(JSON.stringify(results));
  assert.deepEqual(results, ['EACCES', 'EPERM', 'EROFS', 'ENOTDIR']
    .map(failure => [failure, 'MIGRATION_LOCK_UNAVAILABLE', 1]));
  publication.mock.restore();
  assert.equal(await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), true);
});

test('migrates skills to a profile volume without hard links', { timeout: 15_000 }, async t => {
  const { owner, legacy, home } = fixture(t);
  await seedLegacySkills(legacy, home);
  const link = fsp.link;
  t.mock.method(fsp, 'link', async (...[source, dest]: Parameters<typeof link>) => {
    if (String(dest).startsWith(owner + path.sep)) {
      throw Object.assign(new Error('fixture profile volume lacks hard links'), { code: 'ENOTSUP' });
    }
    await link(source, dest);
  });
  assert.equal(await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), true);
  assert.equal(await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), false);
  assert.equal(await fsp.readFile(path.join(home, 'skills', 'bravo', 'SKILL.md'), 'utf8'), 'legacy bravo');
  assert.equal(await fsp.readFile(path.join(legacy, 'bot-skills', path.basename(home), 'skills', 'bravo', 'SKILL.md'), 'utf8'), 'legacy bravo');
  assert.equal((await fsp.readdir(home)).some(name => name.endsWith('.lock')), false);
});

test('reports a lock filesystem capability error as unavailable', { timeout: 15_000 }, async t => {
  const { owner, legacy, home } = fixture(t);
  await seedLegacySkills(legacy, home);
  const link = fsp.link;
  const failed = t.mock.method(fsp, 'link', async (...[source, dest]: Parameters<typeof link>) => {
    if (String(dest).endsWith('.lock')) {
      throw Object.assign(new Error('fixture lock volume lacks hard links'), { code: 'ENOTSUP' });
    }
    await link(source, dest);
  });
  await assert.rejects(migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), /MIGRATION_LOCK_UNAVAILABLE/);
  assert.equal(fs.existsSync(path.join(home, 'skills')), false);
  failed.mock.restore();
  assert.equal(await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), true);
});

test('a migration after two crashed skill migrations publishes the rest and preserves user skills', { timeout: 35_000 }, async t => {
  const { owner, legacy, home } = fixture(t);
  await seedLegacySkills(legacy, home);
  const finalAlpha = path.join(home, 'skills', 'alpha');
  const stageCopies = async () => (await fsp.readdir(home, { recursive: true }))
    .filter(name => name.includes('.skill-migration-') && path.basename(name) === 'SKILL.md');
  for (let attempt = 1; attempt <= 2; attempt++) {
    await crash(t, 'skills', owner, legacy);
    await ageExitedLock(await skillMigrationLock(legacy));
    assert.equal((await stageCopies()).length, attempt);
  }
  assert.equal(fs.existsSync(path.join(home, '.cindy-bot-skill-global-v1.json')), false);
  await fsp.mkdir(finalAlpha, { recursive: true });
  await fsp.writeFile(path.join(finalAlpha, 'SKILL.md'), 'user edit');
  assert.equal(await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), true);
  assert.equal(await fsp.readFile(path.join(home, 'skills', 'bravo', 'SKILL.md'), 'utf8'), 'legacy bravo');
  assert.equal(await fsp.readFile(path.join(finalAlpha, 'SKILL.md'), 'utf8'), 'user edit');
  assert.deepEqual((await fsp.readdir(path.join(home, 'skills'))).filter(name => !name.startsWith('.')).sort(), ['alpha', 'bravo']);
  assert.equal(await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), false);
  assert.equal(await fsp.readFile(path.join(finalAlpha, 'SKILL.md'), 'utf8'), 'user edit');
});

test('takes over a crashed skill migration lock after its PID is reused', { timeout: 20_000 }, async t => {
  const { owner, legacy, home } = fixture(t);
  await seedLegacySkills(legacy, home);
  await crash(t, 'skills', owner, legacy);
  const lock = await skillMigrationLock(legacy);
  const { pid } = JSON.parse(await fsp.readFile(lock, 'utf8')) as { pid: number };
  await ageExitedLock(lock);
  const now = Date.now;
  const startedAtMs = now() + 60_000;
  let reusedPidSeen = false;
  let advanceClock = false;
  t.mock.method(Date, 'now', () => {
    if (!advanceClock) return now();
    advanceClock = false;
    return startedAtMs;
  });
  const kill = process.kill;
  t.mock.method(process, 'kill', (candidate: number, signal?: string | number) => {
    if (candidate !== pid || signal !== 0) return kill(candidate, signal);
    advanceClock = !reusedPidSeen;
    reusedPidSeen = true;
    return true;
  });
  lockTesting.setProcessIdentityProbeOverride(async candidate => candidate === pid
    ? { status: 'found', identity: { key: `start-ms:${startedAtMs}`, startedAtMs } }
    : { status: 'unavailable' });
  t.after(() => lockTesting.setProcessIdentityProbeOverride(null));
  assert.equal(await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), true);
  assert.equal(reusedPidSeen, true);
  await assert.rejects(fsp.lstat(lock), { code: 'ENOENT' });
  assert.equal(await fsp.readFile(path.join(home, 'skills', 'bravo', 'SKILL.md'), 'utf8'), 'legacy bravo');
});

test('a competing skill migration waits for the active staging and reuses its publication', { timeout: 15_000 }, async t => {
  const { owner, legacy, home } = fixture(t);
  await seedLegacySkills(legacy, home);
  const staged = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  let lock: string | undefined;
  let expireWait = false;
  const now = Date.now;
  t.mock.method(Date, 'now', () => expireWait ? now() + 4_000 : now());
  const link = fsp.link;
  t.mock.method(fsp, 'link', async (...args: Parameters<typeof link>) => {
    try {
      return await link(...args);
    } catch (error) {
      if (args[1] === lock && (error as NodeJS.ErrnoException).code === 'EEXIST') expireWait = true;
      throw error;
    }
  });
  const copy = fsp.copyFile;
  let paused = false;
  t.mock.method(fsp, 'copyFile', async (...args: Parameters<typeof copy>) => {
    await copy(...args);
    if (paused || path.basename(String(args[1])) !== 'SKILL.md') return;
    paused = true;
    staged.resolve(String(args[1]));
    await release.promise;
  });
  const first = migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission);
  try {
    const stagedFile = await Promise.race([staged.promise, first.then(() => assert.fail('First copy did not pause'))]);
    lock = await skillMigrationLock(legacy);
    const before = await fsp.readFile(lock);
    const alias = path.join(path.dirname(owner), 'owner-alias');
    await fsp.symlink(owner, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(migrateBotSkillsIntoProfileFolder(alias, botId, legacy, undefined, skillAdmission), /MIGRATION_BUSY/);
    assert.equal(expireWait, true);
    assert.deepEqual(await fsp.readFile(lock), before);
    assert.match(await fsp.readFile(stagedFile, 'utf8'), /^legacy /);
  } finally {
    expireWait = false;
    release.resolve();
    await first.catch(() => undefined);
  }
  assert.equal(await first, true);
  assert.equal(await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission), false);
  assert.equal(await fsp.readFile(path.join(home, 'skills', 'bravo', 'SKILL.md'), 'utf8'), 'legacy bravo');
});

for (const replaced of ['companion', 'owner'] as const) {
test(`replacing the ${replaced} directory does not admit a second skill migration`, { timeout: 15_000 }, async t => {
  const { owner, legacy, home } = fixture(t);
  await seedLegacySkills(legacy, home);
  await fsp.mkdir(home, { recursive: true });
  await fsp.writeFile(path.join(home, 'original-note'), 'original');
  const directory = replaced === 'owner' ? owner : home;
  const parked = directory + '-parked';
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const overlap = Promise.withResolvers<void>();
  const lockFiles: string[] = [];
  const link = fsp.link;
  let collisions = 0;
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + (collisions > 1 ? 4_000 : 0));
  t.mock.method(fsp, 'link', async (...args: Parameters<typeof link>) => {
    try {
      await link(...args);
      if (!String(args[1]).endsWith('.lock')) return;
      lockFiles.push(String(args[1]));
    } catch (error) {
      if (args[1] === lockFiles[0] && (error as NodeJS.ErrnoException).code === 'EEXIST') collisions++;
      throw error;
    }
  });
  const realpath = fsp.realpath;
  let paused = false;
  t.mock.method(fsp, 'realpath', async (...args: Parameters<typeof realpath>) => {
    if (args[0] === home && lockFiles.length === 1 && !paused) {
      paused = true;
      entered.resolve();
      await release.promise;
    } else if (args[0] === home && lockFiles.length > 1) {
      overlap.resolve();
      await release.promise;
    }
    return realpath(...args);
  });
  const first = migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission);
  let second: Promise<string> | undefined;
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail('First migration did not pause under lock'))]);
    const before = await fsp.stat(directory, { bigint: true });
    const beforeHome = await fsp.stat(home, { bigint: true });
    await fsp.rename(directory, parked);
    await fsp.mkdir(directory);
    if (replaced === 'owner') await fsp.rename(path.join(parked, 'bots'), path.join(owner, 'bots'));
    await fsp.writeFile(path.join(directory, 'replacement-note'), 'replacement');
    const after = await fsp.stat(directory, { bigint: true });
    assert.notEqual(after.ino, before.ino);
    if (replaced === 'owner') assert.equal((await fsp.stat(home, { bigint: true })).ino, beforeHome.ino);
    second = migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, skillAdmission).then(
      moved => moved ? 'migrated' : 'already done',
      (error: Error) => error.message,
    );
    const result = await Promise.race([overlap.promise.then(() => 'held'), second]);
    t.diagnostic(JSON.stringify({ publishedLocks: lockFiles.length, second: result }));
    assert.equal(result, 'MIGRATION_BUSY');
    assert.equal(lockFiles.length, 1);
    assert.equal(await fsp.readFile(path.join(replaced === 'owner' ? home : parked, 'original-note'), 'utf8'), 'original');
    assert.equal(await fsp.readFile(path.join(directory, 'replacement-note'), 'utf8'), 'replacement');
    release.resolve();
    await assert.rejects(first, /MIGRATION_TARGET_CHANGED/);
    assert.equal(fs.existsSync(path.join(home, 'skills')), false);
  } finally {
    release.resolve();
    await Promise.allSettled(second ? [first, second] : [first]);
  }
});
}
