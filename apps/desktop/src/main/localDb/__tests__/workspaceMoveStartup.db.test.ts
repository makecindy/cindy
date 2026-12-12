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
import { requestWorkspaceMove, workspaceMoveStatus } from '../../workspace-migration/service.js';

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

  it.each(['owners', 'owner', 'journal'])('blocks startup when the %s directory inside the profile is redirected', async segment => {
    const outside = path.join(root, 'other-profile');
    const redirected = segment === 'owners' ? path.dirname(owner) : segment === 'owner' ? owner : path.join(owner, 'workspace-migrations');
    await fs.mkdir(outside);
    await fs.mkdir(path.dirname(redirected), { recursive: true });
    await fs.symlink(outside, redirected, directoryLink);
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
