/**
 * A project-mode teammate's workspace is also where native engines load its rules from
 * (cwd), independently of whether the project catalog lists it — that half is upstream's
 * (#14485). What this file pins down is the other half: an unreadable workspace is not a
 * missing one. Only an absent folder may fall back to a dialogue directory; any other
 * I/O failure has to reach the caller, or the teammate silently moves out of its project.
 */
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
}));

vi.mock('electron', () => ({ app: { getPath: () => '/legacy-user-data' } }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: () => '/owner-root',
  activeOwnerScopeKey: () => 'bot-project-catalog-owner:1',
  getActiveDataOwnerPushStamp: () => ({ ...h.owner }),
  isAppSessionBoundaryPending: () => h.boundary,
}));
vi.mock('../../localDb/client/current.js', () => ({
  // One stable client object: the account guard compares it by identity.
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

/** Every I/O failure a real workspace can hit that does not mean "there is no project". */
const unreadable = async () => {
  throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
};

describe('an unreadable project-mode workspace is not a missing one', () => {
  let ownerRoot: string;
  let workspace: string;

  beforeEach(async () => {
    const { drizzle } = await import('drizzle-orm/better-sqlite3');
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
    await expect(privateBotWorkspace('mimi', true, {
      ownerUserDataPath: () => ownerRoot,
      isDirectory: unreadable,
    })).rejects.toThrow('EACCES');
  });

  it('leaves the session in place when the workspace cannot be read', async () => {
    const opts = { id: 'mimi-main', workingDir: '/dialogues/mimi-main', workspaceKind: 'dialogue' } as MakerSessionCreateOpts;

    await expect(prepareBotWorkspaceRuntime(opts, {
      ownerUserDataPath: () => ownerRoot,
      isDirectory: unreadable,
    })).rejects.toThrow('EACCES');

    // The session keeps its own workspace: no silent move into a dialogue directory.
    expect(h.sqlite!.prepare('SELECT workspace_kind, project_dir, working_dir FROM sessions WHERE id = ?').get('mimi-main'))
      .toEqual({ workspace_kind: 'dialogue', project_dir: null, working_dir: '/dialogues/mimi-main' });
  });

  // 反面：目录真的不在（伙伴还没有工作区）仍然退到对话会话，这是既有行为。
  it('still falls back when the workspace folder is absent', async () => {
    await rm(workspace, { recursive: true, force: true });

    await expect(prepareBotWorkspaceRuntime(
      { id: 'mimi-main', workingDir: '/dialogues/mimi-main', workspaceKind: 'dialogue' } as MakerSessionCreateOpts,
      { ownerUserDataPath: () => ownerRoot, dialogueWorkspace: () => '/dialogues/mimi-main' },
    )).resolves.toBeUndefined();

    expect(h.sqlite!.prepare('SELECT workspace_kind, working_dir FROM sessions WHERE id = ?').get('mimi-main'))
      .toEqual({ workspace_kind: 'dialogue', working_dir: '/dialogues/mimi-main' });
  });
});
