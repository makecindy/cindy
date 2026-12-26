import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { botProfileDir } from '../botProfileFolder.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { scanAtBuddyFiles, withAtBuddyFiles } from '../atBuddyFiles.js';

const fixture = vi.hoisted(() => ({
  root: '', owner: 'owner-a', pending: false, afterScan: () => {},
  db: null as { client: { drizzle: ReturnType<typeof drizzle> } } | null,
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => fixture.owner,
  getActiveAppSession: () => ({ dataOwnerId: fixture.owner }),
  isAppSessionBoundaryPending: () => fixture.pending,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(fixture.root, 'owners', fixture.owner, ...parts),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => fixture.db,
  getDbClient: () => fixture.db?.client,
}));
vi.mock('@cindy/maker-core/at-resources', async (original) => {
  const actual = await original<typeof import('@cindy/maker-core/at-resources')>();
  return { ...actual, scanWorkspaceFileResources: async (...args: Parameters<typeof actual.scanWorkspaceFileResources>) => {
    const result = await actual.scanWorkspaceFileResources(...args);
    fixture.afterScan();
    return result;
  } };
});

describe('scanAtBuddyFiles', () => {
  let sqlite: Database.Database;
  let workspace: string;
  beforeEach(async () => {
    fixture.owner = 'owner-a';
    fixture.pending = false;
    fixture.afterScan = () => {};
    fixture.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-buddy-at-')));
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, source TEXT, status TEXT, remote_host_id TEXT, agent_device_id TEXT, extra_dirs TEXT);
      CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
      INSERT INTO bot_profiles VALUES ('buddy-a', 'active');
      INSERT INTO bot_session_links VALUES ('buddy-a', 'local-buddy', 'canonical', NULL);
    `);
    fixture.db = { client: { drizzle: drizzle(sqlite) } };
    workspace = path.join(botProfileDir(path.join(fixture.root, 'owners', fixture.owner), 'buddy-a'), 'workspace');
    await fs.mkdir(workspace, { recursive: true });
  });
  afterEach(async () => {
    fixture.db = null;
    sqlite.close();
    await fs.rm(fixture.root, { recursive: true, force: true });
  });

  function session(extraDirs: string[] = []) {
    sqlite.prepare(`INSERT INTO sessions VALUES (?, ?, 'bot', 'active', NULL, NULL, ?)`).run('local-buddy', workspace, JSON.stringify(extraDirs));
  }

  function search(workingDir = workspace, sessionId = 'local-buddy') {
    return scanAtBuddyFiles({ sessionId, workingDir, query: 'report' }, new AbortController().signal);
  }

  async function searchPaths() {
    return (await search()).items.map(item => item.relPath);
  }

  function register(...directories: string[]) {
    for (const directory of directories) sqlite.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(directory);
  }

  async function folder(...segments: string[]) {
    const directory = path.join(fixture.root, ...segments);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'report.md'), directory);
    return directory;
  }

  function link(...directories: { path: string; deviceId?: string }[]) {
    return fs.writeFile(path.join(path.dirname(workspace), 'workbench.json'), JSON.stringify({ directories }));
  }

  it('searches registered linked and reference folders but not sensitive folders, other accounts, other devices or the workspace', async () => {
    const linked = await folder('linked');
    const reference = await folder('reference');
    const remote = await folder('remote');
    const sensitive = await folder('.ssh');
    const otherOwner = await folder('owners', 'owner-b');
    await fs.writeFile(path.join(workspace, 'report.md'), 'old backup');
    register(linked, reference, remote, sensitive, otherOwner, workspace);
    session([reference, otherOwner]);
    await link({ path: linked }, { path: remote, deviceId: 'other-device' }, { path: sensitive }, { path: workspace });
    expect((await search()).items.map(({ relPath, sourceLabel, sourceRelativePath }) => ({ relPath, sourceLabel, sourceRelativePath }))).toEqual([
      { relPath: path.join(linked, 'report.md'), sourceLabel: 'linked', sourceRelativePath: 'report.md' },
      { relPath: path.join(reference, 'report.md'), sourceLabel: 'reference', sourceRelativePath: 'report.md' },
    ]);
    await link();
    expect(await searchPaths()).toEqual([path.join(reference, 'report.md')]);
  });

  it('refuses linked and reference folders until this account registers them', async () => {
    const linked = await folder('linked');
    const reference = await folder('reference');
    session([reference]);
    await link({ path: linked });
    expect(await searchPaths()).toEqual([]);
    register(linked);
    expect(await searchPaths()).toEqual([path.join(linked, 'report.md')]);
    register(reference);
    expect(await searchPaths()).toEqual([path.join(linked, 'report.md'), path.join(reference, 'report.md')]);
    sqlite.exec('DELETE FROM recent_workdirs');
    expect(await searchPaths()).toEqual([]);
  });

  it('refuses folder aliases and parent segments and does not follow links out of a folder', async () => {
    const linked = await folder('linked');
    const outside = await folder('outside');
    const alias = path.join(fixture.root, 'alias');
    await fs.symlink(outside, alias, 'junction');
    await fs.symlink(outside, path.join(linked, 'escape'), 'junction');
    register(linked, alias, outside);
    session([alias]);
    await link({ path: linked }, { path: `${linked}${path.sep}..${path.sep}outside` });
    expect(await searchPaths()).toEqual([path.join(linked, 'report.md')]);
  });

  it('leaves out sensitive folders, other accounts and the workspace inside a registered parent folder', async () => {
    await folder('nested', '.aws');
    await folder('owners', 'owner-b', 'exports');
    await fs.writeFile(path.join(workspace, 'report.md'), 'old backup');
    const own = await folder('nested');
    register(fixture.root);
    session();
    await link({ path: fixture.root });
    expect(await searchPaths()).toEqual([path.join(own, 'report.md')]);
  });

  it('requires the persisted local buddy binding and stops at an account boundary', async () => {
    const reference = await folder('reference');
    register(reference);
    session([reference]);
    const none = { items: [], truncated: false };
    expect(await search(reference)).toEqual(none);
    expect(await search(workspace, 'other-session')).toEqual(none);
    for (const [change, restore] of [
      ["UPDATE sessions SET remote_host_id = 'ssh-host'", 'UPDATE sessions SET remote_host_id = NULL'],
      ["UPDATE sessions SET source = 'desktop'", "UPDATE sessions SET source = 'bot'"],
      ["UPDATE bot_session_links SET role = 'group'", "UPDATE bot_session_links SET role = 'canonical'"],
      ['UPDATE bot_session_links SET archived_at = 1', 'UPDATE bot_session_links SET archived_at = NULL'],
      ["UPDATE bot_profiles SET status = 'archived'", "UPDATE bot_profiles SET status = 'active'"],
      ["INSERT INTO bot_profiles VALUES ('buddy-b', 'active'); UPDATE bot_session_links SET bot_id = 'buddy-b'",
        "UPDATE bot_session_links SET bot_id = 'buddy-a'"],
    ]) {
      sqlite.exec(change);
      expect(await search(), change).toEqual(none);
      sqlite.exec(restore);
    }
    sqlite.exec("UPDATE sessions SET agent_device_id = 'other-device'");
    expect(await searchPaths()).toEqual([path.join(reference, 'report.md')]);
    fixture.pending = true;
    expect(await search()).toEqual(none);
  });

  it.each([
    ['the registration is removed', () => sqlite.exec('DELETE FROM recent_workdirs')],
    ['the account changes', () => { fixture.owner = 'owner-b'; }],
    ['the account database changes', () => { fixture.db = { client: fixture.db!.client }; }],
  ])('discards results when %s during the search', async (_label, change) => {
    const linked = await folder('linked');
    register(linked);
    session();
    await link({ path: linked });
    expect(await searchPaths()).toEqual([path.join(linked, 'report.md')]);
    fixture.afterScan = change;
    expect(await searchPaths()).toEqual([]);
  });

  it('keeps a file whose name matches when many looser matches come first', async () => {
    const linked = await folder('linked', 'docs');
    const root = path.dirname(linked);
    for (let index = 0; index < 40; index += 1) await fs.writeFile(path.join(root, `renderer-export-${index}.ts`), '');
    register(root);
    session();
    await link({ path: root });
    const result = await search();
    expect(result.items).toHaveLength(32);
    expect(result.items[0]?.relPath).toBe(path.join(linked, 'report.md'));
    expect(result.truncated).toBe(true);
  });

  it('discards a folder unregistered while another folder is searched', async () => {
    const first = await folder('first');
    const second = await folder('second');
    register(first, second);
    session();
    await link({ path: first }, { path: second });
    let scans = 0;
    fixture.afterScan = () => {
      scans += 1;
      if (scans === 2) sqlite.prepare('DELETE FROM recent_workdirs WHERE path = ?').run(first);
    };
    expect(await searchPaths()).toEqual([path.join(second, 'report.md')]);
  });

  describe('withAtBuddyFiles', () => {
    const unregistered = { success: false, error: 'Register this project directory to scan resources', items: [], truncated: false };
    const request = () => ({ sessionId: 'local-buddy', workingDir: workspace, query: 'report' });

    beforeEach(async () => {
      const linked = await folder('linked');
      register(linked);
      session();
      await link({ path: linked });
    });

    it('adds the folders for a local buddy query within the requested limit', async () => {
      const item = { type: 'file' as const, name: 'report.md', relPath: 'report.md' };
      const buddyItem = expect.objectContaining({ relPath: path.join(fixture.root, 'linked', 'report.md') });
      expect(await withAtBuddyFiles('codex', request(), Promise.resolve(unregistered)))
        .toEqual({ success: true, items: [buddyItem], truncated: false });
      expect(await withAtBuddyFiles('codex', request(), Promise.resolve({ success: true, items: [item], truncated: false })))
        .toEqual({ success: true, items: [item, buddyItem], truncated: false });
      expect(await withAtBuddyFiles('codex', { ...request(), cap: 1 }, Promise.resolve({ success: true, items: [item], truncated: false })))
        .toEqual({ success: true, items: [buddyItem], truncated: true });
    });

    it('discards folders unregistered while the workspace scan is still running', async () => {
      const workspaceScan = new Promise<typeof unregistered>(resolve => {
        fixture.afterScan = () => {
          // real-wait: 产品代码没有“开始等项目搜索”的信号，留出时间让伙伴目录先搜完
          setTimeout(() => {
            sqlite.exec('DELETE FROM recent_workdirs');
            resolve(unregistered);
          }, 50);
        };
      });
      expect(await withAtBuddyFiles('codex', request(), workspaceScan)).toBe(unregistered);
    });

    it('leaves remote devices, shared-task guests and incomplete requests on the original result', async () => {
      for (const context of [
        { controllerDeviceId: 'own-phone' },
        { controllerDeviceId: 'guest', sharedTask: {} },
      ]) {
        const invoke = { channel: 'maker:scan-at-resources', ...context } as unknown as Parameters<typeof runDeviceLinkInvokeContext>[0];
        expect(await runDeviceLinkInvokeContext(invoke, () => withAtBuddyFiles('codex', request(), Promise.resolve(unregistered))))
          .toBe(unregistered);
      }
      for (const change of [{ sessionId: undefined }, { sessionId: 'x'.repeat(257) }, { query: ' ' }, { cap: 0 },
        { workingDir: `${workspace}${path.sep}..${path.sep}workspace` }]) {
        expect(await withAtBuddyFiles('codex', { ...request(), ...change }, Promise.resolve(unregistered))).toBe(unregistered);
      }
      expect(await withAtBuddyFiles('other', request(), Promise.resolve(unregistered))).toBe(unregistered);
    });
  });
});
