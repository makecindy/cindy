import fs from 'node:fs/promises';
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
import { captureWorkspaceResources, provisionDecoupledWorkspace, requestWorkspaceMove, workspaceMoveStatus } from '../../workspace-migration/service.js';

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
});
