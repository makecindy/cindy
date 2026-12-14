import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readEngineSessionUsage } from '../engineSessionUsageCore';

function createTestDb() {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, working_dir TEXT, status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT, agent_kind TEXT NOT NULL, remote_host_id TEXT, agent_device_id TEXT,
      cleared_at INTEGER, user_send_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, agent_meta TEXT, created_at INTEGER NOT NULL);
  `);
  return {
    raw,
    query: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => raw.prepare(sql).all(...params) as T[],
  };
}

function writeSizedFile(filePath: string, bytes: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 0x61));
}

describe('readEngineSessionUsage', () => {
  let rootDir = '';
  let userDataDir = '';
  let dbDir = '';
  let dbFilePath = '';
  let db: ReturnType<typeof createTestDb>;

  beforeEach(() => {
    rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-session-usage-')));
    userDataDir = path.join(rootDir, 'profile');
    dbDir = path.join(userDataDir, 'local-db');
    dbFilePath = path.join(dbDir, 'cindy-owner.db');
    writeSizedFile(dbFilePath, 2048);
    db = createTestDb();
  });

  afterEach(() => {
    db.raw.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('sizes Claude Code, Codex, and Pi files via stat only without reading transcript bodies', async () => {
    const ccId1 = '11111111-1111-4111-8111-111111111111';
    const ccId2 = '22222222-2222-4222-8222-222222222222';
    const ccConfigDir = path.join(rootDir, 'claude-config');
    const ccFile1 = path.join(ccConfigDir, 'projects', 'proj-a', `${ccId1}.jsonl`);
    const ccFile2 = path.join(ccConfigDir, 'projects', 'proj-a', `${ccId2}.jsonl`);
    const codexFile = path.join(rootDir, 'codex', 'rollout-1.jsonl');
    const piFile = path.join(rootDir, 'pi', 'session-1.jsonl');
    writeSizedFile(ccFile1, 1200);
    writeSizedFile(ccFile2, 300);
    writeSizedFile(codexFile, 4000);
    writeSizedFile(piFile, 800);

    const ins = db.raw.prepare(
      `INSERT INTO sessions (id, title, working_dir, status, sdk_session_id, agent_kind, remote_host_id, agent_device_id, user_send_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1000, ?)`,
    );
    ins.run('s-cc', 'Claude Session', '/repo/a', 'active', ccId1, 'cc', '', '  ', 2000, 1500);
    ins.run('s-codex', 'Codex Session', '/repo/b', 'archived', 'thread-codex-1', 'codex', null, null, 3000, 2500);
    ins.run('s-pi', 'Pi Session', '/repo/c', 'active', piFile, 'pi', null, null, null, 4000);
    ins.run('s-remote', 'Remote Session', '/repo/r', 'active', piFile, 'pi', 'ssh-1', null, null, 5000);
    db.raw.prepare(`INSERT INTO messages (id, session_id, agent_meta, created_at) VALUES (?, ?, ?, ?)`).run(
      'm-1', 's-cc', JSON.stringify({ sdkSessionId: ccId2 }), 1200,
    );

    const readFileSpy = vi.spyOn(fsp, 'readFile');
    const result = await readEngineSessionUsage({
      db, userDataDir, ownerId: 'owner-1', dbFilePath,
      findClaudeSessionJsonl: async (sid, _w, projectsRoot) => {
        const candidate = path.join(projectsRoot, 'proj-a', `${sid}.jsonl`);
        return fs.existsSync(candidate) ? candidate : null;
      },
      defaultClaudeConfigDirCandidates: () => [ccConfigDir],
      readBoundClaudeConfigDir: () => undefined,
      locateCodexRolloutPath: async (threadId) => (threadId === 'thread-codex-1' ? codexFile : null),
    });

    expect(readFileSpy.mock.calls.filter(([file]) => [ccFile1, ccFile2, codexFile, piFile].includes(String(file)))).toHaveLength(0);
    expect(result).toEqual({
      success: true, totalBytes: 6300, reclaimableBytes: 6300, sharedOrAmbiguousBytes: 0,
      totalFiles: 4, sessionCount: 3, backups: { bytes: 0, fileCount: 0 },
      sessions: [
        { sessionId: 's-codex', title: 'Codex Session', agentKind: 'codex', status: 'archived', lastActivityAt: 3000, bytes: 4000, fileCount: 1, hasSharedFiles: false },
        { sessionId: 's-cc', title: 'Claude Session', agentKind: 'cc', status: 'active', lastActivityAt: 2000, bytes: 1500, fileCount: 2, hasSharedFiles: false },
        { sessionId: 's-pi', title: 'Pi Session', agentKind: 'pi', status: 'active', lastActivityAt: 4000, bytes: 800, fileCount: 1, hasSharedFiles: false },
      ],
    });
  });

  it('deduplicates shared files and excludes shared, hardlinked, and deleted-only files from reclaimable totals', async () => {
    const sharedPi = path.join(rootDir, 'pi', 'shared.jsonl');
    const uniquePi = path.join(rootDir, 'pi', 'unique.jsonl');
    const hardlinkBase = path.join(rootDir, 'pi', 'hardlinked-a.jsonl');
    const deletedOnlyPi = path.join(rootDir, 'pi', 'deleted-only.jsonl');
    writeSizedFile(sharedPi, 5000);
    writeSizedFile(uniquePi, 1000);
    writeSizedFile(hardlinkBase, 700);
    fs.linkSync(hardlinkBase, path.join(rootDir, 'pi', 'hardlinked-b.jsonl'));
    writeSizedFile(deletedOnlyPi, 900);

    const ins = db.raw.prepare(`INSERT INTO sessions (id, title, status, sdk_session_id, agent_kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'pi', 1000, ?)`);
    ins.run('s-a', 'Alpha', 'active', sharedPi, 2000);
    ins.run('s-b', 'Beta', 'active', sharedPi, 3000);
    ins.run('s-c', 'Gamma', 'active', uniquePi, 4000);
    ins.run('s-d', 'Delta', 'active', hardlinkBase, 5000);
    ins.run('s-deleted', 'Deleted', 'deleted', deletedOnlyPi, 6000);
    ins.run('s-relative', 'Relative', 'active', 'relative/not-owned.jsonl', 7000);
    db.raw.prepare(`INSERT INTO messages (id, session_id, agent_meta, created_at) VALUES (?, ?, ?, ?)`).run('m-dup', 's-c', JSON.stringify({ sdkSessionId: uniquePi }), 1100);

    const result = await readEngineSessionUsage({
      db, userDataDir, ownerId: 'owner-1', dbFilePath,
      findClaudeSessionJsonl: async () => null, defaultClaudeConfigDirCandidates: () => [],
      readBoundClaudeConfigDir: () => undefined, locateCodexRolloutPath: async () => null,
    });
    expect({ totalBytes: result.totalBytes, reclaimableBytes: result.reclaimableBytes, sharedOrAmbiguousBytes: result.sharedOrAmbiguousBytes, totalFiles: result.totalFiles, sessionCount: result.sessionCount }).toEqual({
      totalBytes: 7600, reclaimableBytes: 1000, sharedOrAmbiguousBytes: 6600, totalFiles: 4, sessionCount: 4,
    });
    expect(result.sessions.map((row) => [row.sessionId, row.bytes, row.hasSharedFiles])).toEqual([
      ['s-b', 5000, true], ['s-a', 5000, true], ['s-c', 1000, false], ['s-d', 700, true],
    ]);
  });

  it('measures database backups separately from engine session usage and deduplicates indexed custom backups', async () => {
    const piFile = path.join(rootDir, 'pi', 'solo.jsonl');
    writeSizedFile(piFile, 1500);
    db.raw.prepare(`INSERT INTO sessions (id, title, status, sdk_session_id, agent_kind, created_at, updated_at) VALUES ('s-solo', 'Solo', 'active', ?, 'pi', 1000, 2000)`).run(piFile);
    const defaultBackup = `${dbFilePath}.slimming-backup`;
    const customBackup = path.join(rootDir, 'custom-backups', 'cindy-owner.db.slimming-backup');
    const unrelatedFile = path.join(dbDir, 'other-owner.db.slimming-backup');
    writeSizedFile(defaultBackup, 10000);
    writeSizedFile(`${defaultBackup}-wal`, 500);
    writeSizedFile(`${dbFilePath}.bak.2026-12-01T00-00-00-000Z`, 2500);
    writeSizedFile(customBackup, 4000);
    writeSizedFile(unrelatedFile, 99999);
    fs.writeFileSync(path.join(userDataDir, 'db-slimming-backups.json'), JSON.stringify({
      version: 1,
      owners: { 'owner-1': { currentPath: customBackup, stalePaths: [defaultBackup] }, 'owner-2': { currentPath: unrelatedFile, stalePaths: [] } },
    }));

    const result = await readEngineSessionUsage({
      db, userDataDir, ownerId: 'owner-1', dbFilePath,
      findClaudeSessionJsonl: async () => null, defaultClaudeConfigDirCandidates: () => [],
      readBoundClaudeConfigDir: () => undefined, locateCodexRolloutPath: async () => null,
    });
    expect(result.totalBytes).toBe(1500);
    expect(result.backups).toEqual({ bytes: 17000, fileCount: 4 });
  });

  it('preserves local database backups in dbDir when db-slimming-backups.json is malformed', async () => {
    writeSizedFile(`${dbFilePath}.slimming-backup`, 6000);
    writeSizedFile(`${dbFilePath}.bak.2026-12-02T00-00-00-000Z`, 1400);
    fs.writeFileSync(path.join(userDataDir, 'db-slimming-backups.json'), '{broken-json');

    const result = await readEngineSessionUsage({
      db, userDataDir, ownerId: 'owner-1', dbFilePath,
      findClaudeSessionJsonl: async () => null, defaultClaudeConfigDirCandidates: () => [],
      readBoundClaudeConfigDir: () => undefined, locateCodexRolloutPath: async () => null,
    });
    expect(result.success).toBe(true);
    expect(result.backups).toEqual({ bytes: 7400, fileCount: 2 });
  });

  it('aborts cleanly if owner scope changes mid-scan', async () => {
    db.raw.prepare(`INSERT INTO sessions (id, title, status, sdk_session_id, agent_kind, created_at, updated_at) VALUES ('s-codex', 'Codex', 'active', 'thread-1', 'codex', 1000, 2000)`).run();
    let ownerActive = true;
    await expect(readEngineSessionUsage({
      db, userDataDir, ownerId: 'owner-1', dbFilePath,
      findClaudeSessionJsonl: async () => null, defaultClaudeConfigDirCandidates: () => [],
      readBoundClaudeConfigDir: () => undefined,
      locateCodexRolloutPath: async () => { ownerActive = false; return null; },
      assertCurrent: () => { if (!ownerActive) throw new Error('OWNER_CHANGED'); },
    })).rejects.toThrow('OWNER_CHANGED');
  });
});
