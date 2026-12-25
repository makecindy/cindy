import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { PluginTargetSlot, type PluginTargetAdapter } from '../../cindy-brain/pluginTargetSlot.js';

const fixtures = vi.hoisted(() => ({
  workdirs: [] as Array<{ path: string; exists: boolean }>,
  aliases: [] as Array<{ projectKey: string; alias: string }>,
  aliasError: null as Error | null,
  shadowedBots: new Set<string>(),
}));
vi.mock('../../companion-cloud/homes.js', () => ({
  companionHomes: { isShadowed: (botId: string) => fixtures.shadowedBots.has(botId) },
}));
vi.mock('../../localDb/ipc/recentWorkdirs.js', () => ({ listRecentWorkdirs: async () => fixtures.workdirs }));
vi.mock('../../localDb/ipc/projectAliases.js', () => ({
  listProjectAliases: async () => {
    if (fixtures.aliasError) throw fixtures.aliasError;
    return fixtures.aliases;
  },
}));
import { listPluginTargetCandidates, resolvePluginSessionTarget, resolvePluginTargetSession } from '../pluginTargetCandidates.js';

let db: Database.Database;
const slot = new PluginTargetSlot();
beforeAll(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, working_dir TEXT,
      status TEXT NOT NULL DEFAULT 'active', source TEXT NOT NULL DEFAULT 'desktop',
      orca_role TEXT, orca_remote_lead TEXT, remote_host_id TEXT, agent_device_id TEXT, hidden_at INTEGER,
      user_send_at INTEGER, updated_at INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active', hidden_at INTEGER
    );
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL,
      role TEXT NOT NULL, archived_at INTEGER
    );
  `);
  slot.adapter = {
    candidates: listPluginTargetCandidates,
    targetForSession: resolvePluginSessionTarget,
    session: resolvePluginTargetSession,
  } as PluginTargetAdapter;
});
beforeEach(() => {
  db.exec('DELETE FROM bot_session_links; DELETE FROM bot_profiles; DELETE FROM sessions;');
  fixtures.workdirs = [];
  fixtures.aliases = [];
  fixtures.aliasError = null;
  fixtures.shadowedBots.clear();
  setCurrentDbClient({ drizzle: drizzle(db) } as unknown as DbClient, 'test-owner');
});
afterAll(() => { clearCurrentDbClient(); db.close(); });
const resolve = (session: string) => slot.handle('plugin', { kind: 'resolve', session }, () => {});
const session = (id: string) => db.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)').run(id, `Title ${id}`);
const bot = () => {
  session('main');
  db.exec(`INSERT INTO bot_profiles (id, display_name, description) VALUES ('bot', 'Partner', 'Description');
    UPDATE sessions SET source = 'bot' WHERE id = 'main';
    INSERT INTO bot_session_links VALUES ('main-link', 'bot', 'main', 'canonical', NULL);`);
};

it('returns current task metadata or the canonical companion ID rather than its session ID', async () => {
  session('ordinary');
  bot();
  expect(await resolve('ordinary')).toEqual({ kind: 'task', id: 'ordinary', label: 'Title ordinary', detail: '' });
  expect(await resolve('main')).toEqual({ kind: 'bot', id: 'bot', label: 'Partner', detail: 'Description' });
});

it.each(['history', 'delegation', 'group', 'channel', 'thread', 'routine'])('rejects a companion %s session', async role => {
  bot();
  session('side');
  db.prepare('INSERT INTO bot_session_links VALUES (?, ?, ?, ?, NULL)').run('side-link', 'bot', 'side', role);
  await expect(resolve('side')).rejects.toThrow('TARGET_UNAVAILABLE');
});

it.each([
  "UPDATE bot_session_links SET archived_at = 1",
  "UPDATE bot_profiles SET status = 'archived'",
  'UPDATE bot_profiles SET hidden_at = 1',
  "UPDATE sessions SET status = 'archived'",
  "UPDATE sessions SET remote_host_id = 'ssh'",
  "INSERT INTO bot_session_links VALUES ('conflict', 'bot', 'missing', 'canonical', NULL)",
])('rejects unavailable or conflicting companion registrations: %s', async change => {
  bot();
  db.exec(change);
  await expect(resolve('main')).rejects.toThrow('TARGET_UNAVAILABLE');
});

it.each([
  "DELETE FROM sessions",
  "UPDATE sessions SET status = 'archived'",
  'UPDATE sessions SET hidden_at = 1',
  "UPDATE sessions SET remote_host_id = 'ssh'",
  "UPDATE sessions SET orca_role = 'worker'",
  `UPDATE sessions SET orca_remote_lead = '{"leadDeviceId":"other","leadSessionId":"lead","workerLabel":"developer"}'`,
  "UPDATE sessions SET source = 'review'",
  "UPDATE sessions SET source = 'bot'",
])('keeps the existing task availability boundary: %s', async change => {
  session('ordinary');
  db.exec(change);
  await expect(resolve('ordinary')).rejects.toThrow('TARGET_UNAVAILABLE');
});

it.each(['share:s1', 'other-device'])('keeps a local task whose Agent runs elsewhere (%s) as a target', async agentDeviceId => {
  session('ordinary');
  db.prepare("UPDATE sessions SET agent_device_id = ?, working_dir = '/repo' WHERE id = 'ordinary'").run(agentDeviceId);
  const view = { kind: 'task', id: 'ordinary', label: 'Title ordinary', detail: '/repo' };
  expect(await resolve('ordinary')).toEqual(view);
  expect(await slot.handle('plugin', { kind: 'resolve', target: { kind: 'task', id: 'ordinary' } }, () => {})).toEqual(view);
  expect(await slot.handle('plugin', { kind: 'list', targetKind: 'task' }, () => {})).toEqual({ targets: [view] });
  expect(await resolvePluginTargetSession('task', 'ordinary')).toBe('ordinary');
});

it.each(['share:s1', 'other-device'])('keeps a companion whose model runs elsewhere (%s) resolvable', async agentDeviceId => {
  bot();
  db.prepare("UPDATE sessions SET agent_device_id = ? WHERE id = 'main'").run(agentDeviceId);
  const view = { kind: 'bot', id: 'bot', label: 'Partner', detail: 'Description' };
  expect(await resolve('main')).toEqual(view);
  expect(await slot.handle('plugin', { kind: 'resolve', target: { kind: 'bot', id: 'bot' } }, () => {})).toEqual(view);
  expect(await slot.handle('plugin', { kind: 'list', targetKind: 'bot' }, () => {})).toEqual({ targets: [view] });
  expect(await resolvePluginTargetSession('bot', 'bot')).toBe('main');
});

it('names a project the way the sidebar does and keeps the alias for plugins', async () => {
  fixtures.workdirs = [{ path: '/work/repo', exists: true }, { path: '/work/plain', exists: true }];
  fixtures.aliases = [
    { projectKey: 'local:/work/repo', alias: 'My Project' },
    { projectKey: 'local:/work/other', alias: 'Other Project' },
  ];
  const result = await slot.handle('plugin', { kind: 'list', targetKind: 'project' }, () => {});
  expect(result).toEqual({ targets: [
    { kind: 'project', id: '/work/repo', label: 'My Project', detail: '/work/repo', alias: 'My Project' },
    { kind: 'project', id: '/work/plain', label: 'plain', detail: '/work/plain' },
  ] });
});

it('excludes shadowed companions hosted on another device from candidates and session resolution', async () => {
  bot();
  fixtures.shadowedBots.add('bot');
  expect(await listPluginTargetCandidates('bot')).toEqual([]);
  await expect(resolve('main')).rejects.toThrow('TARGET_UNAVAILABLE');
  await expect(slot.handle('plugin', { kind: 'resolve', target: { kind: 'bot', id: 'bot' } }, () => {})).rejects.toThrow('TARGET_UNAVAILABLE');
  await expect(resolvePluginTargetSession('bot', 'bot')).rejects.toThrow('TARGET_UNAVAILABLE');
});

it('falls back to the directory name when project aliases cannot be read', async () => {
  fixtures.workdirs = [{ path: '/work/repo', exists: true }];
  fixtures.aliasError = new Error('project aliases unavailable');
  expect(await listPluginTargetCandidates('project')).toEqual([
    { id: '/work/repo', label: 'repo', detail: '/work/repo' },
  ]);
});
