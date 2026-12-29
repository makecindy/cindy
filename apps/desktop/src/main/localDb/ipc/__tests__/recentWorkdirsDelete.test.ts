import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  webContentsSend: null as ReturnType<typeof vi.fn> | null,
  tx: null as ((name: string, args: unknown) => Promise<unknown>) | null,
  catalogPush: vi.fn(),
  hiddenProjectKeys: [] as string[],
  ownerStamp: { dataOwnerId: 'test-owner', ownerGeneration: 1 },
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, handler);
    }),
  },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: h.webContentsSend } }],
  },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db, tx: h.tx }),
}));
vi.mock('../../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerStamp: h.ownerStamp }),
  isDataOwnerBroadcastScopeCurrent: () => true,
  tapWindowBroadcast: h.catalogPush,
}));
vi.mock('../../../sidebarSettingsStoreCore.js', () => ({
  loadSidebarSettingsSnapshot: () => ({ hiddenProjectKeys: h.hiddenProjectKeys }),
}));

import { tx as runDbTx } from '../../worker/opHandlers/tx';
import { hasRecentWorkdir, registerRecentWorkdirsIpc, removeRecentWorkdir } from '../recentWorkdirs';

function createDb(): void {
  h.sqlite?.close();
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE recent_workdirs (
      path TEXT PRIMARY KEY NOT NULL,
      last_used_at INTEGER NOT NULL
    );
    CREATE INDEX idx_recent_workdirs_last_used_at ON recent_workdirs(last_used_at);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      working_dir TEXT,
      project_dir TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      remote_host_id TEXT,
      orca_role TEXT,
      orca_remote_lead TEXT,
      agent_kind TEXT NOT NULL DEFAULT 'cc'
    );
  `);
  h.sqlite = sqlite;
  h.db = drizzle(sqlite);
  h.tx = async (name: string, args: unknown) => runDbTx(sqlite, { name, args });
}

function seed(path: string, lastUsedAt: number): void {
  h.sqlite!.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(
    path,
    lastUsedAt,
  );
}

function rows(): Array<{ path: string }> {
  return h.sqlite!.prepare('SELECT path FROM recent_workdirs ORDER BY path').all() as Array<{
    path: string;
  }>;
}

async function invoke(channel: string, input?: unknown): Promise<unknown> {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return handler({}, input);
}

const existingDir = mkdtempSync(join(tmpdir(), 'recent-workdirs-test-'));

afterAll(() => {
  rmSync(existingDir, { recursive: true, force: true });
  h.sqlite?.close();
});

describe('local-db:recent-workdirs:remove', () => {
  beforeEach(() => {
    h.handlers.clear();
    h.catalogPush.mockClear();
    h.webContentsSend = vi.fn();
    createDb();
    registerRecentWorkdirsIpc();
  });

  it('deletes the row by exact normalized path and broadcasts to windows', async () => {
    seed('/repo/project-a', 1000);
    seed('/repo/project-b', 2000);

    const res = (await invoke('local-db:recent-workdirs:remove', {
      path: '/repo/project-a',
    })) as { deleted: boolean };

    expect(res.deleted).toBe(true);
    expect(rows()).toEqual([{ path: '/repo/project-b' }]);
    expect(h.webContentsSend).toHaveBeenCalledWith('local-db:recent-workdirs:changed', {
      path: '/repo/project-a',
    });
    expect(h.catalogPush).toHaveBeenCalledExactlyOnceWith('local-db:recent-workdirs:changed', {}, h.ownerStamp);
  });

  it('normalizes separators and trailing slashes before deleting', async () => {
    seed('E:/foo/bar', 1000);

    const res = (await invoke('local-db:recent-workdirs:remove', {
      path: 'E:\\foo\\bar\\',
    })) as { deleted: boolean };

    expect(res.deleted).toBe(true);
    expect(rows()).toEqual([]);
  });

  it('removes every legacy Windows casing variant for the same drive/UNC identity', async () => {
    seed('D:/Work/Project-A', 1_000);
    seed('d:/work/project-a', 2_000);
    seed('//Server/Share/Project-B', 3_000);
    seed('//server/share/project-b', 4_000);

    await removeRecentWorkdir('D:\\WORK\\PROJECT-A', 'win32');
    await removeRecentWorkdir('\\\\SERVER\\SHARE\\PROJECT-B', 'win32');

    expect(rows()).toEqual([]);
  });

  it('removes every non-ASCII Windows casing variant for the same identity', async () => {
    seed('D:/École/Project-A', 1_000);
    seed('d:/école/project-a', 2_000);

    await removeRecentWorkdir('D:/ÉCOLE/PROJECT-A', 'win32');

    expect(rows()).toEqual([]);
  });

  it('does not fold POSIX path casing when removing on Windows', async () => {
    seed('/Workspace/Project-A', 1_000);
    seed('/workspace/project-a', 2_000);

    await invoke('local-db:recent-workdirs:remove', { path: '/Workspace/Project-A' });

    expect(rows()).toEqual([{ path: '/workspace/project-a' }]);
  });

  it('is idempotent: missing path resolves deleted:false without broadcasting', async () => {
    const res = (await invoke('local-db:recent-workdirs:remove', {
      path: '/not/in/table',
    })) as { deleted: boolean };
    expect(res.deleted).toBe(false);
    expect(h.webContentsSend).not.toHaveBeenCalled();
    expect(h.catalogPush).not.toHaveBeenCalled();
  });

  it('rejects non-string / blank path with INVALID_PARAMS', async () => {
    await expect(invoke('local-db:recent-workdirs:remove', { path: 42 })).rejects.toThrow(
      /INVALID_PARAMS/,
    );
    await expect(invoke('local-db:recent-workdirs:remove', undefined)).rejects.toThrow(
      /INVALID_PARAMS/,
    );
    await expect(invoke('local-db:recent-workdirs:remove', { path: '   ' })).rejects.toThrow(
      /INVALID_PARAMS/,
    );
  });

  it('treats managed-worktree path as no-op (normalize returns null)', async () => {
    seed('/repo/project-a', 1000);
    const res = (await invoke('local-db:recent-workdirs:remove', {
      path: '/repo/.cindy-worktrees/task-x',
    })) as { deleted: boolean };
    expect(res.deleted).toBe(false);
    expect(rows()).toEqual([{ path: '/repo/project-a' }]);
  });
});

describe('local-db:recent-workdirs:list exists probe', () => {
  it('reports host-hidden projects without removing the existing directory record', async () => {
    const path = existingDir.replace(/\\/g, '/');
    seed(path, 1);
    h.hiddenProjectKeys = [`local:${path}`];
    try {
      expect(await invoke('local-db:recent-workdirs:list')).toEqual([
        expect.objectContaining({ path, exists: true, hidden: true }),
      ]);
      h.hiddenProjectKeys = [];
      expect(await invoke('local-db:recent-workdirs:list')).toEqual([
        expect.not.objectContaining({ hidden: true }),
      ]);
      expect(rows()).toEqual([{ path }]);
    } finally {
      h.hiddenProjectKeys = [];
    }
  });
  beforeEach(() => {
    h.handlers.clear();
    createDb();
    registerRecentWorkdirsIpc();
  });

  it('marks live dirs exists:true; vanished paths and plain files exists:false', async () => {
    const filePath = join(existingDir, 'not-a-dir.txt');
    writeFileSync(filePath, 'x');
    seed(existingDir.replace(/\\/g, '/'), 3000);
    seed(filePath.replace(/\\/g, '/'), 2000);
    seed('/definitely/not/a/real/dir/xyz', 1000);

    const list = (await invoke('local-db:recent-workdirs:list')) as Array<{
      path: string;
      lastUsedAt: string;
      exists: boolean;
    }>;

    expect(list).toHaveLength(3);
    expect(list[0].exists).toBe(true);
    expect(list[1].exists).toBe(false);
    expect(list[2].exists).toBe(false);
    expect(typeof list[0].lastUsedAt).toBe('string');
  });

  it('returns every explicitly retained project instead of truncating at ten', async () => {
    for (let i = 0; i < 14; i += 1) {
      seed(`/not-mounted/project-${i}`, 1_000 + i);
    }

    const list = (await invoke('local-db:recent-workdirs:list')) as Array<{ path: string }>;

    expect(list).toHaveLength(14);
    expect(list[0]?.path).toBe('/not-mounted/project-13');
    expect(list[13]?.path).toBe('/not-mounted/project-0');
  });

  it('does not let hidden workers supply project agent-kind history', async () => {
    seed('/workspace/shared', 1_786_500_000_000);
    h.sqlite!.exec(`
      INSERT INTO sessions (id, working_dir, agent_kind, orca_role, orca_remote_lead)
      VALUES ('ordinary', '/workspace/shared', 'cc', NULL, NULL),
             ('worker', '/workspace/shared', 'codex', 'worker', NULL),
             ('remote-worker', '/workspace/shared', 'pi', NULL, '{"leadDeviceId":"lead-1","leadDeviceName":"Lead","leadSessionId":"lead-s","leadTitle":"Lead","workerLabel":"worker"}');
    `);

    expect(await invoke('local-db:recent-workdirs:list')).toEqual([
      expect.objectContaining({ path: '/workspace/shared', knownAgentKinds: ['cc'] }),
    ]);
  });

  it('retains agent-kind history after the last project session is soft-deleted', async () => {
    seed('/workspace/codex-only', 1_786_500_000_000);
    h.sqlite!.prepare(
      `INSERT INTO sessions (id, working_dir, status, workspace_kind, remote_host_id, agent_kind)
         VALUES (?, ?, 'active', 'project', NULL, 'codex')`,
    ).run('codex-session', '/workspace/codex-only');
    h.sqlite!.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run('codex-session');

    const list = (await invoke('local-db:recent-workdirs:list')) as Array<{
      path: string;
      knownAgentKinds: string[];
    }>;

    expect(list).toEqual([
      expect.objectContaining({
        path: '/workspace/codex-only',
        knownAgentKinds: ['codex'],
      }),
    ]);
  });
});

describe('hasRecentWorkdir writable-grant membership', () => {
  beforeEach(() => {
    createDb();
    seed('/u/proj', 1);
  });

  it.each([
    ['/u/proj', true],
    ['/u/proj/', false],
    ['/u/PROJ', false],
    ['/u/proj/sub', false],
    ['/u/proj/.cindy-worktrees/feature', false],
  ])('%s → %s', async (path, expected) => {
    await expect(hasRecentWorkdir(path)).resolves.toBe(expected);
  });
});
