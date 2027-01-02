import nodeFs, { promises as fs } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureUserDataDir } from '../../userDataPath.js';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { configureMigrationRuntime } from '../migrationRuntime.js';
import { configureLocalDbHostUi } from '../hostUi.js';
import { closeDb, ensureReady, getRawDb, getDbPathForUser } from '../index.js';
import { configureSqliteVecExtPath } from '../sqliteVecLoader.js';
import { createWorkspaceMigrationCommands } from '../../workspace-migration/ipc.js';
import { subscribeWorkspaceMigrationStartupProgress } from '../../workspace-migration/startupState.js';
import { ensureBotWorkspaceDir } from '../../maker-ipc/botProfileFolder.js';
import { assertWorkspaceMoveReady, captureWorkspaceResources, provisionDecoupledWorkspace, recoverProvisionedWorkspace, requestWorkspaceMove, workspaceMoveStatus } from '../../workspace-migration/service.js';

vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }), maskPath: (value: string) => value }));

describe('Desktop database startup with workspace moves', () => {
  let root: string;
  let owner: string;
  let target: string;
  const user = 'workspace-recovery-synthetic-owner';
  const bot = 'deleted-buddy';
  const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-workspace-startup-'));
    configureUserDataDir(root);
    configureMigrationRuntime({ drizzleDir: path.resolve('drizzle'), isPackaged: false });
    configureSqliteVecExtPath(path.resolve('native/sqlite-vec', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'vec0.dll' : process.platform === 'darwin' ? 'vec0.dylib' : 'vec0.so'));
    configureLocalDbHostUi({ isPackaged: () => false, reportFatal: vi.fn(), broadcast: vi.fn(), exitApp: vi.fn(), showMessageBoxSync: () => 1, showInfo: vi.fn() });
    owner = ownerScopedPath(root, user);
    target = path.join(root, 'external', bot);
    await fs.mkdir(path.dirname(target), { recursive: true });
  });

  afterEach(async () => {
    closeDb();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(['account/child', 'account\\child'])('rejects a non-component database owner %s before opening SQLite', async invalidOwner => {
    const before = await fs.readdir(root);
    await expect(ensureReady(invalidOwner)).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
    await expect(fs.readdir(root)).resolves.toEqual(before);
  });

  it.each(['unavailable', 'failed', 'unfinished'] as const)('blocks an %s Beta recovery before workspace moves, cleanup or opening SQLite', async state => {
    const file = getDbPathForUser(user);
    const record = file + '.beta-restore';
    await fs.writeFile(record, 'pending');
    const journal = path.join(owner, 'workspace-migrations');
    await fs.mkdir(journal, { recursive: true });
    await fs.writeFile(path.join(journal, 'invalid.json'), 'invalid workspace journal');
    const runStartupSlimming = vi.fn();
    const prepareBetaRecovery = vi.fn(async () => {
      if (state === 'failed') throw new Error('SQLITE_CORRUPT');
    });
    configureLocalDbHostUi({
      isPackaged: () => false, reportFatal: vi.fn(), broadcast: vi.fn(), exitApp: vi.fn(),
      showMessageBoxSync: () => 1, showInfo: vi.fn(), runStartupSlimming,
      prepareBetaRecovery: state === 'unavailable' ? undefined : prepareBetaRecovery,
    });
    await expect(ensureReady(user)).resolves.toMatchObject({
      ready: false, error: { code: 'DB_INIT_FAILED', message: expect.stringContaining('BETA_RECOVERY_BLOCKED') },
    });
    expect(prepareBetaRecovery).toHaveBeenCalledTimes(state === 'unavailable' ? 0 : 1);
    expect(runStartupSlimming).not.toHaveBeenCalled();
    expect(await fs.readFile(record, 'utf8')).toBe('pending');
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['missing', 'empty'] as const)('opens the account database through a relocated profile when the journal directory is %s', async journal => {
    const physical = path.join(root, 'physical', 'profile');
    const alias = path.join(root, 'alias');
    await fs.mkdir(physical, { recursive: true });
    await fs.symlink(path.dirname(physical), alias, directoryLink);
    if (journal === 'empty') await fs.mkdir(ownerScopedPath(physical, user, 'workspace-migrations'), { recursive: true });
    configureUserDataDir(path.join(alias, 'profile'));
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    const opened = getRawDb().prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>;
    const expected = getDbPathForUser(user);
    expect(opened.find(db => db.name === 'main')?.file).toBe(expected);
    expect(path.dirname(expected)).toBe(await fs.realpath(physical));
  });

  it.each(['junction', 'directory'])('keeps the original %s bound across worker handoff and repeated startup', async kind => {
    const profile = path.join(root, 'configured');
    const original = path.join(root, 'original');
    const replacement = path.join(root, 'replacement');
    await fs.mkdir(replacement);
    if (kind === 'junction') {
      await fs.mkdir(original);
      await fs.symlink(original, profile, directoryLink);
    } else {
      await fs.mkdir(profile);
    }
    configureUserDataDir(profile);
    const configuredOwner = ownerScopedPath(profile, user);
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    closeDb({ preserveSchemaMigrationLease: true, skipOptimize: true });
    const journal = path.join(configuredOwner, 'workspace-migrations');
    await fs.mkdir(configuredOwner, { recursive: true });
    await fs.symlink(replacement, journal, directoryLink);
    await expect(ensureReady(user)).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
    await fs.unlink(journal);
    await expect(workspaceMoveStatus(configuredOwner, bot)).resolves.toMatchObject({ phase: 'none' });
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    closeDb({ preserveSchemaMigrationLease: true, skipOptimize: true });
    if (kind === 'junction') await fs.unlink(profile);
    else await fs.rename(profile, original);
    await fs.symlink(replacement, profile, directoryLink);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(ensureReady(user)).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
      await expect(workspaceMoveStatus(configuredOwner, bot)).rejects.toThrow();
      expect(await fs.readdir(replacement)).toEqual([]);
    }
    closeDb();
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    expect(path.dirname(getDbPathForUser(user))).toBe(await fs.realpath(replacement));
  });

  it('keeps the worker profile when a newly acquired reader fails the schema check', async () => {
    const profile = path.join(root, 'configured');
    const physical = path.join(root, 'physical');
    await fs.mkdir(physical);
    await fs.symlink(physical, profile, directoryLink);
    configureUserDataDir(profile);
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    closeDb({ preserveSchemaMigrationLease: true, skipOptimize: true });
    vi.stubEnv('XDT_PASSIVE_SHARED_USER_DATA', '1');
    try {
      configureMigrationRuntime({ drizzleDir: path.join(root, 'missing-migrations'), isPackaged: false });
      await expect(ensureReady(user)).resolves.toMatchObject({ ready: false, error: { code: 'MIGRATE_FAILED' } });
    } finally {
      vi.unstubAllEnvs();
    }
    await expect(workspaceMoveStatus(ownerScopedPath(profile, user), bot)).resolves.toMatchObject({ phase: 'none' });
    await fs.unlink(profile);
    await fs.mkdir(profile);
    await expect(ensureReady(user)).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
    expect(await fs.readdir(profile)).toEqual([]);
  });

  it('discards the relocated profile when the first schema startup fails', async () => {
    const profile = path.join(root, 'configured');
    const physical = path.join(root, 'physical');
    await fs.mkdir(physical);
    await fs.symlink(physical, profile, directoryLink);
    configureUserDataDir(profile);
    configureMigrationRuntime({ drizzleDir: path.join(root, 'missing-migrations'), isPackaged: false });
    await expect(ensureReady(user)).resolves.toMatchObject({ ready: false, error: { code: 'MIGRATE_FAILED' } });
    const configuredOwner = ownerScopedPath(profile, user);
    await expect(workspaceMoveStatus(configuredOwner, bot)).resolves.toMatchObject({
      phase: 'none',
      source: path.join(configuredOwner, 'bots', bot, 'workspace'),
    });
  });

  it('reads the same migration from settings before, during and after startup through a relocated profile', async () => {
    const profile = path.join(root, 'profile');
    const relocated = path.join(root, 'relocated');
    const configuredOwner = ownerScopedPath(profile, user);
    const workspace = path.join(configuredOwner, 'bots', bot, 'workspace');
    await fs.mkdir(path.dirname(workspace), { recursive: true });
    configureUserDataDir(profile);
    const commands = createWorkspaceMigrationCommands({
      captureOwner: () => ({ ownerId: user, scopeKey: 'test', ownerRoot: configuredOwner }),
      isOwnerCurrent: () => true,
      canSchedule: () => true,
      assertLocalBuddy: async () => {},
      selectTargetParentDirectory: async () => path.dirname(target),
      relaunch: vi.fn(),
    });
    const schedule = async () => {
      const chosen = await commands.chooseTarget(bot);
      if (!chosen.selected || 'errorCode' in chosen) throw new Error('Expected a migration preview');
      return commands.schedule({ botId: bot, grantId: chosen.preview.grantId, restartNow: false });
    };
    await fs.rename(profile, relocated);
    await fs.symlink(relocated, profile, directoryLink);
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    closeDb({ preserveSchemaMigrationLease: true, skipOptimize: true });
    await expect(ensureBotWorkspaceDir(configuredOwner, bot)).resolves.toBe(workspace);
    await fs.writeFile(path.join(workspace, 'task.txt'), 'existing task');
    expect((await captureWorkspaceResources(configuredOwner, bot)).directory).toBe(workspace);
    await expect(schedule()).resolves.toMatchObject({ status: { phase: 'pending' } });
    await expect(commands.cancel(bot)).resolves.toMatchObject({ phase: 'cancelled' });
    const { status } = await schedule();
    closeDb();
    const journals = ownerScopedPath(relocated, user, 'workspace-migrations');
    const journal = path.join(journals, (await fs.readdir(journals)).find(name => name.endsWith('.json'))!);
    const receipt = JSON.parse(await fs.readFile(journal, 'utf8'));
    delete receipt.processIdentity;
    await fs.writeFile(journal, JSON.stringify({ ...receipt, processToken: 'previous-process', pid: 2147483000 }));
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    const phases: string[] = [];
    const unsubscribe = subscribeWorkspaceMigrationStartupProgress(() => {
      const progress = commands.startupProgress();
      if (progress) phases.push(progress.phase);
    });
    try {
      await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    } finally {
      unsubscribe();
    }
    expect(phases).toContain('switching');
    expect(commands.startupProgress()).toBeNull();
    await expect(commands.getStatus(bot)).resolves.toMatchObject({
      phase: 'completed', currentTarget: status.target, workspaceAvailable: true, backupRemaining: false,
    });
    await expect(fs.readFile(path.join(workspace, 'task.txt'), 'utf8')).resolves.toBe('existing task');
    await expect(ensureBotWorkspaceDir(configuredOwner, bot)).resolves.toBe(workspace);
    const resources = await captureWorkspaceResources(configuredOwner, bot);
    expect(resources.directory).toBe(status.target);
    resources.assertCurrent();
    await fs.rename(journals, journals + '-saved');
    await fs.symlink(journals + '-saved', journals, directoryLink);
    await expect(commands.getStatus(bot)).rejects.toThrow();
    await fs.unlink(journals);
    await fs.rename(journals + '-saved', journals);
    const customWorkspace = path.join(configuredOwner, 'bots', 'custom', 'workspace');
    await expect(provisionDecoupledWorkspace(configuredOwner, 'custom', path.dirname(target))).resolves.toBe(customWorkspace);
    await expect(ensureBotWorkspaceDir(configuredOwner, 'custom')).resolves.toBe(customWorkspace);
    await fs.unlink(profile);
    await fs.mkdir(profile);
    expect(() => resources.assertCurrent()).toThrow();
    await expect(commands.getStatus(bot)).rejects.toThrow('Workspace profile changed');
    await expect(fs.readdir(profile)).resolves.toEqual([]);
  });

  it.each(['owners', 'owner', 'journal'])('blocks startup when the %s directory inside the profile is redirected', async segment => {
    const outside = path.join(root, 'other-profile');
    const redirected = segment === 'owners' ? path.dirname(owner) : segment === 'owner' ? owner : path.join(owner, 'workspace-migrations');
    await fs.mkdir(outside);
    await fs.mkdir(path.dirname(redirected), { recursive: true });
    await fs.symlink(outside, redirected, directoryLink);
    await expect(workspaceMoveStatus(owner, bot)).rejects.toThrow();
    await expect(ensureReady(user)).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
    await expect(fs.readdir(outside)).resolves.toEqual([]);
    await expect(fs.stat(getDbPathForUser(user))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['orphan', 'profile-present', 'missing-db', 'corrupt-db'])(
    'uses the original account catalog and full Desktop startup for %s', async (scenario) => {
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    getRawDb().prepare("INSERT INTO bot_profiles (id, display_name, created_at, updated_at) VALUES ('retained-buddy', 'Keep me', 1, 1)").run();
    if (scenario === 'profile-present') getRawDb().prepare('INSERT INTO bot_profiles (id, display_name, created_at, updated_at) VALUES (?, ?, 1, 1)').run(bot, 'Still here');
    closeDb();
    const home = path.join(owner, 'bots', bot);
    await fs.mkdir(path.join(home, 'workspace'), { recursive: true });
    await requestWorkspaceMove(owner, bot, target, () => {});
    const journals = path.join(owner, 'workspace-migrations');
    const journal = path.join(journals, (await fs.readdir(journals)).find(name => name.endsWith('.json'))!);
    const receipt = JSON.parse(await fs.readFile(journal, 'utf8'));
    delete receipt.processIdentity;
    await fs.writeFile(journal, JSON.stringify({ ...receipt, processToken: 'previous-process', pid: 2147483000 }));
    await fs.rm(home, { recursive: true });
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    if (scenario === 'missing-db') await fs.rm(getDbPathForUser(user));
    if (scenario === 'corrupt-db') await fs.writeFile(getDbPathForUser(user), 'unreadable synthetic database');
    if (scenario === 'orphan') {
      const alias = path.join(root, 'profile-link');
      await fs.symlink(root, alias, directoryLink);
      configureUserDataDir(alias);
    }
    if (scenario !== 'orphan') {
      await expect(ensureReady(user)).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
      expect((await workspaceMoveStatus(owner, bot)).phase).toBe('pending');
      if (scenario === 'missing-db') await expect(fs.lstat(getDbPathForUser(user))).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(ensureReady(user)).resolves.toEqual({ ready: true });
      expect(getRawDb().prepare('SELECT display_name FROM bot_profiles WHERE id = ?').get('retained-buddy')).toEqual({ display_name: 'Keep me' });
      closeDb();
    }
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('cancelled');
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  function installVitestDevRenumbering(targetRoot: string) {
    const realDev = nodeFs.lstatSync(targetRoot, { bigint: true }).dev;
    let shift = 0n;
    const translatePath = (value: unknown): unknown => {
      if (shift === 0n || process.platform !== 'darwin') return value;
      const shiftedPrefix = `/.vol/${realDev + shift}/`;
      const realPrefix = `/.vol/${realDev}/`;
      if (typeof value === 'string' && value.startsWith(shiftedPrefix)) {
        return realPrefix + value.slice(shiftedPrefix.length);
      }
      if (Buffer.isBuffer(value)) {
        const text = value.toString('utf8');
        if (text.startsWith(shiftedPrefix)) {
          return Buffer.from(realPrefix + text.slice(shiftedPrefix.length), 'utf8');
        }
      }
      return value;
    };
    const rewriteStat = <T>(stat: T): T => {
      if (shift === 0n || !stat || typeof stat !== 'object' || !('dev' in stat)) return stat;
      const entry = stat as { dev: bigint | number };
      if (BigInt(entry.dev) !== realDev) return stat;
      entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
      return stat;
    };
    const originals: Array<[object, string, unknown]> = [];
    const patch = (owner: object, name: string, wrap: (orig: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown) => {
      const orig = Reflect.get(owner, name) as (...args: unknown[]) => unknown;
      originals.push([owner, name, orig]);
      Reflect.set(owner, name, wrap(orig));
    };
    for (const [owner, name] of [[nodeFs, 'lstatSync'], [nodeFs, 'statSync']] as Array<[object, string]>) {
      patch(owner, name, orig => function (this: unknown, ...args: unknown[]) {
        if (args.length > 0) args[0] = translatePath(args[0]);
        return rewriteStat(Reflect.apply(orig, this, args));
      });
    }
    patch(nodeFs, 'fstatSync', orig => function (this: unknown, ...args: unknown[]) {
      return rewriteStat(Reflect.apply(orig, this, args));
    });
    for (const [owner, name] of [[fs, 'lstat'], [fs, 'stat']] as Array<[object, string]>) {
      patch(owner, name, orig => function (this: unknown, ...args: unknown[]) {
        if (args.length > 0) args[0] = translatePath(args[0]);
        return Promise.resolve(Reflect.apply(orig, this, args)).then(rewriteStat);
      });
    }
    const origRealpath = nodeFs.realpathSync;
    const origRealpathNative = nodeFs.realpathSync.native;
    originals.push([nodeFs, 'realpathSync', origRealpath]);
    Reflect.set(nodeFs, 'realpathSync', Object.assign(
      function (this: unknown, ...args: unknown[]) {
        if (args.length > 0) args[0] = translatePath(args[0]);
        return Reflect.apply(origRealpath, this, args);
      },
      {
        native(this: unknown, ...args: unknown[]) {
          if (args.length > 0) args[0] = translatePath(args[0]);
          return Reflect.apply(origRealpathNative, this, args);
        },
      },
    ));
    for (const [owner, name] of [
      [nodeFs, 'openSync'], [nodeFs, 'mkdirSync'], [nodeFs, 'readdirSync'], [nodeFs, 'unlinkSync'], [nodeFs, 'rmSync'],
      [nodeFs, 'renameSync'], [nodeFs, 'linkSync'], [nodeFs, 'symlinkSync'], [nodeFs, 'readlinkSync'], [nodeFs, 'writeFileSync'], [nodeFs, 'readFileSync'],
      [fs, 'mkdir'], [fs, 'readdir'], [fs, 'unlink'], [fs, 'rm'], [fs, 'rename'],
      [fs, 'symlink'], [fs, 'readlink'], [fs, 'writeFile'], [fs, 'readFile'], [fs, 'realpath'],
    ] as Array<[object, string]>) {
      patch(owner, name, orig => function (this: unknown, ...args: unknown[]) {
        if (args.length > 0) args[0] = translatePath(args[0]);
        if ((name === 'renameSync' || name === 'linkSync' || name === 'symlinkSync' || name === 'rename' || name === 'symlink') && args.length > 1) {
          args[1] = translatePath(args[1]);
        }
        return Reflect.apply(orig, this, args);
      });
    }
    patch(fs, 'open', orig => async function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      const handle = await (Reflect.apply(orig, this, args) as Promise<nodeFs.promises.FileHandle>);
      const origStat = handle.stat.bind(handle);
      handle.stat = ((...statArgs: Parameters<typeof handle.stat>) =>
        Promise.resolve(origStat(...statArgs)).then(rewriteStat)) as typeof handle.stat;
      return handle;
    });
    syncBuiltinESMExports();
    return {
      restore() {
        for (const [owner, name, orig] of originals.reverse()) Reflect.set(owner, name, orig);
        syncBuiltinESMExports();
      },
      bump(files: readonly string[]) {
        const before = files.map(file => nodeFs.lstatSync(file, { bigint: true }));
        shift += 3n;
        for (const [index, file] of files.entries()) {
          const after = nodeFs.lstatSync(file, { bigint: true });
          expect(after.dev).not.toBe(before[index]!.dev);
          expect([after.ino, after.birthtimeNs]).toEqual([before[index]!.ino, before[index]!.birthtimeNs]);
        }
      },
    };
  }

  it.skipIf(process.platform === 'win32')('completed workspace move stays usable across multiple reboot st_dev changes and rejects replaced target or same-run dev drift', async () => {
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    closeDb();
    const workspace = path.join(owner, 'bots', bot, 'workspace');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'note.txt'), 'buddy-data');
    await requestWorkspaceMove(owner, bot, target, () => {});
    const journals = path.join(owner, 'workspace-migrations');
    const journal = path.join(journals, (await fs.readdir(journals)).find(name => name.endsWith('.json'))!);
    const rawReceipt = JSON.parse(await fs.readFile(journal, 'utf8'));
    delete rawReceipt.processIdentity;
    await fs.writeFile(journal, JSON.stringify({ ...rawReceipt, processToken: 'previous-process', pid: 2147483000 }));
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    closeDb();

    const dev = installVitestDevRenumbering(root);
    try {
      for (let reboot = 0; reboot < 2; reboot += 1) {
        dev.bump([target]);
        configureUserDataDir(path.join(root, `__reboot_${reboot}__`));
        configureUserDataDir(root);
        await expect(ensureReady(user)).resolves.toEqual({ ready: true });
        await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
        const resources = await captureWorkspaceResources(owner, bot);
        expect(resources.directory).toBe(await fs.realpath(target));
        resources.assertCurrent();
        closeDb();
      }

      const resources = await captureWorkspaceResources(owner, bot);
      resources.assertCurrent();
      dev.bump([target]);
      expect(() => resources.assertCurrent()).toThrow();

      configureUserDataDir(path.join(root, '__reboot_replace__'));
      configureUserDataDir(root);
      await fs.rename(target, `${target}.orig`);
      await fs.mkdir(target);
      await expect(assertWorkspaceMoveReady(owner, bot)).rejects.toThrow('MOVED_WORKSPACE_UNAVAILABLE');
    } finally {
      dev.restore();
    }
  });

  it.skipIf(process.platform === 'win32')('pending scheduled workspace move completes on ensureReady after reboot st_dev change and previously failed-after-reboot move keeps original workspace usable', async () => {
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    closeDb();
    const workspace = path.join(owner, 'bots', bot, 'workspace');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'note.txt'), 'buddy-data');
    await requestWorkspaceMove(owner, bot, target, () => {});
    const journals = path.join(owner, 'workspace-migrations');
    const journal = path.join(journals, (await fs.readdir(journals)).find(name => name.endsWith('.json'))!);
    const rawReceipt = JSON.parse(await fs.readFile(journal, 'utf8'));
    delete rawReceipt.processIdentity;
    await fs.writeFile(journal, JSON.stringify({ ...rawReceipt, processToken: 'previous-process', pid: 2147483000 }));
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });

    const dev = installVitestDevRenumbering(root);
    try {
      dev.bump([workspace, path.dirname(target)]);
      configureUserDataDir(path.join(root, '__reboot_pending__'));
      configureUserDataDir(root);
      await expect(ensureReady(user)).resolves.toEqual({ ready: true });
      await expect(workspaceMoveStatus(owner, bot)).resolves.toMatchObject({ phase: 'completed', workspaceAvailable: true });
      closeDb();

      const botFailed = 'failed-after-reboot-buddy';
      const failedWorkspace = path.join(owner, 'bots', botFailed, 'workspace');
      const failedTarget = path.join(root, 'external', botFailed);
      await fs.mkdir(failedWorkspace, { recursive: true });
      await fs.writeFile(path.join(failedWorkspace, 'keep.txt'), 'original');
      await requestWorkspaceMove(owner, botFailed, failedTarget, () => {});
      const failedJournal = path.join(journals, (await fs.readdir(journals)).find(name => name.endsWith('.json') && name !== path.basename(journal))!);
      const failedReceipt = JSON.parse(await fs.readFile(failedJournal, 'utf8'));
      await fs.writeFile(failedJournal, JSON.stringify({ ...failedReceipt, phase: 'failed', error: 'SOURCE_PATH_CHANGED' }));

      dev.bump([failedWorkspace]);
      configureUserDataDir(path.join(root, '__reboot_failed__'));
      configureUserDataDir(root);
      await expect(ensureReady(user)).resolves.toEqual({ ready: true });
      await expect(workspaceMoveStatus(owner, botFailed)).resolves.toMatchObject({ phase: 'failed', workspaceAvailable: true });
      await expect(fs.lstat(failedTarget)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(assertWorkspaceMoveReady(owner, botFailed)).resolves.toBeUndefined();
      const failedResources = await captureWorkspaceResources(owner, botFailed);
      expect(failedResources.directory).toBe(failedWorkspace);
      await expect(requestWorkspaceMove(owner, botFailed, failedTarget, () => {})).resolves.toMatchObject({ phase: 'pending', workspaceAvailable: true });
    } finally {
      dev.restore();
    }
  });

  it.skipIf(process.platform === 'win32')('provisioned decoupled workspace recovers missing symlink after reboot st_dev change and rejects replaced target', async () => {
    const customRoot = path.join(root, 'custom-workspaces');
    await fs.mkdir(customRoot, { recursive: true });
    await provisionDecoupledWorkspace(owner, bot, customRoot);
    const workspace = path.join(owner, 'bots', bot, 'workspace');
    const physicalTarget = await fs.realpath(workspace);
    await fs.unlink(workspace);

    const dev = installVitestDevRenumbering(root);
    try {
      dev.bump([customRoot, physicalTarget]);
      configureUserDataDir(path.join(root, '__reboot_provisioned__'));
      configureUserDataDir(root);
      await expect(recoverProvisionedWorkspace(owner, bot)).resolves.toBe(true);
      await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();

      await fs.unlink(workspace);
      await fs.rename(physicalTarget, `${physicalTarget}.orig`);
      await fs.mkdir(physicalTarget);
      await expect(recoverProvisionedWorkspace(owner, bot)).rejects.toThrow('MOVED_WORKSPACE_UNAVAILABLE');
    } finally {
      dev.restore();
    }
  });

  it.skipIf(process.platform === 'win32')('workspace move interrupted in switching phase recovers cleanly after reboot st_dev change and still blocks when backup is replaced', async () => {
    await expect(ensureReady(user)).resolves.toEqual({ ready: true });
    closeDb();
    const workspace = path.join(owner, 'bots', bot, 'workspace');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'note.txt'), 'buddy-data');
    await requestWorkspaceMove(owner, bot, target, () => {});
    const journals = path.join(owner, 'workspace-migrations');
    const journal = path.join(journals, (await fs.readdir(journals)).find(name => name.endsWith('.json'))!);
    const rawReceipt = JSON.parse(await fs.readFile(journal, 'utf8'));
    delete rawReceipt.processIdentity;
    const backupDir = path.join(path.dirname(workspace), `.workspace-before-move-${rawReceipt.id}`);
    await fs.rename(workspace, backupDir);
    await fs.writeFile(journal, JSON.stringify({
      ...rawReceipt,
      phase: 'switching',
      processToken: 'previous-process',
      pid: 2147483000,
    }));
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });

    const dev = installVitestDevRenumbering(root);
    try {
      dev.bump([backupDir]);
      configureUserDataDir(path.join(root, '__reboot_switch__'));
      configureUserDataDir(root);
      await expect(ensureReady(user)).resolves.toEqual({ ready: true });
      await expect(fs.readFile(path.join(workspace, 'note.txt'), 'utf8')).resolves.toBe('buddy-data');
      await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
      closeDb();

      await fs.rename(workspace, `${backupDir}.orig`);
      await fs.mkdir(backupDir);
      await fs.writeFile(journal, JSON.stringify({
        ...rawReceipt,
        phase: 'switching',
        processToken: 'previous-process',
        pid: 2147483000,
      }));
      await expect(ensureReady(user)).resolves.toMatchObject({
        ready: false,
        error: { code: 'DB_INIT_FAILED', message: expect.stringContaining('WORKSPACE_MOVE_RECOVERY_REQUIRED') },
      });
    } finally {
      dev.restore();
    }
  });
});
