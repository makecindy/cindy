import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  sqlite: null as import('better-sqlite3').Database | null,
  client: null as { drizzle: unknown } | null,
  owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  boundary: false,
  dialogueRoot: '',
  statFails: false,
  statFailsFor: '' as string,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      if (h.statFails || (h.statFailsFor && String(args[0]) === h.statFailsFor)) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return actual.stat(...args);
    },
  };
});

vi.mock('electron', () => ({ app: { getPath: () => '/legacy-user-data' } }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: () => '/owner-root',
  activeOwnerScopeKey: () => 'bot-project-catalog-owner:1',
  getActiveDataOwnerPushStamp: () => ({ ...h.owner }),
  isAppSessionBoundaryPending: () => h.boundary,
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
}));
vi.mock('../../dialogue-workspace-settings.js', () => ({
  dialogueWorkspaceRoots: () => [h.dialogueRoot],
}));
vi.mock('../../sidebarSettingsStoreCore.js', () => ({
  loadSidebarSettingsSnapshot: () => ({ ...h.owner, hiddenProjectKeys: [] }),
  setLocalProjectHidden: vi.fn(),
}));
vi.mock('../../mcp-integrations/projectManagementCore.js', () => ({ registeredTaskProject: vi.fn(async () => null) }));

import { privateBotWorkspace, prepareBotWorkspaceRuntime } from '../botWorkspaceRuntime.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';

describe('an unreadable project-mode workspace is not a missing one', () => {
  let ownerRoot: string;
  let workspace: string;

  beforeEach(async () => {
    const { drizzle } = await import('drizzle-orm/better-sqlite3');
    h.statFails = false;
    h.statFailsFor = '';
    ownerRoot = await mkdtemp(path.join(os.tmpdir(), 'cindy-bot-project-'));
    workspace = path.join(ownerRoot, 'bots', 'mimi', 'workspace');
    await mkdir(workspace, { recursive: true });
    h.dialogueRoot = path.join(ownerRoot, 'dialogues');
    h.owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    h.boundary = false;
    h.sqlite = new Database(':memory:');
    h.client = { drizzle: drizzle(h.sqlite) };
    h.sqlite.exec(`
      CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, working_dir TEXT, workspace_kind TEXT, project_dir TEXT,
        source TEXT, remote_host_id TEXT, agent_kind TEXT, orca_role TEXT, created_at INTEGER
      );
      CREATE TABLE bot_session_links (
        id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, profile_version INTEGER,
        role TEXT NOT NULL, route_key TEXT, created_at INTEGER, archived_at INTEGER
      );
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, current_version INTEGER NOT NULL);
      CREATE TABLE bot_profile_versions (bot_id TEXT NOT NULL, version INTEGER NOT NULL, capabilities_json TEXT NOT NULL);
      INSERT INTO bot_profiles VALUES ('mimi', 1);
      INSERT INTO bot_profile_versions VALUES ('mimi', 1, '{"projectMode":true}');
      INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key) VALUES ('l1', 'mimi', 'mimi-main', 'canonical', NULL);
      INSERT INTO sessions (id, working_dir, workspace_kind, project_dir, created_at) VALUES ('mimi-main', '/dialogues/mimi-main', 'dialogue', NULL, 1);
    `);
  });

  afterEach(async () => {
    h.client = null;
    h.sqlite?.close();
    h.sqlite = null;
    await rm(ownerRoot, { recursive: true, force: true });
  });

  it('opening the teammate chat fails instead of moving it into a dialogue directory', async () => {
    h.statFails = true;

    const error = (await privateBotWorkspace('mimi', true, {
      ownerUserDataPath: () => ownerRoot,
    }).catch((cause: unknown) => cause)) as { code?: string; message?: string; cause?: { code?: string } };
    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).not.toContain(ownerRoot);
    expect(error.cause?.code).toBe('EACCES');
  });

  it('leaves the session in place when the workspace cannot be read', async () => {
    const opts = { id: 'mimi-main', workingDir: '/dialogues/mimi-main', workspaceKind: 'dialogue' } as MakerSessionCreateOpts;
    h.statFails = true;

    await expect(prepareBotWorkspaceRuntime(opts, {
      ownerUserDataPath: () => ownerRoot,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(h.sqlite!.prepare('SELECT workspace_kind, project_dir, working_dir FROM sessions WHERE id = ?').get('mimi-main'))
      .toEqual({ workspace_kind: 'dialogue', project_dir: null, working_dir: '/dialogues/mimi-main' });
  });

  it('still falls back when the workspace folder is absent', async () => {
    await rm(workspace, { recursive: true, force: true });

    await expect(prepareBotWorkspaceRuntime(
      { id: 'mimi-main', workingDir: '/dialogues/mimi-main', workspaceKind: 'dialogue' } as MakerSessionCreateOpts,
      { ownerUserDataPath: () => ownerRoot, dialogueWorkspace: () => '/dialogues/mimi-main' },
    )).resolves.toBeUndefined();

    expect(h.sqlite!.prepare('SELECT workspace_kind, working_dir FROM sessions WHERE id = ?').get('mimi-main'))
      .toEqual({ workspace_kind: 'dialogue', working_dir: '/dialogues/mimi-main' });
  });

  it('sanitizes an unreadable stored dialogue directory too', async () => {
    await rm(workspace, { recursive: true, force: true });
    const stored = path.join(ownerRoot, 'dialogues', '2026-01-01', 'mimi-main');
    await mkdir(stored, { recursive: true });
    h.sqlite!.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(stored, 'mimi-main');
    h.statFailsFor = stored;

    const error = (await prepareBotWorkspaceRuntime(
      { id: 'mimi-main', workingDir: stored, workspaceKind: 'dialogue' } as MakerSessionCreateOpts,
      { ownerUserDataPath: () => ownerRoot },
    ).catch((cause: unknown) => cause)) as { code?: string; message?: string };
    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).not.toContain(ownerRoot);
  });
});
