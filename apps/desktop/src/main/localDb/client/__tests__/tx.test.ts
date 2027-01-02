import { createViewStateStorage, reconcileDeletedTaskViewState } from '../../../mcp-apps/viewStateStore.js';
import { viewStateSnapshot } from '../../../mcp-apps/viewState.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { writeGoalEdit } from '../../../goal-host/writeGoalEdit.js';
import type { GoalState } from '../../../goal-host/types.js';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  extractPayloadToolCardIds,
  extractPayloadToolResultMedia,
  extractPayloadTurnEndCardIds,
} from '@cindy/maker-shared/payload-summary';
import {
  extractToolResultDiagnostics,
  parseToolResultCompactionMarker,
} from '@cindy/maker-shared/tool-result-compaction';

import { SESSION_SOURCES } from '../../../../shared/sessionSource.js';
import { buildDbWorkerBundle } from '../../__tests__/dbWorkerTestUtils.js';
import { tx as workerTx } from '../../worker/opHandlers/tx.js';
import { computeForkSourceMessagesDigest, type ForkSourceMessage } from '../../forkRecoverySnapshot.js';
import type { DbClient } from '../DbClient.js';
import { createDbClient } from '../DbClient.js';
import { getInlineDbWorkerCode } from '../inlineDbWorkerCode.js';
import { compactSessionToolResults } from '../../toolResultCompactionCore.js';
import type { SkillUsageApplyMutationArgs } from '../tx/types.js';
import * as currentDb from '../current.js';
import { readAgentHandoffHistoryPage } from '../../agentHandoffHistory.js';
import { buildHandoffText } from '../../../maker-ipc/agentHandoff.js';
import { ARCHIVE_CANDIDATE_SELECT, IDLE_ARCHIVE_CANDIDATE_SELECT } from '../../../task-management/eligibility.js';

const INIT_SQL = `
CREATE TABLE mcp_app_view_states (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL, server_revision TEXT NOT NULL, plugin_instance TEXT,
  state_json TEXT NOT NULL, byte_length INTEGER NOT NULL
);

CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE migration_history (
  seq INTEGER PRIMARY KEY,
  file_name TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
CREATE TABLE skill_usage_sources (
  raw_file_path TEXT PRIMARY KEY,
  analyzer_version TEXT NOT NULL,
  agent_kind TEXT NOT NULL,
  session_id TEXT NOT NULL,
  sdk_session_id TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  last_scanned_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT
);
CREATE TABLE skill_usage_exposures (
  id TEXT PRIMARY KEY,
  analyzer_version TEXT NOT NULL,
  raw_file_path TEXT NOT NULL,
  raw_line_no INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  sdk_session_id TEXT NOT NULL,
  agent_kind TEXT NOT NULL,
  skill_name TEXT NOT NULL,
  skill_path TEXT,
  skill_document_hash TEXT,
  exposure_content_hash TEXT NOT NULL,
  document_hash_source TEXT NOT NULL,
  source TEXT NOT NULL,
  tool_use_id TEXT,
  seen_at INTEGER NOT NULL,
  tool_call_count INTEGER NOT NULL,
  repeated_tool_call_count INTEGER NOT NULL,
  tool_error_count INTEGER NOT NULL,
  command_call_count INTEGER NOT NULL,
  command_failure_count INTEGER NOT NULL
);
CREATE TABLE recent_workdirs (
  path TEXT PRIMARY KEY NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE TABLE project_aliases (
  project_key TEXT PRIMARY KEY NOT NULL,
  alias TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT 'New Maker',
  title_source TEXT,
  working_dir TEXT,
  project_dir TEXT,
  model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
  scheduled_model_baseline TEXT,
  provider_id TEXT,
  agent_device_id TEXT,
  effort TEXT NOT NULL DEFAULT 'high',
  permission_mode TEXT NOT NULL DEFAULT 'ask',
  status TEXT NOT NULL DEFAULT 'active',
  sdk_session_id TEXT,
  total_token_usage INTEGER NOT NULL DEFAULT 0,
  total_cost_usd REAL NOT NULL DEFAULT 0,
  total_cost_usd_is_approximate INTEGER DEFAULT 0,
  total_cost_amount REAL NOT NULL DEFAULT 0,
  total_cost_currency TEXT,
  total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  context_window INTEGER NOT NULL DEFAULT 0,
  context_window_runtime INTEGER,
  fast_mode INTEGER NOT NULL DEFAULT 0,
  cleared_at INTEGER,
  pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER, inbox_handled_at INTEGER,
  user_send_at INTEGER,
  agent_kind TEXT NOT NULL DEFAULT 'cc',
  orca_role TEXT,
  orca_remote_lead TEXT,
  source TEXT NOT NULL DEFAULT 'desktop',
  im_channel TEXT,
  side_chat_promoted INTEGER NOT NULL DEFAULT 0,
  side_chat_close_pending INTEGER NOT NULL DEFAULT 0,
  extra_dirs TEXT NOT NULL DEFAULT '[]',
  writable_dirs TEXT NOT NULL DEFAULT '[]',
  im_bot_context_id TEXT,
  im_user_id TEXT,
  feishu_bot_app_id TEXT,
  feishu_open_id TEXT,
  im_default_route TEXT,
  remote_host_id TEXT,
  active_turn_started_at INTEGER,
  last_turn_ended_at INTEGER,
  last_turn_inbox_policy TEXT,
  workspace_kind TEXT NOT NULL DEFAULT 'project',
  codex_history_has_product_prompt INTEGER,
  codex_plan_json TEXT,
  parent_session_id TEXT,
  forked_at_message_id TEXT,
  list_preview TEXT,
  list_preview_role TEXT,
  list_message_count INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE shared_task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shared_task_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  terminal INTEGER NOT NULL,
  snapshot TEXT,
  recorded_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX shared_task_events_revision_idx
  ON shared_task_events (shared_task_id, kind, revision);
CREATE INDEX shared_task_events_session_idx
  ON shared_task_events (session_id, id);
CREATE TABLE orca_teams (
  id TEXT PRIMARY KEY,
  lead_session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE orca_workers (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  label TEXT,
  worktree_branch TEXT,
  role TEXT NOT NULL DEFAULT 'developer',
  focused INTEGER NOT NULL DEFAULT 0,
  idle_since INTEGER,
  execution_device_id TEXT,
  remote_session_id TEXT,
  last_bridged_message_id TEXT,
  remote_released_at INTEGER,
      pending_remote_report TEXT,
      remote_stop_confirmed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX uniq_orca_workers_team_label ON orca_workers (team_id, lower(label));
CREATE TABLE orca_remote_opens (
  remote_session_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE orca_worker_creation_reservations (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX uniq_orca_worker_creation_reservations_team_label
  ON orca_worker_creation_reservations (team_id, lower(label));
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_use_id TEXT,
  agent_meta TEXT,
  agent_kind TEXT,
  created_at INTEGER NOT NULL,
  rewind_at INTEGER,
  UNIQUE(session_id, client_id)
);
CREATE TABLE subagent_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'claude-code',
  logical_agent_id TEXT NOT NULL DEFAULT '',
  parent_tool_use_id TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  title TEXT,
  description TEXT,
  summary TEXT,
  activity TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  rewind_at INTEGER,
  deleted_at INTEGER
);
${fs.readFileSync(path.resolve('drizzle/0170_subagent_transcript_entries.sql'), 'utf8')}
CREATE TABLE im_bindings (
  channel TEXT NOT NULL,
  bot_context_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  scope_key TEXT NOT NULL DEFAULT '',
  target_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  attached_at INTEGER NOT NULL,
  attached_via_card_message_id TEXT,
  PRIMARY KEY(channel, bot_context_id, user_id, scope_key)
);
CREATE INDEX idx_im_bindings_target ON im_bindings(target_session_id);
CREATE TABLE embedding_jobs (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  model_id TEXT NOT NULL,
  vec_table TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  scheduled_at INTEGER NOT NULL,
  locked_at INTEGER,
  UNIQUE(source, source_id, chunk_index, model_id)
);
CREATE TABLE chat_vec (rowid INTEGER PRIMARY KEY, embedding BLOB NOT NULL);
`;

let workerBundleDir: string;
let workerScriptPath: string;

interface TestSessionRow {
  id: string;
  title: string;
  workingDir: string | null;
  model: string;
  providerId: string | null;
  effort: string;
  permissionMode: string;
  status: string;
  sdkSessionId: string | null;
  totalTokenUsage: number;
  totalCostUsd: number;
  contextTokens: number;
  contextWindow: number;
  contextWindowRuntime?: number | null;
  fastMode: boolean;
  clearedAt: number | null;
  pinnedAt: number | null;
  userSendAt: number | null;
  agentKind: string;
  orcaRole: string | null;
  source: string;
  workspaceKind: string;
  codexHistoryHasProductPrompt: boolean | null;
  parentSessionId: string | null;
  forkedAtMessageId: string | null;
  agentDeviceId?: string | null;
  createdAt: number;
  updatedAt: number;
}

describe('db worker tx handlers', () => {
  it.each([false, true])('commits a goal edit and its history together across reopen (inline=%s)', async useInlineWorker => {
    await withClient(async (client, reopen) => {
      await seedSession(client, 's1');
      await client.exec(`CREATE TABLE session_goals (
        session_id TEXT PRIMARY KEY, objective TEXT, status TEXT, budget_tokens INTEGER, max_turns INTEGER,
        no_progress_limit INTEGER, turns_used INTEGER, tokens_used INTEGER, no_progress_streak INTEGER,
        usage_reset_at INTEGER, network_first_failed_at INTEGER, network_online_attempts INTEGER,
        last_reason TEXT, agent_kind TEXT, started_at INTEGER, updated_at INTEGER)`);
      await client.exec(`INSERT INTO session_goals VALUES
        ('s1', 'old', 'active', NULL, 10, NULL, 3, 11, 0, NULL, NULL, 0, NULL, 'codex', 1, 1)`);
      const expected: GoalState = {
        sessionId: 's1', objective: 'old', status: 'active', budgetTokens: null, maxTurns: 10,
        noProgressLimit: null, turnsUsed: 3, tokensUsed: 11, noProgressStreak: 0, usageResetAt: null,
        networkFirstFailedAt: null, networkOnlineAttempts: 0, lastReason: null, agentKind: 'codex',
        startedAt: 1, updatedAt: 1,
      };
      const edit = { expected, normalized: { objective: 'new', maxTurns: 2 }, clientId: 'edit', at: 2 };
      const write = () => writeGoalEdit(client, edit, () => {});
      await client.exec("CREATE TRIGGER refuse_history BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'refused history'); END");
      await expect(write()).rejects.toThrow('refused history');
      const goal = 'SELECT objective, status, max_turns FROM session_goals';
      expect(await client.queryOne(goal)).toEqual({ objective: 'old', status: 'active', max_turns: 10 });
      expect(await client.query('SELECT client_id FROM messages')).toEqual([]);
      await client.exec('DROP TRIGGER refuse_history');
      const databases = await client.query<{ name: string; file: string }>('PRAGMA database_list');
      const blocker = new Database(databases.find(row => row.name === 'main')!.file);
      try {
        blocker.exec('BEGIN EXCLUSIVE');
        let current = true;
        let queued = false;
        const revoked = writeGoalEdit(client, edit, () => {
          if (!current) throw new Error('goal authority revoked');
          if (queued) return;
          queued = true;
          setImmediate(() => {
            current = false;
            blocker.exec('ROLLBACK');
          });
        });
        await expect(revoked).rejects.toThrow('goal authority revoked');
        expect(await client.queryOne(goal)).toEqual({ objective: 'old', status: 'active', max_turns: 10 });
        expect(await client.query('SELECT client_id FROM messages')).toEqual([]);
      } finally {
        blocker.close();
      }
      await expect(write()).resolves.toMatchObject({ result: { retireTurn: true } });
      await expect(write()).rejects.toThrow('Goal changed');
      const reopened = await reopen();
      expect(await reopened.queryOne(goal)).toEqual({ objective: 'new', status: 'budgetLimited', max_turns: 2 });
      expect(await reopened.query('SELECT client_id FROM messages')).toEqual([{ client_id: 'edit' }]);
    }, { useInlineWorker });
  });

  it.each([false, true])('persists bounded authority through the real worker transport (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'authority');
      const initial = await client.tx('authorization.readProjection', { sessionId: 'authority', leadId: 'authority' });
      await client.exec('INSERT INTO messages(id,client_id,session_id,role,content,created_at,agent_meta) VALUES (?,?,?,?,?,?,?)',
        ['authority-user', 'authority-user', 'authority', 'user', JSON.stringify({ text: 'Do not publish' }), 100,
          JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Do not publish' })]);
      const next = await client.tx('authorization.readProjection', { sessionId: 'authority', leadId: 'authority' });
      expect(next.sessionIntent).toBe('Do not publish');
      expect(next.reviewIntent).toBe('Do not publish');
      expect(next.revision).toBeGreaterThan(initial.revision);
      await client.exec('UPDATE sessions SET cleared_at=? WHERE id=?', [100, 'authority']);
      expect((await client.tx('authorization.readProjection', { sessionId: 'authority', leadId: 'authority' })).sessionIntent).toBe('');
    }, { useInlineWorker, authorityProjection: true });
  });
  it.each([false, true])('persists view state across reopen and validates the card in each transaction (inline=%s)', async useInlineWorker => {
    await withClient(async (client, reopen) => {
      await seedSession(client, 'state-task');
      const binding = { sessionId: 'state-task', clientId: 'card', serverId: 'fixture', serverRevision: 'revision',
        resourceUri: 'ui://form', toolName: 'form', pluginInstance: null };
      const content = JSON.stringify({ mcpApp: { version: 1, serverId: 'fixture', serverRevision: 'revision',
        resourceUri: 'ui://form', tool: { name: 'form', inputSchema: { type: 'object' } }, arguments: {}, result: { content: [] } } });
      await client.exec("INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES ('state-message', 'card', 'state-task', 'assistant', ?, ?, 10)", [content, JSON.stringify({ mcpApp: true })]);
      let current = true;
      const store = createViewStateStorage(client, binding, () => { if (!current) throw Object.assign(new Error('MCP_APP_CARD_UNAVAILABLE'), { code: 'MCP_APP_CARD_UNAVAILABLE' }); });
      expect(await store.read()).toBeNull();
      expect(await client.query('SELECT * FROM mcp_app_view_states')).toEqual([]);
      await store.save(viewStateSnapshot({ version: 1, draft: 'saved' }));
      const reopened = await reopen();
      const restored = createViewStateStorage(reopened, binding, () => {});
      expect(await restored.read()).toEqual({ version: 1, draft: 'saved' });
      await reopened.exec('UPDATE messages SET content = ? WHERE id = ?', [content, 'state-message']);
      expect(await restored.read()).toEqual({ version: 1, draft: 'saved' });
      for (const statement of ["UPDATE messages SET rewind_at = 11", "UPDATE sessions SET cleared_at = 10", "UPDATE sessions SET status = 'archived'"]) {
        await reopened.exec(statement);
        await expect(restored.read()).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
        await expect(restored.save(viewStateSnapshot({ page: 2 }))).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
        await reopened.exec('UPDATE messages SET rewind_at = NULL');
        await reopened.exec("UPDATE sessions SET cleared_at = NULL, status = 'active'");
      }
      expect(await restored.read()).toEqual({ version: 1, draft: 'saved' });
      await expect(createViewStateStorage(reopened, { ...binding, serverRevision: 'other' }, () => {}).read()).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
      await restored.save(viewStateSnapshot(null));
      expect(await restored.read()).toBeNull();
      current = false;
      await expect(store.read()).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
      await restored.save(viewStateSnapshot({ page: 1 }));
      await reopened.exec("UPDATE sessions SET status = 'deleted'");
      await reconcileDeletedTaskViewState(reopened, () => false);
      expect((await reopened.query('SELECT * FROM mcp_app_view_states')).length).toBe(1);
      await reconcileDeletedTaskViewState(reopened, () => true);
      expect(await reopened.query('SELECT * FROM mcp_app_view_states')).toEqual([]);
    }, { useInlineWorker });
  });
  it.each([false, true])('deletes replaced task state atomically during share import (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await client.exec('ALTER TABLE sessions ADD COLUMN worktree_path TEXT');
      await client.exec('ALTER TABLE sessions ADD COLUMN plan_mode_enabled INTEGER DEFAULT 0');
      await client.exec(`CREATE TABLE session_imports (session_id TEXT PRIMARY KEY, source TEXT, source_session_id TEXT,
        mode TEXT, status TEXT, imported_at INTEGER, updated_at INTEGER, UNIQUE(source, source_session_id))`);
      for (const id of ['replaced', 'untouched']) {
        await seedSession(client, id);
        await client.exec("INSERT INTO messages (id,client_id,session_id,role,content,created_at) VALUES (?,?,?,'assistant','{}',1)", [id, id, id]);
        await client.exec("INSERT INTO mcp_app_view_states VALUES (?,?, 'fixture','revision',NULL,?,2)", [id, id, '{}']);
      }
      const session = { id: 'imported', title: 'Imported task', workspaceKind: 'project', model: 'fixture', shareOriginId: 'cc:origin',
        workingDir: null, worktreePath: null, providerId: null, sdkSessionId: null,
        codexHistoryHasProductPrompt: null, clearedAt: null, userSendAt: null,
        effort: 'high', permissionMode: 'ask', status: 'active', totalTokenUsage: 0, totalCostUsd: 0,
        contextTokens: 0, contextWindow: 0, fastMode: false, planModeEnabled: false, agentKind: 'cc',
        source: 'shared', extraDirs: '[]', createdAt: 10, updatedAt: 10 };
      const args = { session, messages: [], replaceSessions: [{ id: 'replaced', status: 'active' as const }] };
      await expect(client.tx('session.importShare', { ...args, session: { ...session, title: 42 } } as never)).rejects.toThrow();
      expect(await client.query('SELECT session_id FROM mcp_app_view_states ORDER BY session_id'))
        .toEqual([{ session_id: 'replaced' }, { session_id: 'untouched' }]);
      await client.exec("CREATE TRIGGER fail_state_delete BEFORE DELETE ON mcp_app_view_states BEGIN SELECT RAISE(ABORT, 'state cleanup failed'); END");
      await expect(client.tx('session.importShare', args)).rejects.toThrow('state cleanup failed');
      expect(await client.query("SELECT id, status FROM sessions ORDER BY id"))
        .toEqual([{ id: 'replaced', status: 'active' }, { id: 'untouched', status: 'active' }]);
      await client.exec('DROP TRIGGER fail_state_delete');
      await client.tx('session.importShare', args);
      expect(await client.query("SELECT session_id FROM session_imports WHERE source='shared' AND source_session_id='cc:origin'"))
        .toEqual([{ session_id: 'imported' }]);
      await expect(client.tx('session.importShare', { session: { ...session, id: 'race' }, messages: [] })).rejects.toThrow('Share already imported');
      expect(await client.query("SELECT id FROM sessions WHERE id='race'")).toEqual([]);
      expect(await client.query("SELECT status FROM sessions WHERE id='replaced'")).toEqual([{ status: 'deleted' }]);
      expect(await client.query('SELECT session_id FROM mcp_app_view_states')).toEqual([{ session_id: 'untouched' }]);
    }, { useInlineWorker });
  });
  it.each([false, true])('enforces the task quota atomically and keeps hidden states charged (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'quota');
      const binding = { sessionId: 'quota', clientId: 'card0', serverId: 'fixture', serverRevision: 'revision',
        resourceUri: 'ui://form', toolName: 'form', pluginInstance: null };
      const content = JSON.stringify({ mcpApp: { version: 1, serverId: 'fixture', serverRevision: 'revision', resourceUri: 'ui://form',
        tool: { name: 'form', inputSchema: { type: 'object' } }, arguments: {} } });
      const full = viewStateSnapshot({ draft: 'x'.repeat(65524) });
      for (let i = 0; i < 17; i++) {
        await client.exec("INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, 'quota', 'assistant', ?, ?, 10)",
          ['card' + i, 'card' + i, content, JSON.stringify({ mcpApp: true })]);
        if (i < 16) await createViewStateStorage(client, { ...binding, clientId: 'card' + i }, () => {}).save(full);
      }
      const overflow = createViewStateStorage(client, { ...binding, clientId: 'card16' }, () => {});
      await client.exec("UPDATE messages SET rewind_at = 11 WHERE id = 'card0'");
      await expect(overflow.save(viewStateSnapshot({ page: 1 }))).rejects.toThrow('CINDY_VIEW_STATE_QUOTA_EXCEEDED');
      expect((await client.query('SELECT message_id FROM mcp_app_view_states')).length).toBe(16);
      await client.exec("UPDATE messages SET rewind_at = NULL WHERE id = 'card0'");
      const first = createViewStateStorage(client, binding, () => {});
      await client.exec("CREATE TRIGGER fail_state_write BEFORE UPDATE ON mcp_app_view_states BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END");
      await expect(first.save(viewStateSnapshot({ page: 2 }))).rejects.toThrow('CINDY_VIEW_STATE_STORAGE_UNAVAILABLE');
      expect(await first.read()).toEqual(JSON.parse(full.json!));
      await client.exec('DROP TRIGGER fail_state_write');
      await first.save(viewStateSnapshot(null));
      await overflow.save(viewStateSnapshot({ page: 1 }));
      expect(await overflow.read()).toEqual({ page: 1 });
      await client.exec("DELETE FROM messages WHERE id = 'card16'");
      expect(await client.query("SELECT * FROM mcp_app_view_states WHERE message_id = 'card16'")).toEqual([]);
    }, { useInlineWorker });
  });
  beforeAll(async () => {
    workerBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-tx-worker-'));
    workerScriptPath = await buildDbWorkerBundle(path.join(workerBundleDir, 'build'));
  });

  it.each([false, true])('guards confirmed project archive and restore writes (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await client.exec('ALTER TABLE sessions ADD COLUMN hidden_at INTEGER');
      await seedSession(client, 'member', { status: 'active', workingDir: '/project', workspaceKind: 'project' });
      const projectGuard = { workingDir: '/project', projectDir: null, workspaceKind: 'project', remoteHostId: null };
      const archive = () => client.tx('sessions.setTerminalStatus', { sessionId: 'member', status: 'archived', projectGuard });
      const restore = () => client.tx('sessions.setStatus', { sessionIds: ['member'], status: 'active', projectGuard });
      await client.exec("INSERT INTO im_bindings(channel,bot_context_id,user_id,target_session_id,attached_at) VALUES ('im','bot','u','member',1)");
      await expect(archive()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await client.exec("DELETE FROM im_bindings WHERE target_session_id = 'member'");
      await expect(archive()).resolves.toMatchObject({ status: 'archived' });
      await client.exec("UPDATE sessions SET remote_host_id='other' WHERE id='member'");
      await expect(restore()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await client.queryOne("SELECT status FROM sessions WHERE id='member'")).toEqual({ status: 'archived' });
      await client.exec("UPDATE sessions SET remote_host_id=NULL WHERE id='member'");
      await expect(restore()).resolves.toEqual([expect.objectContaining({ status: 'active' })]);
    }, { useInlineWorker });
  });

  it.each([false, true])('rechecks idle eligibility in the archive transaction (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await client.exec('ALTER TABLE sessions ADD COLUMN last_activity_at INTEGER');
      await client.exec('ALTER TABLE sessions ADD COLUMN hidden_at INTEGER');
      await client.exec('ALTER TABLE sessions ADD COLUMN worktree_path TEXT');
      await client.exec('ALTER TABLE sessions ADD COLUMN created_by_session TEXT');
      await client.exec('CREATE TABLE schedules (target_session_id TEXT, status TEXT)');
      await client.exec('CREATE TABLE session_goals (session_id TEXT, status TEXT)');
      await client.exec('CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT)');
      await seedSession(client, 'idle', { status: 'active' });
      await client.exec("UPDATE sessions SET updated_at = 123, snoozed_until = 1000, snoozed_at = 90 WHERE id = 'idle'");
      await client.exec("UPDATE sessions SET last_activity_at = 100 WHERE id = 'idle'");
      const archive = () => client.tx('sessions.setTerminalStatus', { sessionId: 'idle', status: 'archived', idleArchiveCutoff: 200 });
      const handoff = { silentInput: true, origin: { kind: 'session' } };
      await client.exec("INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES ('handoff', 'handoff', 'idle', 'user', 'work', ?, 150)", [JSON.stringify(handoff)]);
      const candidate = () => client.queryOne(`${IDLE_ARCHIVE_CANDIDATE_SELECT} WHERE s.id = 'idle'`);
      expect(await candidate()).toMatchObject({ lastActivityAt: 100 });
      await client.exec("UPDATE messages SET agent_meta = ? WHERE id = 'handoff'", [JSON.stringify({ ...handoff, silentHandoffCompletedAt: 300 })]);
      expect(await candidate()).toMatchObject({ lastActivityAt: 300 });
      expect(await client.queryOne(`${ARCHIVE_CANDIDATE_SELECT} WHERE s.id = 'idle'`)).toMatchObject({ lastActivityAt: 100 });
      await expect(archive()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await client.queryOne("SELECT last_activity_at FROM sessions WHERE id = 'idle'")).toEqual({ last_activity_at: 100 });
      await client.exec("UPDATE messages SET rewind_at = 301 WHERE id = 'handoff'");
      expect(await candidate()).toMatchObject({ lastActivityAt: 100 });
      await client.exec("UPDATE sessions SET last_activity_at = 300 WHERE id = 'idle'");
      await expect(archive()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await client.exec("UPDATE sessions SET last_activity_at = 100 WHERE id = 'idle'");
      await client.exec("INSERT INTO schedules VALUES ('idle', 'active')");
      await expect(archive()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await client.exec("UPDATE schedules SET status = 'paused'");
      await client.exec("UPDATE sessions SET pinned_at = 50 WHERE id = 'idle'");
      await expect(archive()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await client.queryOne("SELECT status FROM sessions WHERE id = 'idle'")).toEqual({ status: 'active' });
      await client.exec("UPDATE sessions SET pinned_at = NULL WHERE id = 'idle'");
      const indefiniteSnooze = Date.parse('9999-12-31T23:59:59.999Z');
      await client.exec(`UPDATE sessions SET snoozed_until = ${indefiniteSnooze}, snoozed_at = 90, user_send_at = 50 WHERE id = 'idle'`);
      await expect(archive()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await client.queryOne("SELECT status, snoozed_until AS snoozedUntil, snoozed_at AS snoozedAt FROM sessions WHERE id = 'idle'"))
        .toEqual({ status: 'active', snoozedUntil: indefiniteSnooze, snoozedAt: 90 });
      const futureSnooze = Date.now() + 60_000;
      await client.exec(`UPDATE sessions SET snoozed_until = ${futureSnooze}, snoozed_at = 90, user_send_at = NULL WHERE id = 'idle'`);
      await expect(archive()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await client.queryOne("SELECT status, snoozed_until AS snoozedUntil, snoozed_at AS snoozedAt FROM sessions WHERE id = 'idle'"))
        .toEqual({ status: 'active', snoozedUntil: futureSnooze, snoozedAt: 90 });
      await seedSession(client, 'idle-snooze-interrupted', { status: 'active' });
      await client.exec(`UPDATE sessions SET updated_at = 123, last_activity_at = 100, snoozed_until = ${futureSnooze}, snoozed_at = 90, user_send_at = 100 WHERE id = 'idle-snooze-interrupted'`);
      await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'idle-snooze-interrupted', status: 'archived', idleArchiveCutoff: 200 }))
        .resolves.toMatchObject({ sessionId: 'idle-snooze-interrupted', status: 'archived', archivedAt: null });
      await client.exec("UPDATE sessions SET snoozed_until = 1000, snoozed_at = 90, user_send_at = NULL WHERE id = 'idle'");
      await expect(archive()).resolves.toMatchObject({ sessionId: 'idle', status: 'archived', archivedAt: null });
      expect(await client.queryOne("SELECT updated_at AS updatedAt, archived_at AS archivedAt, snoozed_until AS snoozedUntil, snoozed_at AS snoozedAt FROM sessions WHERE id = 'idle'"))
        .toEqual({ updatedAt: 123, archivedAt: null, snoozedUntil: null, snoozedAt: null });
      await seedSession(client, 'manual', { status: 'active', pinnedAt: 50 });
      await client.exec("UPDATE sessions SET updated_at = 123 WHERE id = 'manual'");
      const manualResult = await client.tx('sessions.setTerminalStatus', { sessionId: 'manual', status: 'archived' });
      expect(manualResult).toMatchObject({ sessionId: 'manual', status: 'archived' });
      expect(manualResult.archivedAt).toBeGreaterThan(123);
      expect(await client.queryOne<{ updatedAt: number; archivedAt: number | null }>("SELECT updated_at AS updatedAt, archived_at AS archivedAt FROM sessions WHERE id = 'manual'"))
        .toEqual({ updatedAt: manualResult.archivedAt, archivedAt: manualResult.archivedAt });
      const repeated = await client.tx('sessions.setTerminalStatus', { sessionId: 'manual', status: 'archived' });
      expect(repeated.archivedAt).toBe(manualResult.archivedAt);
      const restored = await client.tx('sessions.setStatus', { sessionIds: ['manual'], status: 'active' });
      expect(restored[0]).toMatchObject({ sessionId: 'manual', status: 'active', archivedAt: null });
      expect(await client.queryOne("SELECT archived_at AS archivedAt FROM sessions WHERE id = 'manual'"))
        .toEqual({ archivedAt: null });
      const quietRestored = await client.tx('sessions.setTerminalStatus', { sessionId: 'manual', status: 'archived', archivedAt: 777 });
      expect(quietRestored.archivedAt).toBe(777);
      expect(await client.queryOne("SELECT archived_at AS archivedAt FROM sessions WHERE id = 'manual'"))
        .toEqual({ archivedAt: 777 });
      await client.tx('sessions.setStatus', { sessionIds: ['manual'], status: 'active' });
      const quietNew = await client.tx('sessions.setTerminalStatus', { sessionId: 'manual', status: 'archived', archivedAt: null });
      expect(quietNew.archivedAt).toBeNull();
      expect(await client.queryOne("SELECT archived_at AS archivedAt FROM sessions WHERE id = 'manual'"))
        .toEqual({ archivedAt: null });
    }, { useInlineWorker });
  });

  it.each([false, true])('preserves a late task used before cleanup commits (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'late');
      const discard = () => client.tx('sessions.setTerminalStatus', {
        sessionId: 'late', status: 'deleted', unusedOnly: true,
      });
      for (const field of ['pinned_at', 'user_send_at', 'active_turn_started_at']) {
        await client.exec(`UPDATE sessions SET ${field} = 1 WHERE id = 'late'`);
        await expect(discard()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect(await client.queryOne("SELECT status FROM sessions WHERE id = 'late'"))
          .toEqual({ status: 'active' });
        await client.exec(`UPDATE sessions SET ${field} = NULL WHERE id = 'late'`);
      }
      await client.exec("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('late-msg', 'late-msg', 'late', 'user', 'hello', 1)");
      await expect(discard()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await client.queryOne("SELECT content FROM messages WHERE id = 'late-msg'"))
        .toEqual({ content: 'hello' });
      await client.exec("DELETE FROM messages WHERE id = 'late-msg'");
      await expect(discard()).resolves.toMatchObject({ status: 'deleted' });
    }, { useInlineWorker });
  });

  afterAll(() => {
    if (workerBundleDir) {
      fs.rmSync(workerBundleDir, { recursive: true, force: true });
    }
  });

  it.each([
    { useInlineWorker: false, status: 'archived' as const },
    { useInlineWorker: true, status: 'archived' as const },
    { useInlineWorker: false, status: 'deleted' as const },
    { useInlineWorker: true, status: 'deleted' as const },
  ])(
    'compacts one explicit $status session without scanning history (inline=$useInlineWorker)',
    async ({ useInlineWorker, status }) => {
      await withClient(
        async (client) => {
          await seedSession(client, 's1');
          await seedSession(client, 'historical');
          await client.exec("UPDATE sessions SET status = 'archived' WHERE id = 'historical'");
          const largeText = 'x'.repeat(70 * 1024);
          const jsonText = JSON.stringify('y'.repeat(70 * 1024));
          await client.exec(
            `INSERT INTO messages
              (id, client_id, session_id, role, content, tool_use_id, agent_meta, created_at)
             VALUES
              ('large', 'large', 's1', 'tool_result', ?, 'tool-1', NULL, 1),
              ('json-text', 'json-text', 's1', 'tool_result', ?, 'tool-2', NULL, 2),
              ('small', 'small', 's1', 'tool_result', ?, 'tool-3', NULL, 3),
              ('structured', 'structured', 's1', 'tool_result', ?, 'tool-4', NULL, 4),
              ('structured-text', 'structured-text', 's1', 'tool_result', ?, 'tool-5', NULL, 5),
              ('subagent', 'subagent', 's1', 'tool_result', ?, 'tool-6', ?, 6),
              ('invalid-meta', 'invalid-meta', 's1', 'tool_result', ?, 'tool-7', '{', 7),
              ('media-text', 'media-text', 's1', 'tool_result', ?, 'tool-8', NULL, 8),
              ('agent-task-use', 'agent-task-use', 's1', 'tool_use', ?, 'collab-tool', NULL, 9),
              ('agent-task-result', 'agent-task-result', 's1', 'tool_result', ?, 'collab-tool', NULL, 10),
              ('historical-large', 'historical-large', 'historical', 'tool_result', ?, 'tool-historical', NULL, 11)`,
            [
              largeText,
              jsonText,
              JSON.stringify('small'),
              JSON.stringify({ type: 'image', data: 'x'.repeat(70 * 1024) }),
              JSON.stringify(JSON.stringify({ xdt_image_urls: ['x'.repeat(70 * 1024)] })),
              largeText,
              JSON.stringify({ parentUuid: 'toolu_123' }),
              largeText,
              `![image](cindy-media://blobs/${'a'.repeat(64)}.png)\n${'x'.repeat(70 * 1024)}`,
              JSON.stringify({ toolUseId: 'collab-tool', toolName: 'collab:wait', input: {} }),
              largeText,
              largeText,
            ],
          );
          await client.exec('UPDATE sessions SET status = ? WHERE id = ?', [status, 's1']);
          const [expected] = await client.query<{ compactedRows: number; originalBytes: number }>(
            status === 'deleted'
              ? `SELECT COUNT(*) AS compactedRows,
                        SUM(length(CAST(content AS BLOB))) AS originalBytes
                   FROM messages
                  WHERE session_id = 's1'
                    AND role = 'tool_result'`
              : `SELECT COUNT(*) AS compactedRows,
                        SUM(length(CAST(content AS BLOB))) AS originalBytes
                   FROM messages
                  WHERE session_id = 's1'
                    AND role = 'tool_result'
                    AND id NOT IN ('structured-text', 'media-text')`,
          );
          expect(expected.compactedRows).toBe(status === 'deleted' ? 9 : 7);

          const result = await client.tx('toolResults.compactSession', {
            sessionId: 's1',
            now: 500,
          });
          expect(result).toEqual(expected);

          const rows = await client.query<{ id: string; content: string }>(
            `SELECT id, content
               FROM messages WHERE role = 'tool_result' ORDER BY created_at`,
          );
          expect(JSON.parse(rows[0].content)).toEqual({
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: Buffer.byteLength(largeText),
            compactedAt: 500,
          });
          expect(JSON.parse(rows[1].content)).toEqual({
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: Buffer.byteLength(jsonText),
            compactedAt: 500,
          });
          expect(
            rows.filter((row) => row.id !== 'historical-large' && row.content.includes('tool_result_compacted')),
          ).toHaveLength(status === 'deleted' ? 9 : 7);
          if (status === 'archived') {
            expect(rows.find((row) => row.id === 'structured-text')?.content).toBe(
              JSON.stringify(JSON.stringify({ xdt_image_urls: ['x'.repeat(70 * 1024)] })),
            );
            expect(rows.find((row) => row.id === 'media-text')?.content).toBe(
              `![image](cindy-media://blobs/${'a'.repeat(64)}.png)\n${'x'.repeat(70 * 1024)}`,
            );
          }
          expect(rows.find((row) => row.id === 'historical-large')?.content).toBe(largeText);
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'compacts every tool result without resolving its source (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        await seedSession(client, 's1');
        const largeText = 'x'.repeat(20 * 1024);
        const imageUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
        const mediaContent = JSON.stringify({
          ok: true,
          output: largeText,
          xdt_image_urls: [imageUrl],
        });
        const malformedStructured = `{"xdt_image_urls":["${imageUrl}"],"output":"${largeText}`;
        const mediaLikePlainText = `source mentions xdt_image_urls but is not structured\n${largeText}`;
        const markerPrefixCollision = JSON.stringify({
          type: 'tool_result_compacted',
          version: 1,
          note: 'ordinary tool output',
        });
        const cases = [
          ['plain', largeText, 'tool-1'],
          ['missing-id', largeText, null],
          ['orphan', largeText, 'missing'],
          ['structured', JSON.stringify({ ok: true, output: largeText }), 'tool-2'],
          ['media', mediaContent, 'tool-3'],
          ['malformed', malformedStructured, 'tool-4'],
          ['media-like-text', mediaLikePlainText, 'tool-5'],
          ['data-url', `data:image/png;base64,${largeText}`, 'tool-6'],
          ['utf8-bytes', '测'.repeat(6 * 1024), 'tool-7'],
        ] as const;
        for (const [index, [id, content, toolUseId]] of cases.entries()) {
          await client.exec(
            `INSERT INTO messages
              (id, client_id, session_id, role, content, tool_use_id, created_at)
             VALUES (?, ?, 's1', 'tool_result', ?, ?, ?)`,
            [id, id, content, toolUseId, index + 1],
          );
        }
        await client.exec(
          `INSERT INTO messages
            (id, client_id, session_id, role, content, tool_use_id, created_at)
           VALUES
            ('small', 'small', 's1', 'tool_result', 'small', NULL, 99),
            ('empty', 'empty', 's1', 'tool_result', '', NULL, 100),
            ('compacted', 'compacted', 's1', 'tool_result', ?, NULL, 101),
            ('prefix-collision', 'prefix-collision', 's1', 'tool_result', ?, NULL, 102)`,
          [
            JSON.stringify({
              type: 'tool_result_compacted',
              version: 1,
              originalBytes: 123,
              compactedAt: 100,
            }),
            markerPrefixCollision,
          ],
        );

        await client.exec("UPDATE sessions SET status = 'deleted' WHERE id = 's1'");
        await expect(
          client.tx('toolResults.compactSession', {
            sessionId: 's1',
            now: 500,
          }),
        ).resolves.toEqual({
          compactedRows: cases.length + 3,
          originalBytes: cases.map(([, content]) => content)
            .reduce(
              (sum, content) => sum + Buffer.byteLength(content),
              Buffer.byteLength('small') + Buffer.byteLength(markerPrefixCollision),
            ),
        });

        const rows = await client.query<{ id: string; content: string }>(
          "SELECT id, content FROM messages WHERE role = 'tool_result' ORDER BY created_at",
        );
        for (const [id, originalContent] of cases) {
          expect(JSON.parse(rows.find((row) => row.id === id)!.content)).toEqual({
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: Buffer.byteLength(originalContent),
            compactedAt: 500,
            ...(['structured', 'media'].includes(id) ? { diagnostics: { ok: true } } : {}),
          });
        }
        expect(JSON.parse(rows.find((row) => row.id === 'small')!.content)).toEqual({
          type: 'tool_result_compacted',
          version: 1,
          originalBytes: Buffer.byteLength('small'),
          compactedAt: 500,
        });
        expect(JSON.parse(rows.find((row) => row.id === 'empty')!.content)).toEqual({
          type: 'tool_result_compacted',
          version: 1,
          originalBytes: 0,
          compactedAt: 500,
        });
        expect(JSON.parse(rows.find((row) => row.id === 'prefix-collision')!.content)).toEqual({
          type: 'tool_result_compacted',
          version: 1,
          originalBytes: Buffer.byteLength(markerPrefixCollision),
          compactedAt: 500,
        });
        const compactedBeforeRetry = rows.map((row) => row.content);
        expect(JSON.parse(rows.find((row) => row.id === 'compacted')!.content)).toEqual({
          type: 'tool_result_compacted',
          version: 1,
          originalBytes: 123,
          compactedAt: 100,
        });

        await expect(
          client.tx('toolResults.compactSession', {
            sessionId: 's1',
            now: 600,
          }),
        ).resolves.toEqual({ compactedRows: 0, originalBytes: 0 });
        await expect(
          client.query<{ content: string }>(
            "SELECT content FROM messages WHERE role = 'tool_result' ORDER BY created_at",
          ),
        ).resolves.toEqual(compactedBeforeRetry.map((content) => ({ content })));
      }, { useInlineWorker });
    },
  );

  it.each([false, true])('retains bounded diagnostics across truncation and archive (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      const cases = [
        { id: 'unknown', text: JSON.stringify({ ok: true, tool: 'click',
          data: { effect: 'unverifiable', delivery: { mode: 'background' }, text: 'PRIVATE'.repeat(4000) },
          outcome: { status: 'unknown' }, observation: { ok: true, image: 'PRIVATE' } }),
          expected: { ok: true, outcome: 'unknown', effect: 'unverifiable', deliveryMode: 'background', observationOk: true } },
        { id: 'postcheck', text: JSON.stringify({ ok: false, tool: 'type_text',
          errorCode: 'POSTCONDITION_NOT_SATISFIED', data: { effect: 'unverifiable', text: 'PRIVATE'.repeat(2000) },
          outcome: { status: 'failed' }, postcheck: { ok: true, tool: 'verify_state',
            data: { status: 'unsatisfied', message: 'PRIVATE' } } }),
          expected: { ok: false, errorCode: 'POSTCONDITION_NOT_SATISFIED', outcome: 'failed',
            effect: 'unverifiable', verificationStatus: 'unsatisfied' } },
        { id: 'yielded', text: JSON.stringify({ ok: false, tool: 'type_text', errorCode: 'DESKTOP_INPUT_YIELDED',
          data: { outcome_unknown: true, message: 'PRIVATE'.repeat(2000) } }),
          expected: { ok: false, errorCode: 'DESKTOP_INPUT_YIELDED', outcomeUnknown: true } },
        { id: 'browser-card', text: JSON.stringify({ ok: true, body: 'PRIVATE'.repeat(2000),
          xdt_card_id: 'test-card', afterSnapshot: { ok: false, errorCode: 'ACT_INVALID_REQUEST', message: 'PRIVATE' } }),
          expected: { ok: true, afterSnapshotOk: false, afterSnapshotErrorCode: 'ACT_INVALID_REQUEST' } },
        { id: 'mcp', text: JSON.stringify({ isError: true, content: [{ type: 'text',
          text: JSON.stringify({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', message: 'PRIVATE' }) }] }),
          expected: { ok: false, isError: true, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED' } },
        { id: 'browser-batch', text: JSON.stringify({ isError: true, content: [
          { type: 'text', text: JSON.stringify({ action: 'batch', ok: false, failedStep: 1, completed: 1, total: 2,
            steps: [{ ok: true }, { ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', data: { error: 'STALE_REF', message: 'PRIVATE' } }] }) },
          { type: 'image', data: 'PRIVATE'.repeat(2000), mimeType: 'image/png' },
        ] }), expected: { ok: false, isError: true, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', browserError: 'STALE_REF',
          failedStep: 1, completed: 1, total: 2 } },
        { id: 'refused', text: '<tool_use_error>' + JSON.stringify({ ok: false, errorCode: 'STALE_SNAPSHOT',
          data: { message: 'PRIVATE' } }) + '</tool_use_error>', expected: { ok: false, isError: true, errorCode: 'STALE_SNAPSHOT' } },
        { id: 'schema-reminder', text: '<tool_use_error>' + JSON.stringify({ ok: false, errorCode: 'INVALID_ARGS',
          data: { message: 'PRIVATE'.repeat(1800) } })
          + "\n\nThis tool's input schema was not in your prompt when you called it. The input schema is: "
          + '{"type":"object","properties":{"PRIVATE":{}}}'
          + '\nIf your input does not match this schema, correct it and call the tool again. If it matches, the error above has another cause. If the corrected call fails the same way, call ToolSearch with query "select:mcp__cindy_computer__call_tool" to load the tool, then call it again.</tool_use_error>',
          expected: { ok: false, isError: true, errorCode: 'INVALID_ARGS' } },
        { id: 'success', text: JSON.stringify({ ok: true }), expected: { ok: true } },
        { id: 'plain', text: 'PRIVATE session has ended', expected: undefined },
        { id: 'secret-code', text: JSON.stringify({ ok: false, errorCode: 'PRIVATE_KEY_VALUE', password: 'PRIVATE' }), expected: { ok: false } },
      ];
      for (const [sessionId, status] of [
        ['diagnostics-archived', 'archived'],
        ['diagnostics-deleted', 'deleted'],
      ] as const) {
        await seedSession(client, sessionId);
        await client.tx('sessionImport.execute', { action: 'messages', sessionId,
          clientIdPrefix: `${sessionId}:`, idPrefix: `${sessionId}-`,
          rows: cases.map((item, index) => ({ key: String(index), role: 'tool_result',
            content: JSON.stringify(item.text), toolUseId: item.id, agentMeta: null, agentKind: null, createdAt: index + 1 })) });
        await client.exec('UPDATE sessions SET status=? WHERE id=?', [status, sessionId]);
        await client.tx('toolResults.compactSession', { sessionId, now: 500 });
        const rows = await client.query<{ id: string; content: string }>(
          'SELECT tool_use_id AS id,content FROM messages WHERE session_id=?',
          [sessionId],
        );
        for (const item of cases) {
          const stored = rows.find(row => row.id === item.id)!.content;
          if (status === 'archived' && item.id === 'browser-card') {
            expect(stored).toContain('test-card');
            expect(extractToolResultDiagnostics(stored)).toEqual(item.expected);
            continue;
          }
          expect(parseToolResultCompactionMarker(stored)).toMatchObject({ type: 'tool_result_compacted', version: 1 });
          expect((parseToolResultCompactionMarker(stored) as { diagnostics?: unknown })?.diagnostics).toEqual(item.expected);
          expect(stored).not.toContain('PRIVATE');
          expect(Buffer.byteLength(stored)).toBeLessThan(512);
        }
        await expect(client.tx('toolResults.compactSession', { sessionId, now: 600 }))
          .resolves.toEqual({ compactedRows: 0, originalBytes: 0 });
        expect(await client.query(
          'SELECT tool_use_id AS id,content FROM messages WHERE session_id=?',
          [sessionId],
        )).toEqual(rows);
      }
    }, { useInlineWorker });
  });

  it.each([false, true])(
    'preserves visible image, video, audio, and plugin card payloads across archive, restore, and chunked slimming while compacting deleted tasks fully (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        const padding = '图'.repeat(3000);
        const imageUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
        const videoUrl = `cindy-media://blobs/${'b'.repeat(64)}.mp4`;
        const audioUrl = `cindy-media://blobs/${'c'.repeat(64)}.mp3`;
        const trackUrl = `cindy-media://blobs/${'d'.repeat(64)}.mp3`;
        const imagePayload = JSON.stringify({ ok: true, xdt_image_urls: [imageUrl], output: padding });
        const videoPayload = JSON.stringify({ ok: true, xdt_video_urls: [videoUrl], output: padding });
        const audioPayload = JSON.stringify({ ok: true, xdt_audio_urls: [audioUrl], output: padding });
        const audioTrackPayload = JSON.stringify({
          ok: true,
          xdt_audio_tracks: [
            {
              kind: 'music',
              xdt_audio_url: trackUrl,
              title: 'Archive Track',
              tags: 'ambient',
              lyrics: '',
              duration_seconds: 12,
            },
          ],
          output: padding,
        });
        const cardPayload = JSON.stringify({
          ok: true,
          xdt_card_id: 'plugin-card-1',
          xdt_anchor_card_id: 'anchor-card-1',
          xdt_card_turn_end: true,
          output: padding,
        });
        const smallCardPayload = JSON.stringify({ ok: true, xdt_card_id: 'small-card-1' });
        const ordinaryPayload = JSON.stringify({ ok: true, output: 'x'.repeat(9 * 1024) });

        const seedPresentationSession = async (sessionId: string) => {
          await seedSession(client, sessionId);
          const rows = [
            ['user', 'user', '"show outputs"', null, 1],
            ['img', 'tool_result', imagePayload, 'tu-img', 2],
            ['vid', 'tool_result', videoPayload, 'tu-vid', 3],
            ['aud', 'tool_result', audioPayload, 'tu-aud', 4],
            ['trk', 'tool_result', audioTrackPayload, 'tu-trk', 5],
            ['crd', 'tool_result', cardPayload, 'tu-crd', 6],
            ['sm-crd', 'tool_result', smallCardPayload, 'tu-sm-crd', 7],
            ['ord', 'tool_result', ordinaryPayload, 'tu-ord', 8],
            ['reply', 'assistant', '"done"', null, 9],
          ] as const;
          for (const [key, role, content, toolUseId, createdAt] of rows) {
            await client.exec(
              `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [`${sessionId}-${key}`, `${sessionId}-${key}`, sessionId, role, content, toolUseId, createdAt],
            );
          }
        };

        const assertPresentationIntact = async (sessionId: string) => {
          const rows = await client.query<{ id: string; content: string }>(
            "SELECT id, content FROM messages WHERE session_id = ? AND role = 'tool_result'",
            [sessionId],
          );
          const byKey = new Map(rows.map((row) => [row.id.slice(sessionId.length + 1), row.content]));
          const img = byKey.get('img')!;
          const vid = byKey.get('vid')!;
          const aud = byKey.get('aud')!;
          const trk = byKey.get('trk')!;
          const crd = byKey.get('crd')!;
          const smCrd = byKey.get('sm-crd')!;
          const ord = byKey.get('ord')!;

          expect(extractPayloadToolResultMedia(img)).toMatchObject([{ kind: 'image', url: imageUrl }]);
          expect(JSON.parse(img)).toMatchObject({ ok: true, truncated: true, xdt_image_urls: [imageUrl] });
          expect(Buffer.byteLength(img, 'utf8')).toBeLessThan(Buffer.byteLength(imagePayload, 'utf8'));

          expect(extractPayloadToolResultMedia(vid)).toMatchObject([{ kind: 'video', url: videoUrl }]);
          expect(JSON.parse(vid)).toMatchObject({ ok: true, truncated: true, xdt_video_urls: [videoUrl] });
          expect(Buffer.byteLength(vid, 'utf8')).toBeLessThan(Buffer.byteLength(videoPayload, 'utf8'));

          expect(extractPayloadToolResultMedia(aud)).toMatchObject([{ kind: 'audio', url: audioUrl }]);
          expect(JSON.parse(aud)).toMatchObject({ ok: true, truncated: true, xdt_audio_urls: [audioUrl] });
          expect(Buffer.byteLength(aud, 'utf8')).toBeLessThan(Buffer.byteLength(audioPayload, 'utf8'));

          expect(extractPayloadToolResultMedia(trk)).toMatchObject([{ kind: 'audio', url: trackUrl, title: 'Archive Track' }]);
          expect(JSON.parse(trk)).toMatchObject({
            ok: true,
            truncated: true,
            xdt_audio_tracks: [expect.objectContaining({ xdt_audio_url: trackUrl, title: 'Archive Track' })],
          });
          expect(Buffer.byteLength(trk, 'utf8')).toBeLessThan(Buffer.byteLength(audioTrackPayload, 'utf8'));

          expect(extractPayloadToolCardIds(crd)).toEqual(['plugin-card-1', 'anchor-card-1']);
          expect(extractPayloadTurnEndCardIds(crd)).toEqual(['plugin-card-1']);
          expect(JSON.parse(crd)).toMatchObject({
            ok: true,
            truncated: true,
            xdt_card_id: 'plugin-card-1',
            xdt_anchor_card_id: 'anchor-card-1',
            xdt_card_turn_end: true,
          });
          expect(Buffer.byteLength(crd, 'utf8')).toBeLessThan(Buffer.byteLength(cardPayload, 'utf8'));

          expect(smCrd).toBe(smallCardPayload);
          expect(extractPayloadToolCardIds(smCrd)).toEqual(['small-card-1']);

          expect(parseToolResultCompactionMarker(ord)).toMatchObject({
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: Buffer.byteLength(ordinaryPayload, 'utf8'),
            diagnostics: { ok: true },
          });
        };

        await seedPresentationSession('arch-simple');
        await client.exec("UPDATE sessions SET status = 'archived' WHERE id = 'arch-simple'");
        const simpleResult = await client.tx('toolResults.compactSession', {
          sessionId: 'arch-simple',
          now: 500,
        });
        expect(simpleResult.compactedRows).toBe(6);
        await assertPresentationIntact('arch-simple');

        await expect(
          client.tx('toolResults.compactSession', { sessionId: 'arch-simple', now: 600 }),
        ).resolves.toEqual({ compactedRows: 0, originalBytes: 0 });
        await assertPresentationIntact('arch-simple');

        const afterSimpleChunked = await client.tx('toolResults.compactSession', {
          sessionId: 'arch-simple',
          now: 700,
          allowActive: false,
          afterCreatedAt: -1,
          afterRowid: 0,
          maxScanRows: 500,
          maxCompactRows: 100,
          pruneSubagentTranscripts: true,
          maxDeleteTranscriptRows: 200,
        });
        expect(afterSimpleChunked.compactedRows).toBe(0);
        await assertPresentationIntact('arch-simple');

        await client.exec("UPDATE sessions SET status = 'active' WHERE id = 'arch-simple'");
        await assertPresentationIntact('arch-simple');

        await seedPresentationSession('arch-chunked');
        await client.exec("UPDATE sessions SET status = 'archived' WHERE id = 'arch-chunked'");
        const chunkedResult = await client.tx('toolResults.compactSession', {
          sessionId: 'arch-chunked',
          now: 800,
          allowActive: false,
          afterCreatedAt: -1,
          afterRowid: 0,
          maxScanRows: 500,
          maxCompactRows: 100,
          pruneSubagentTranscripts: true,
          maxDeleteTranscriptRows: 200,
        });
        expect(chunkedResult.compactedRows).toBe(6);
        await assertPresentationIntact('arch-chunked');

        const chunkedSecond = await client.tx('toolResults.compactSession', {
          sessionId: 'arch-chunked',
          now: 900,
          allowActive: false,
          afterCreatedAt: -1,
          afterRowid: 0,
          maxScanRows: 500,
          maxCompactRows: 100,
          pruneSubagentTranscripts: true,
          maxDeleteTranscriptRows: 200,
        });
        expect(chunkedSecond.compactedRows).toBe(0);
        await assertPresentationIntact('arch-chunked');

        for (const [sessionId, extended] of [
          ['del-simple', false],
          ['del-chunked', true],
        ] as const) {
          await seedPresentationSession(sessionId);
          await client.exec("UPDATE sessions SET status = 'deleted' WHERE id = ?", [sessionId]);
          const deletedResult = await client.tx('toolResults.compactSession', {
            sessionId,
            now: 1000,
            ...(extended
              ? {
                  allowActive: false,
                  afterCreatedAt: -1,
                  afterRowid: 0,
                  maxScanRows: 500,
                  maxCompactRows: 100,
                  pruneSubagentTranscripts: true,
                  maxDeleteTranscriptRows: 200,
                }
              : {}),
          });
          expect(deletedResult.compactedRows).toBe(7);
          const deletedRows = await client.query<{ id: string; content: string }>(
            "SELECT id, content FROM messages WHERE session_id = ? AND role = 'tool_result'",
            [sessionId],
          );
          expect(deletedRows).toHaveLength(7);
          for (const row of deletedRows) {
            expect(parseToolResultCompactionMarker(row.content)).toMatchObject({
              type: 'tool_result_compacted',
              version: 1,
            });
          }
        }
      }, { useInlineWorker });
    },
  );

  it.each(['worker', 'inline'] as const)(
    'paginates archived tool results via idx_messages_session_created without temp B-tree sorting (%s)',
    (mode) => {
      const db = new Database(':memory:');
      try {
        db.exec(INIT_SQL);
        db.exec('CREATE INDEX idx_messages_session_created ON messages (session_id, created_at)');
        db.prepare(
          `INSERT INTO sessions (id, title, status, model, effort, permission_mode, agent_kind, workspace_kind, source, created_at, updated_at)
           VALUES ('arch-plan', 'Plan', 'archived', 'claude', 'high', 'ask', 'cc', 'project', 'desktop', 1, 1)`,
        ).run();
        db.prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES ('p1', 'p1', 'arch-plan', 'tool_result', 'hello', 100)`,
        ).run();

        const originalPrepare = db.prepare.bind(db);
        const batchSqls: string[] = [];
        if (mode === 'worker') {
          const spiedPrepare: typeof db.prepare = (source: string) => {
            if (/SELECT[\s\S]*FROM\s+messages[\s\S]*LIMIT\s+100/i.test(source)) {
              batchSqls.push(source);
            }
            return originalPrepare(source);
          };
          db.prepare = spiedPrepare;
          try {
            const outcome = workerTx(db, {
              name: 'toolResults.compactSession',
              args: { sessionId: 'arch-plan', now: 500 },
            });
            expect(outcome).toMatchObject({ compactedRows: 1 });
          } finally {
            db.prepare = originalPrepare;
          }
        } else {
          const inlineCode = getInlineDbWorkerCode();
          const fnStart = inlineCode.indexOf('function compactSessionToolResults(readyDb, args)');
          const fnEnd = inlineCode.indexOf('\nfunction sessionImportShare(', fnStart);
          expect(fnStart).toBeGreaterThan(0);
          expect(fnEnd).toBeGreaterThan(fnStart);
          const inlineFn = new Function(
            'asRecord',
            'expectString',
            'expectNumber',
            'extractToolResultDiagnostics',
            `${inlineCode.slice(fnStart, fnEnd)}\nreturn compactSessionToolResults;`,
          )(
            (v: unknown) => v,
            (v: unknown) => v,
            (v: unknown) => v,
            () => undefined,
          ) as (readyDb: unknown, args: unknown) => unknown;

          const stubDb = {
            function() {},
            prepare(source: string) {
              if (/SELECT[\s\S]*FROM\s+messages[\s\S]*LIMIT\s+100/i.test(source)) {
                batchSqls.push(source);
              }
              return {
                get: () => (/FROM\s+sessions/i.test(source) ? { id: 'arch-plan', status: 'archived' } : undefined),
                all: () => (/PRAGMA\s+table_info/i.test(source) ? [{ name: 'created_at' }] : []),
                run: () => ({ changes: 0 }),
              };
            },
            transaction(fn: () => unknown) {
              return fn;
            },
          };
          inlineFn(stubDb, { sessionId: 'arch-plan', now: 500 });
        }

        expect(batchSqls).toHaveLength(1);
        const plan = (
          originalPrepare(`EXPLAIN QUERY PLAN ${batchSqls[0]}`).all(
            ...Array((batchSqls[0].match(/\?/g) ?? []).length).fill(0),
          ) as Array<{ detail: string }>
        ).map((row) => row.detail).join('\n');
        expect(plan).toMatch(/SEARCH messages USING INDEX idx_messages_session_created/i);
        expect(plan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/i);
      } finally {
        db.close();
      }
    },
  );

  it.each([false, true])(
    'paginates multi-page archived sessions across identical created_at timestamps and >100 rows without skipping or duplicating rows (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        await client.exec('CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages (session_id, created_at)');
        await seedSession(client, 'arch-paginated');
        const padding = '图'.repeat(3000);
        const imageUrl = `cindy-media://blobs/${'1'.repeat(64)}.png`;
        const videoUrl = `cindy-media://blobs/${'2'.repeat(64)}.mp4`;
        const audioUrl = `cindy-media://blobs/${'3'.repeat(64)}.mp3`;
        const trackUrl = `cindy-media://blobs/${'4'.repeat(64)}.mp3`;
        const imagePayload = JSON.stringify({ ok: true, xdt_image_urls: [imageUrl], output: padding });
        const videoPayload = JSON.stringify({ ok: true, xdt_video_urls: [videoUrl], output: padding });
        const audioPayload = JSON.stringify({ ok: true, xdt_audio_urls: [audioUrl], output: padding });
        const audioTrackPayload = JSON.stringify({
          ok: true,
          xdt_audio_tracks: [
            {
              kind: 'music',
              xdt_audio_url: trackUrl,
              title: 'Paginated Track',
              tags: 'ambient',
              lyrics: '',
              duration_seconds: 15,
            },
          ],
          output: padding,
        });
        const cardPayload = JSON.stringify({
          ok: true,
          xdt_card_id: 'paginated-card-1',
          xdt_anchor_card_id: 'paginated-anchor-1',
          xdt_card_turn_end: true,
          output: padding,
        });
        const smallCardPayload = JSON.stringify({ ok: true, xdt_card_id: 'paginated-small-card' });
        const ordinaryPayload = JSON.stringify({ ok: true, output: 'x'.repeat(2048) });

        const specialByIndex = new Map<number, string>([
          [1, smallCardPayload],
          [2, imagePayload],
          [100, videoPayload],
          [101, audioPayload],
          [102, cardPayload],
          [103, audioTrackPayload],
          [104, smallCardPayload],
          [201, imagePayload],
          [202, videoPayload],
          [203, audioPayload],
          [252, cardPayload],
        ]);

        const totalRows = 255;
        for (let i = 0; i < totalRows; i += 1) {
          const createdAt = i < 2 ? 0 : i < 122 ? 1000 : 1001 + (i - 122);
          const content = specialByIndex.get(i) ?? ordinaryPayload;
          await client.exec(
            `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, created_at)
             VALUES (?, ?, 'arch-paginated', 'tool_result', ?, ?, ?)`,
            [`pg-${i}`, `pg-${i}`, content, `tu-${i}`, createdAt],
          );
        }

        await client.exec("UPDATE sessions SET status = 'archived' WHERE id = 'arch-paginated'");
        const firstPass = await client.tx('toolResults.compactSession', {
          sessionId: 'arch-paginated',
          now: 5000,
        });
        expect(firstPass.compactedRows).toBe(totalRows - 2);

        const rows = await client.query<{ id: string; content: string }>(
          "SELECT id, content FROM messages WHERE session_id = 'arch-paginated' AND role = 'tool_result'",
        );
        expect(rows).toHaveLength(totalRows);
        const byId = new Map(rows.map((row) => [row.id, row.content]));

        for (let i = 0; i < totalRows; i += 1) {
          const content = byId.get(`pg-${i}`)!;
          const special = specialByIndex.get(i);
          if (!special) {
            expect(parseToolResultCompactionMarker(content)).toMatchObject({
              type: 'tool_result_compacted',
              version: 1,
              originalBytes: Buffer.byteLength(ordinaryPayload, 'utf8'),
              diagnostics: { ok: true },
            });
          } else if (special === smallCardPayload) {
            expect(content).toBe(smallCardPayload);
          } else if (special === imagePayload) {
            expect(extractPayloadToolResultMedia(content)).toMatchObject([{ kind: 'image', url: imageUrl }]);
            expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(Buffer.byteLength(imagePayload, 'utf8'));
          } else if (special === videoPayload) {
            expect(extractPayloadToolResultMedia(content)).toMatchObject([{ kind: 'video', url: videoUrl }]);
            expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(Buffer.byteLength(videoPayload, 'utf8'));
          } else if (special === audioPayload) {
            expect(extractPayloadToolResultMedia(content)).toMatchObject([{ kind: 'audio', url: audioUrl }]);
            expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(Buffer.byteLength(audioPayload, 'utf8'));
          } else if (special === audioTrackPayload) {
            expect(extractPayloadToolResultMedia(content)).toMatchObject([
              { kind: 'audio', url: trackUrl, title: 'Paginated Track' },
            ]);
            expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(Buffer.byteLength(audioTrackPayload, 'utf8'));
          } else if (special === cardPayload) {
            expect(extractPayloadToolCardIds(content)).toEqual(['paginated-card-1', 'paginated-anchor-1']);
            expect(extractPayloadTurnEndCardIds(content)).toEqual(['paginated-card-1']);
            expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(Buffer.byteLength(cardPayload, 'utf8'));
          }
        }

        await expect(
          client.tx('toolResults.compactSession', { sessionId: 'arch-paginated', now: 6000 }),
        ).resolves.toEqual({ compactedRows: 0, originalBytes: 0 });
      }, { useInlineWorker });
    },
  );

  it.each([false, true])(
    'falls back to rowid pagination for archived compaction when minimal messages table lacks created_at (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        await client.exec('DROP TABLE messages');
        await client.exec(
          'CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL)',
        );
        await seedSession(client, 'arch-min');
        const imageUrl = `cindy-media://blobs/${'9'.repeat(64)}.png`;
        const rich = JSON.stringify({ ok: true, xdt_image_urls: [imageUrl], output: '图'.repeat(3000) });
        await client.exec(
          `INSERT INTO messages (id, session_id, role, content)
           VALUES ('min-ord', 'arch-min', 'tool_result', 'ORIGINAL'),
                  ('min-img', 'arch-min', 'tool_result', ?)`,
          [rich],
        );
        await client.exec("UPDATE sessions SET status = 'archived' WHERE id = 'arch-min'");

        const result = await client.tx('toolResults.compactSession', { sessionId: 'arch-min', now: 500 });
        expect(result.compactedRows).toBe(2);

        const rows = await client.query<{ id: string; content: string }>(
          "SELECT id, content FROM messages WHERE session_id = 'arch-min' ORDER BY id",
        );
        const byId = new Map(rows.map((row) => [row.id, row.content]));
        expect(parseToolResultCompactionMarker(byId.get('min-ord')!)).toMatchObject({
          type: 'tool_result_compacted',
          version: 1,
        });
        expect(extractPayloadToolResultMedia(byId.get('min-img')!)).toMatchObject([{ kind: 'image', url: imageUrl }]);
        expect(Buffer.byteLength(byId.get('min-img')!, 'utf8')).toBeLessThan(Buffer.byteLength(rich, 'utf8'));

        await expect(
          client.tx('toolResults.compactSession', { sessionId: 'arch-min', now: 600 }),
        ).resolves.toEqual({ compactedRows: 0, originalBytes: 0 });
      }, { useInlineWorker });
    },
  );

  it.each([false, true])(
    'lets reads run between archived compaction batches and matches the single-pass result (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        await seedToolResults(client, 'batched', 1_050);
        await seedToolResults(client, 'single', 1_050);
        const countCompacted = async () => (await client.queryOne<{ n: number }>(
          "SELECT COUNT(*) AS n FROM messages WHERE session_id = 'batched' AND content LIKE '{\"type\":\"tool_result_compacted\"%'",
        ))!.n;

        let settled = false;
        const compacting = compactSessionToolResults({
          client, sessionId: 'batched', drainWrites: async () => undefined,
        }).finally(() => { settled = true; });
        const observed: number[] = [];
        while (!settled) observed.push(await countCompacted());
        await compacting;
        const total = await countCompacted();

        expect(total).toBeGreaterThan(900);
        expect(observed.some((count) => count > 0 && count < total)).toBe(true);

        await client.tx('toolResults.compactSession', { sessionId: 'single', now: 1 });
        expect(await readToolResults(client, 'batched')).toEqual(await readToolResults(client, 'single'));
      }, { useInlineWorker });
    },
  );

  it.each([false, true])(
    'compacts deleted tasks in batches down to the earliest stored timestamp (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        for (const sessionId of ['batched', 'single']) {
          await seedToolResults(client, sessionId, 250);
          await client.exec("UPDATE sessions SET status = 'deleted' WHERE id = ?", [sessionId]);
          await client.exec('UPDATE messages SET created_at = ? WHERE id = ?', [Number.MIN_SAFE_INTEGER - 1, `${sessionId}-0`]);
        }
        await compactSessionToolResults({ client, sessionId: 'batched', drainWrites: async () => undefined });
        await client.tx('toolResults.compactSession', { sessionId: 'single', now: 1 });

        const batched = await readToolResults(client, 'batched');
        expect(batched[0]).toMatchObject({ type: 'tool_result_compacted' });
        expect(batched).toEqual(await readToolResults(client, 'single'));
      }, { useInlineWorker });
    },
  );

  it('resumes an interrupted archived compaction and leaves finished rows untouched', async () => {
    await withClient(async (client) => {
      await seedToolResults(client, 'resumed', 450);
      await seedToolResults(client, 'single', 450);
      let batches = 0;
      const interrupted: DbClient = Object.create(client, {
        tx: {
          value: async (...args: Parameters<DbClient['tx']>) => {
            batches += 1;
            if (batches === 3) throw new Error('window closed');
            return client.tx(...args);
          },
        },
      });
      await compactSessionToolResults({
        client: interrupted, sessionId: 'resumed', drainWrites: async () => undefined,
      });
      const finished = (await client.query<{ id: string; content: string }>(
        "SELECT id, content FROM messages WHERE session_id = 'resumed' AND content LIKE '{\"type\":\"tool_result_compacted\"%' ORDER BY id",
      ));
      expect(finished.length).toBeGreaterThan(100);
      expect(finished.length).toBeLessThan(200);

      await compactSessionToolResults({ client, sessionId: 'resumed', drainWrites: async () => undefined });
      const after = new Map((await client.query<{ id: string; content: string }>(
        "SELECT id, content FROM messages WHERE session_id = 'resumed'",
      )).map((row) => [row.id, row.content]));
      for (const row of finished) expect(after.get(row.id)).toBe(row.content);
      await client.tx('toolResults.compactSession', { sessionId: 'single', now: 1 });
      expect(await readToolResults(client, 'resumed')).toEqual(await readToolResults(client, 'single'));
    });
  });

  it('stops compacting once the archived session is restored', async () => {
    await withClient(async (client) => {
      await seedToolResults(client, 'restored-midway', 450);
      let batches = 0;
      const restoring: DbClient = Object.create(client, {
        tx: {
          value: async (...args: Parameters<DbClient['tx']>) => {
            const result = await client.tx(...args);
            batches += 1;
            if (batches === 1) await client.exec("UPDATE sessions SET status = 'active' WHERE id = 'restored-midway'");
            return result;
          },
        },
      });
      await compactSessionToolResults({
        client: restoring, sessionId: 'restored-midway', drainWrites: async () => undefined,
      });
      expect(batches).toBe(2);
      const untouched = await client.queryOne<{ n: number }>(
        "SELECT COUNT(*) AS n FROM messages WHERE session_id = 'restored-midway' AND content LIKE '%plain output%'",
      );
      expect(untouched!.n).toBeGreaterThan(300);
    });
  });

  it.each([false, true])(
    'compacts SSH sessions and every local source while skipping restored sessions (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        const sourceSessionIds = SESSION_SOURCES.map((source) => `source-${source}`);
        for (const id of ['ssh', 'orca', 'turn', 'restored', ...sourceSessionIds]) {
          await seedSession(client, id);
          await client.exec("UPDATE sessions SET status = 'archived' WHERE id = ?", [id]);
          await client.exec(
            `INSERT INTO messages
              (id, client_id, session_id, role, content, tool_use_id, created_at)
             VALUES (?, ?, ?, 'tool_result', ?, ?, 1)`,
            [
              `message-${id}`,
              `client-${id}`,
              id,
              JSON.stringify('x'.repeat(70 * 1024)),
              `tool-${id}`,
            ],
          );
        }
        await client.exec("UPDATE sessions SET remote_host_id = 'host-1' WHERE id = 'ssh'");
        for (const source of SESSION_SOURCES) {
          await client.exec('UPDATE sessions SET source = ? WHERE id = ?', [
            source,
            `source-${source}`,
          ]);
        }
        await client.exec("UPDATE sessions SET orca_role = 'lead' WHERE id = 'orca'");
        await client.exec(
          "UPDATE sessions SET active_turn_started_at = 10, last_turn_ended_at = 9 WHERE id = 'turn'",
        );
        await client.exec("UPDATE sessions SET status = 'active' WHERE id = 'restored'");

        for (const sessionId of ['restored']) {
          await expect(
            client.tx('toolResults.compactSession', {
              sessionId,
              now: 2,
            }),
          ).resolves.toEqual({ compactedRows: 0, originalBytes: 0 });
        }
        for (const sessionId of [...sourceSessionIds, 'ssh', 'orca', 'turn']) {
          await expect(
            client.tx('toolResults.compactSession', {
              sessionId,
              now: 2,
            }),
          ).resolves.toEqual({ compactedRows: 1, originalBytes: 70 * 1024 + 2 });
        }
        const rows = await client.query<{ id: string; content: string }>(
          'SELECT id, content FROM messages ORDER BY id',
        );
        expect(
          rows.filter((row) => {
            try {
              return JSON.parse(row.content)?.type === 'tool_result_compacted';
            } catch {
              return false;
            }
          }).map((row) => row.id),
        ).toEqual(
          [
            'message-ssh',
            'message-orca',
            'message-turn',
            ...sourceSessionIds.map((id) => `message-${id}`),
          ].sort(),
        );
      }, { useInlineWorker });
    },
  );

  it.each([false, true])('sessionImport.execute messages keeps tombstoned, rewound and compacted rows (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      const marker = JSON.stringify({ type: 'tool_result_compacted', version: 1, originalBytes: 80_000, compactedAt: 500 });
      await client.exec(
        `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, created_at, rewind_at) VALUES
          ('t', 'import:s1:tomb', 's1', 'message_tombstone', 'null', NULL, NULL, 1000, NULL),
          ('r', 'import:s1:rew', 's1', 'assistant', '"kept"', NULL, NULL, 1100, 5000),
          ('c', 'import:s1:comp', 's1', 'tool_result', ?, 'tool-2', NULL, 1200, NULL),
          ('p', 'import:s1:part', 's1', 'tool_result', '{"type":"tool_result_compacted","version":1,', 'tool-3', NULL, 1300, NULL)`,
        [marker],
      );
      const row = (key: string, role: string, content: string, createdAt: number, toolUseId: string | null = null) =>
        ({ key, role, content: JSON.stringify(content), toolUseId, agentMeta: null, agentKind: null, createdAt });
      const write = () => client.tx('sessionImport.execute', {
        action: 'messages', sessionId: 's1', clientIdPrefix: 'import:s1:', idPrefix: 'imp-s1-',
        rows: [
          row('tomb', 'assistant', 'secret body', 1000),
          row('rew', 'assistant', 'replacement', 1100),
          row('comp', 'tool_result', 'restored full body', 1200, 'tool-2'),
          row('part', 'tool_result', 'replacement full body', 1300, 'tool-3'),
          row('new', 'user', 'fresh', 1400),
        ],
      });
      await expect(write()).resolves.toEqual({ changed: 2 });
      await expect(write()).resolves.toEqual({ changed: 0 });
      const rows = await client.query<{ client_id: string; role: string; content: string; rewind_at: number | null }>(
        "SELECT client_id, role, content, rewind_at FROM messages WHERE session_id = 's1' ORDER BY created_at",
      );
      expect(rows).toEqual([
        { client_id: 'import:s1:tomb', role: 'message_tombstone', content: 'null', rewind_at: null },
        { client_id: 'import:s1:rew', role: 'assistant', content: '"kept"', rewind_at: 5000 },
        { client_id: 'import:s1:comp', role: 'tool_result', content: marker, rewind_at: null },
        { client_id: 'import:s1:part', role: 'tool_result', content: JSON.stringify('replacement full body'), rewind_at: null },
        { client_id: 'import:s1:new', role: 'user', content: JSON.stringify('fresh'), rewind_at: null },
      ]);
    }, { useInlineWorker });
  });

  it.each([false, true])('sessionImport.execute messages batches multi-hundred upserts with exact changed counts (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 's-batch');
      await client.exec(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES ('t0', 'imp:k-0', 's-batch', 'message_tombstone', 'null', 1000, NULL)",
      );
      const rows = Array.from({ length: 425 }, (_, i) => ({
        key: `k-${i}`,
        role: 'assistant',
        content: JSON.stringify(`msg-${i}`),
        toolUseId: null,
        agentMeta: null,
        agentKind: 'cc',
        createdAt: 1000 + i,
      }));
      rows.push({
        key: 'k-10',
        role: 'assistant',
        content: JSON.stringify('msg-10-updated'),
        toolUseId: null,
        agentMeta: null,
        agentKind: 'cc',
        createdAt: 1010,
      });
      await expect(
        client.tx('sessionImport.execute', {
          action: 'messages',
          sessionId: 's-batch',
          clientIdPrefix: 'imp:',
          idPrefix: 'imp-id-',
          rows,
        }),
      ).resolves.toEqual({ changed: 425 });
      await expect(
        client.queryOne('SELECT content FROM messages WHERE session_id = ? AND client_id = ?', ['s-batch', 'imp:k-10']),
      ).resolves.toEqual({ content: JSON.stringify('msg-10-updated') });
      await expect(
        client.queryOne('SELECT role FROM messages WHERE session_id = ? AND client_id = ?', ['s-batch', 'imp:k-0']),
      ).resolves.toEqual({ role: 'message_tombstone' });
      await expect(
        client.queryOne('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', ['s-batch']),
      ).resolves.toEqual({ n: 425 });
    }, { useInlineWorker });
  });

  it.each([false, true])('sessionImport.execute abort only removes the hidden task of its own request (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await client.exec('ALTER TABLE sessions ADD COLUMN hidden_at INTEGER');
      await client.exec('CREATE TABLE session_imports (session_id TEXT PRIMARY KEY, request_id TEXT)');
      await seedSession(client, 'imp-x');
      await client.exec("UPDATE sessions SET hidden_at = 1000 WHERE id = 'imp-x'");
      await client.exec("INSERT INTO session_imports (session_id, request_id) VALUES ('imp-x', 'req-b')");
      await expect(client.tx('sessionImport.execute', { action: 'abort', sessionId: 'imp-x', requestId: 'req-a' }))
        .resolves.toEqual({ removed: 0 });
      await expect(client.tx('sessionImport.execute', { action: 'abort', sessionId: 'imp-x', requestId: 'req-b' }))
        .resolves.toEqual({ removed: 1 });
    }, { useInlineWorker });
  });

  it.each([false, true])('sessionImport.execute commit updates workingDir and workspaceKind when recovering a legacy dialogue import (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await client.exec('ALTER TABLE sessions ADD COLUMN hidden_at INTEGER');
      await client.exec(`CREATE TABLE session_imports (
        session_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        source_fingerprint TEXT,
        source_version TEXT,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        issue TEXT,
        original_cwd TEXT,
        request_id TEXT,
        imported_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      await seedSession(client, 'imp-legacy-dialogue');
      await seedSession(client, 'imp-project');
      await seedSession(client, 'imp-visible');
      await client.exec("UPDATE sessions SET working_dir = NULL, workspace_kind = 'project', hidden_at = 1000 WHERE id = 'imp-legacy-dialogue'");
      await client.exec("UPDATE sessions SET working_dir = '/repo', workspace_kind = 'project', hidden_at = 1000 WHERE id = 'imp-project'");
      await client.exec("UPDATE sessions SET working_dir = '/managed/dialogues/keep', workspace_kind = 'dialogue', sdk_session_id = 'live-native-id', hidden_at = NULL WHERE id = 'imp-visible'");
      await client.exec(`INSERT INTO session_imports (session_id, source, source_session_id, mode, status, original_cwd, request_id, imported_at, updated_at) VALUES
        ('imp-legacy-dialogue', 'claude', 'legacy-1', 'handoff', 'importing', NULL, 'req-1', 1000, 1000),
        ('imp-project', 'claude', 'proj-1', 'handoff', 'importing', '/repo', 'req-1', 1000, 1000),
        ('imp-visible', 'claude', 'vis-1', 'native', 'ready', NULL, 'req-0', 900, 900)`);
      await expect(client.tx('sessionImport.execute', {
        action: 'begin',
        now: 2000,
        session: {
          id: 'imp-legacy-dialogue',
          title: 'Recovered dialogue',
          workingDir: '/managed/dialogues/imp-legacy-dialogue-abc',
          workspaceKind: 'dialogue',
          model: 'default',
          providerId: null,
          effort: 'high',
          permissionMode: 'auto',
          status: 'active',
          tokensUsed: 0,
          userSendAt: 1000,
          agentKind: 'cc',
          createdAt: 1000,
          updatedAt: 1000,
        },
        record: {
          source: 'claude',
          sourceSessionId: 'legacy-1',
          fingerprint: '10:1000',
          version: null,
          mode: 'handoff',
          originalCwd: null,
          requestId: 'req-1',
        },
      })).resolves.toEqual({ created: false });
      await expect(client.tx('sessionImport.execute', {
        action: 'commit',
        sessionId: 'imp-legacy-dialogue',
        now: 2001,
        status: 'ready',
        mode: 'handoff',
        issue: null,
        unhide: true,
        sessionPatch: {
          sdkSessionId: null,
          workingDir: '/managed/dialogues/imp-legacy-dialogue-abc',
          workspaceKind: 'dialogue',
          onlyIfHidden: true,
        },
      })).resolves.toEqual({ ok: true });
      await expect(client.tx('sessionImport.execute', {
        action: 'commit',
        sessionId: 'imp-project',
        now: 2002,
        status: 'ready',
        mode: 'handoff',
        issue: null,
        unhide: true,
        sessionPatch: { sdkSessionId: null, onlyIfHidden: true },
      })).resolves.toEqual({ ok: true });
      await expect(client.tx('sessionImport.execute', {
        action: 'commit',
        sessionId: 'imp-visible',
        now: 2003,
        status: 'action',
        mode: 'handoff',
        issue: 'missing-dir',
        unhide: true,
        sessionPatch: {
          sdkSessionId: null,
          workingDir: '/managed/dialogues/clobber',
          workspaceKind: 'project',
          onlyIfHidden: true,
        },
        marker: {
          id: 'marker-late-1',
          clientId: 'import:imp-visible:marker',
          content: 'late handoff marker',
          createdAt: 2003,
        },
      })).resolves.toEqual({ ok: true });
      await expect(
        client.queryOne('SELECT working_dir, workspace_kind, hidden_at FROM sessions WHERE id = ?', ['imp-legacy-dialogue']),
      ).resolves.toEqual({
        working_dir: '/managed/dialogues/imp-legacy-dialogue-abc',
        workspace_kind: 'dialogue',
        hidden_at: null,
      });
      await expect(
        client.queryOne('SELECT working_dir, workspace_kind, hidden_at FROM sessions WHERE id = ?', ['imp-project']),
      ).resolves.toEqual({
        working_dir: '/repo',
        workspace_kind: 'project',
        hidden_at: null,
      });
      await expect(
        client.queryOne('SELECT working_dir, workspace_kind, sdk_session_id, hidden_at FROM sessions WHERE id = ?', ['imp-visible']),
      ).resolves.toEqual({
        working_dir: '/managed/dialogues/keep',
        workspace_kind: 'dialogue',
        sdk_session_id: 'live-native-id',
        hidden_at: null,
      });
      await expect(
        client.queryOne('SELECT mode, status, issue FROM session_imports WHERE session_id = ?', ['imp-visible']),
      ).resolves.toEqual({
        mode: 'native',
        status: 'ready',
        issue: null,
      });
      await expect(
        client.queryOne('SELECT COUNT(*) AS count FROM messages WHERE session_id = ?', ['imp-visible']),
      ).resolves.toEqual({ count: 0 });
      await expect(client.tx('sessionImport.execute', {
        action: 'commit',
        sessionId: 'imp-project',
        now: 2004,
        status: 'ready',
        issue: null,
        unhide: true,
        sessionPatch: { workingDir: '/relocated-repo' },
      })).resolves.toEqual({ ok: true });
      await expect(
        client.queryOne('SELECT working_dir, workspace_kind FROM sessions WHERE id = ?', ['imp-project']),
      ).resolves.toEqual({
        working_dir: '/relocated-repo',
        workspace_kind: 'project',
      });
    }, { useInlineWorker });
  });

  it.each([false, true])('stages message publication without exposing live history or list changes (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 's1');
      await client.exec("UPDATE sessions SET list_preview='keep', list_message_count=7 WHERE id='s1'");
      const args = { id: 'staged', clientId: 'private', sessionId: 's1', role: 'assistant', content: 'private result',
        toolUseId: null, agentMeta: null, agentKind: null, createdAt: 100, guarded: false };
      await expect(client.tx('message.insert', { ...args, publication: 'stage' })).resolves.toEqual({ changes: 1 });
      await expect(client.queryOne('SELECT COUNT(*) AS count FROM messages')).resolves.toEqual({ count: 0 });
      await expect(client.queryOne("SELECT list_preview, list_message_count FROM sessions WHERE id='s1'"))
        .resolves.toEqual({ list_preview: 'keep', list_message_count: 7 });
      await expect(client.tx('message.insert', { ...args, publication: 'publish' })).resolves.toEqual({ changes: 1 });
      await expect(client.queryOne('SELECT client_id, content, rewind_at FROM messages'))
        .resolves.toEqual({ client_id: 'private', content: 'private result', rewind_at: null });
      await expect(client.queryOne("SELECT list_preview, list_message_count FROM sessions WHERE id='s1'"))
        .resolves.toEqual({ list_preview: null, list_message_count: 8 });
      await expect(client.tx('message.insert', { ...args, publication: 'publish' })).resolves.toEqual({ changes: 0 });
    }, { useInlineWorker });
  });

  it.each([false, true])('checks the active session and its native ID and clear boundary in the publish transaction (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 's1');
      const args = { id: 'handoff', clientId: 'handoff', sessionId: 's1', role: 'agent_switch', content: '{}',
        toolUseId: null, agentMeta: null, agentKind: null, createdAt: 100, guarded: false };
      await client.tx('message.insert', { ...args, publication: 'stage' });
      const publish = () => client.tx('message.insert', {
        ...args, publication: 'publish', publicationGuard: { sdkSessionId: 'replacement', clearedAt: null },
      });
      for (const patch of [
        "status = 'archived', sdk_session_id = 'replacement', cleared_at = NULL",
        "status = 'deleted', sdk_session_id = 'replacement', cleared_at = NULL",
        "status = 'active', sdk_session_id = 'newer', cleared_at = NULL",
        "status = 'active', sdk_session_id = 'replacement', cleared_at = 10",
      ]) {
        await client.exec('UPDATE sessions SET ' + patch + " WHERE id = 's1'");
        await expect(publish()).resolves.toEqual({ changes: 0 });
        await expect(client.query('SELECT id FROM messages')).resolves.toEqual([]);
      }
      await client.exec("UPDATE sessions SET cleared_at = NULL WHERE id = 's1'");
      await expect(publish()).resolves.toEqual({ changes: 1 });
      await expect(client.query('SELECT id FROM messages')).resolves.toEqual([{ id: 'handoff' }]);
    }, { useInlineWorker });
  });

  it.each([false, true])('rolls back only the exact published row and invalidates cached projections (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 's1');
      const args = { id: 'published', clientId: 'private', sessionId: 's1', role: 'assistant', content: 'private result',
        toolUseId: null, agentMeta: null, agentKind: null, createdAt: 100, guarded: false };
      await client.tx('message.insert', { ...args, publication: 'stage' });
      await client.tx('message.insert', { ...args, publication: 'publish' });
      await client.tx('message.insert', { ...args, id: 'other', clientId: 'other' });
      for (const mismatch of [{ id: 'old-id' }, { sessionId: 'other-session' }, { clientId: 'old-key' },
        { role: 'user' }, { content: 'old body' }, { toolUseId: 'old-tool' }, { agentMeta: '{}' },
        { agentKind: 'pi' }, { createdAt: 99 }]) {
        await expect(client.tx('message.insert', { ...args, ...mismatch, publication: 'rollback' }))
          .resolves.toEqual({ changes: 0 });
      }
      await client.exec("UPDATE sessions SET list_preview='private result', list_message_count=2 WHERE id='s1'");
      await expect(client.tx('message.insert', { ...args, publication: 'rollback' })).resolves.toEqual({ changes: 1 });
      await expect(client.query('SELECT id FROM messages')).resolves.toEqual([{ id: 'other' }]);
      await expect(client.queryOne("SELECT list_preview, list_message_count FROM sessions WHERE id='s1'"))
        .resolves.toEqual({ list_preview: null, list_message_count: null });
      await expect(client.tx('message.insert', { ...args, publication: 'rollback' })).resolves.toEqual({ changes: 0 });
      await client.tx('message.insert', { ...args, id: 'replacement' });
      await expect(client.tx('message.insert', { ...args, publication: 'rollback' })).resolves.toEqual({ changes: 0 });
      await expect(client.queryOne("SELECT id FROM messages WHERE client_id='private'"))
        .resolves.toEqual({ id: 'replacement' });
    }, { useInlineWorker });
  });

  it.each([false, true])('drops abandoned publication stages on worker restart without phantom history (inline=%s)', async useInlineWorker => {
    await withClient(async (client, reopen) => {
      await seedSession(client, 's1');
      const args = { id: 'abandoned', clientId: 'private', sessionId: 's1', role: 'assistant', content: 'never published',
        toolUseId: null, agentMeta: null, agentKind: null, createdAt: 100, guarded: false };
      for (let attempt = 0; attempt < 3; attempt++) {
        await client.tx('message.insert', { ...args, id: 'abandoned-' + attempt, publication: 'stage' });
      }
      await expect(client.queryOne('SELECT COUNT(*) AS count FROM messages')).resolves.toEqual({ count: 0 });
      const restarted = await reopen();
      await expect(restarted.queryOne('SELECT COUNT(*) AS count FROM messages')).resolves.toEqual({ count: 0 });
      await expect(restarted.queryOne("SELECT COUNT(*) AS count FROM sqlite_temp_master WHERE name='cindy_pending_message_publications'"))
        .resolves.toEqual({ count: 0 });
      await expect(restarted.tx('message.insert', { ...args, id: 'abandoned-0', publication: 'publish' })).resolves.toEqual({ changes: 0 });
      await restarted.tx('message.insert', { ...args, publication: 'stage' });
      await expect(restarted.tx('message.insert', { ...args, publication: 'publish' })).resolves.toEqual({ changes: 1 });
      await expect(restarted.queryOne('SELECT COUNT(*) AS count FROM messages')).resolves.toEqual({ count: 1 });
      await expect(restarted.queryOne('SELECT COUNT(*) AS count FROM temp.cindy_pending_message_publications')).resolves.toEqual({ count: 0 });
    }, { useInlineWorker });
  });

  it.each([false, true])('message.updateContent leaves an undone message alone only when asked to (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      await client.exec("UPDATE sessions SET list_preview = 'keep me', list_preview_role = 'assistant' WHERE id = 's1'");
      for (const [clientId, rewindAt] of [['shown', null], ['undone', 5]] as const) {
        await client.exec("INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, 's1', 'assistant', 'Old', 1, ?)",
          [clientId, clientId, rewindAt]);
      }
      const update = (clientId: string, content: string, unlessRewound?: boolean) =>
        client.tx('message.updateContent', { sessionId: 's1', clientId, content, unlessRewound });
      const text = async (clientId: string) =>
        ((await client.queryOne('SELECT content FROM messages WHERE client_id = ?', [clientId])) as { content: string }).content;
      const preview = async () =>
        ((await client.queryOne("SELECT list_preview FROM sessions WHERE id = 's1'")) as { list_preview: string | null }).list_preview;

      await expect(update('undone', 'New', true)).resolves.toEqual({ changes: 0 });
      expect([await text('undone'), await preview()]).toEqual(['Old', 'keep me']);
      await expect(update('undone', 'New')).resolves.toEqual({ changes: 1 });
      expect([await text('undone'), await preview()]).toEqual(['New', 'keep me']);
      await expect(update('shown', 'New', true)).resolves.toEqual({ changes: 1 });
      expect([await text('shown'), await preview()]).toEqual(['New', null]);
    }, { useInlineWorker });
  });

  it.each([false, true])(
    'message.insert keeps the list message count exact in the same transaction (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await seedSession(client, 's1');
          const seedCache = (count: number | null) =>
            client.exec(
              'UPDATE sessions SET list_preview = ?, list_preview_role = ?, list_message_count = ? WHERE id = ?',
              ['keep me', 'user', count, 's1'],
            );
          const readCache = () =>
            client.queryOne(
              'SELECT list_preview, list_preview_role, list_message_count FROM sessions WHERE id = ?',
              ['s1'],
            );
          const message = (clientId: string, role: string, extra: Record<string, unknown> = {}) => ({
            id: `m-${clientId}`,
            clientId,
            sessionId: 's1',
            role,
            content: role === 'user' ? JSON.stringify({ text: 'hi' }) : '[]',
            toolUseId: role === 'tool_result' ? 't1' : null,
            agentMeta: null,
            agentKind: 'cc',
            createdAt: 1,
            guarded: false,
            ...extra,
          });
          const realCount = async () =>
            ((await client.queryOne('SELECT count(*) AS n FROM messages WHERE session_id = ?', ['s1'])) as { n: number }).n;

          await seedCache(0);
          await expect(client.tx('message.insert', message('c1', 'user'))).resolves.toEqual({ changes: 1 });
          await expect(readCache()).resolves.toEqual({ list_preview: null, list_preview_role: null, list_message_count: 1 });

          await seedCache(1);
          await expect(client.tx('message.insert', message('c2', 'tool_result'))).resolves.toEqual({ changes: 1 });
          await expect(readCache()).resolves.toEqual({ list_preview: 'keep me', list_preview_role: 'user', list_message_count: 2 });

          await expect(
            client.tx('message.insert', message('c2', 'tool_result', { id: 'm-dup', guarded: true, expectedClearBoundaryMs: null })),
          ).resolves.toEqual({ changes: 0 });
          await expect(readCache()).resolves.toEqual({ list_preview: 'keep me', list_preview_role: 'user', list_message_count: 2 });

          await expect(client.tx('message.insert', message('c3', 'assistant', { publication: 'stage' }))).resolves.toEqual({ changes: 1 });
          await expect(readCache()).resolves.toEqual({ list_preview: 'keep me', list_preview_role: 'user', list_message_count: 2 });
          await expect(client.tx('message.insert', message('c3', 'assistant', { publication: 'publish' }))).resolves.toEqual({ changes: 1 });
          await expect(readCache()).resolves.toEqual({ list_preview: null, list_preview_role: null, list_message_count: 3 });
          await expect(realCount()).resolves.toBe(3);

          await seedCache(3);
          await expect(client.tx('message.insert', message('c3', 'assistant', { publication: 'rollback' }))).resolves.toEqual({ changes: 1 });
          await expect(readCache()).resolves.toEqual({ list_preview: null, list_preview_role: null, list_message_count: null });

          await seedCache(null);
          await expect(client.tx('message.insert', message('c4', 'tool_result'))).resolves.toEqual({ changes: 1 });
          await expect(readCache()).resolves.toEqual({ list_preview: 'keep me', list_preview_role: 'user', list_message_count: null });
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'message.leaseMutate adjusts the list message count by the rows it changes (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await seedSession(client, 's1');
          const setCount = (count: number | null) =>
            client.exec('UPDATE sessions SET list_message_count = ? WHERE id = ?', [count, 's1']);
          const readCount = async () =>
            ((await client.queryOne('SELECT list_message_count AS n FROM sessions WHERE id = ?', ['s1'])) as { n: number | null }).n;
          const lease = (op: string, extra: Record<string, unknown>) =>
            client.tx('message.leaseMutate', { op, sessionId: 's1', clientId: 'lease-a', ...extra });

          await setCount(4);
          await expect(lease('insert', { id: 'l1', content: 'token-1', agentMeta: null, createdAt: 1 })).resolves.toEqual({ changes: 1 });
          await expect(readCount()).resolves.toBe(5);
          await expect(lease('insert', { id: 'l2', content: 'token-2', agentMeta: null, createdAt: 2 })).resolves.toEqual({ changes: 0 });
          await expect(readCount()).resolves.toBe(5);
          await expect(lease('deleteByContent', { content: 'token-2' })).resolves.toEqual({ changes: 0 });
          await expect(readCount()).resolves.toBe(5);
          await expect(lease('deleteByContent', { content: 'token-1' })).resolves.toEqual({ changes: 1 });
          await expect(readCount()).resolves.toBe(4);

          await expect(lease('insert', { id: 'l3', content: 'token-3', agentMeta: null, createdAt: 3 })).resolves.toEqual({ changes: 1 });
          await setCount(0);
          await expect(lease('deleteById', { id: 'l3' })).resolves.toEqual({ changes: 1 });
          await expect(readCount()).resolves.toBeNull();

          await expect(lease('insert', { id: 'l4', content: 'token-4', agentMeta: null, createdAt: 4 })).resolves.toEqual({ changes: 1 });
          await expect(readCount()).resolves.toBeNull();
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'session import and treeRehydrate invalidate list projection only when messages change (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await seedSession(client, 's1');
          const seedCache = async () => {
            await client.exec(
              'UPDATE sessions SET list_preview = ?, list_preview_role = ?, list_message_count = ? WHERE id = ?',
              ['stale preview', 'user', 4, 's1'],
            );
          };
          const readCache = () =>
            client.queryOne(
              'SELECT list_preview, list_preview_role, list_message_count FROM sessions WHERE id = ?',
              ['s1'],
            );
          const stale = {
            list_preview: 'stale preview',
            list_preview_role: 'user',
            list_message_count: 4,
          };
          const cleared = {
            list_preview: null,
            list_preview_role: null,
            list_message_count: null,
          };

          const importRows = (rows: Array<{ key: string; content: string; createdAt: number }>) =>
            client.tx('sessionImport.execute', {
              action: 'messages', sessionId: 's1', clientIdPrefix: 'import:s1:', idPrefix: 'imp-s1-',
              rows: rows.map((r) => ({ key: r.key, role: 'assistant', content: JSON.stringify(r.content), toolUseId: null, agentMeta: null, agentKind: null, createdAt: r.createdAt })),
            });
          await seedCache();
          expect(await importRows([])).toEqual({ changed: 0 });
          await expect(readCache()).resolves.toEqual(stale);

          expect(await importRows([{ key: '1', content: 'imported', createdAt: 2000 }])).toEqual({ changed: 1 });
          await expect(readCache()).resolves.toEqual(cleared);

          await seedCache();
          expect(await importRows([{ key: '1', content: 'imported', createdAt: 2000 }])).toEqual({ changed: 0 });
          await expect(readCache()).resolves.toEqual(stale);

          await seedCache();
          await client.exec("UPDATE sessions SET im_channel = '' WHERE id = 's1'");
          await client.tx('session.treeRehydrate', {
            sessionId: 's1',
            now: 4000,
            contextTokens: 1,
            contextWindow: 200000,
            messages: [
              {
                id: 'tree-1',
                clientId: 'tree-1',
                role: 'assistant',
                content: JSON.stringify('active branch'),
                toolUseId: null,
                agentMeta: null,
                agentKind: 'pi',
                createdAt: 2500,
              },
            ],
          });
          await expect(readCache()).resolves.toEqual(cleared);
          await expect(client.queryOne('SELECT im_channel FROM sessions WHERE id = ?', ['s1'])).resolves.toEqual({ im_channel: null });
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'rewind.commit soft-deletes messages and resets session context (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        await seedSession(client, 's1');
        await client.exec('UPDATE sessions SET codex_plan_json = ? WHERE id = ?', [
          JSON.stringify({ turnId: 'turn-old', plan: [], state: 'sealed' }),
          's1',
        ]);
        await client.exec(
          'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)',
          ['m1', 'c1', 's1', 'user', 'before', 100, 'm2', 'c2', 's1', 'assistant', 'after', 200],
        );

        await expect(client.tx('rewind.commit', {
          sessionId: 's1',
          targetCreatedAt: 200,
          sdkSessionId: 'sdk-after-rewind',
          now: 999,
        })).resolves.toEqual(['c2']);

        await expect(client.query('SELECT id, rewind_at FROM messages ORDER BY id')).resolves.toEqual(
          [
            { id: 'm1', rewind_at: null },
            { id: 'm2', rewind_at: 999 },
          ],
        );
        await expect(
          client.queryOne(
            'SELECT user_send_at, context_tokens, context_window, sdk_session_id, codex_plan_json FROM sessions WHERE id = ?',
            ['s1'],
          ),
        ).resolves.toEqual({
          user_send_at: 999,
          context_tokens: 0,
          context_window: 0,
          sdk_session_id: 'sdk-after-rewind',
          codex_plan_json: null,
        });
      }, { useInlineWorker });
    },
  );

  it.each([false, true])(
    'rewind.commit requireLatestUser skips hidden synthetic/autoResume/subagent user rows but blocks newer visible user rows (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        await seedSession(client, 's-edit');
        await client.exec(
          `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES
            ('m1', 'u1', 's-edit', 'user', 'first visible prompt', NULL, 100),
            ('m2', 'e1', 's-edit', 'error', '{"message":"at capacity"}', NULL, 150),
            ('m3', 'cont1', 's-edit', 'user', '{"text":"[UI_ACTION_TRIGGER] The previous turn errored."}', NULL, 200),
            ('m4', 'auto1', 's-edit', 'user', '继续', '{"autoResume":true}', 250),
            ('m5', 'sub1', 's-edit', 'user', 'subagent prompt', '{"parentUuid":"toolu_01ABCDEF"}', 260)`,
        );

        await expect(
          client.tx('rewind.commit', {
            sessionId: 's-edit',
            targetCreatedAt: 100,
            targetMessageId: 'm1',
            targetClientId: 'u1',
            requireLatestUser: true,
            now: 999,
          }),
        ).resolves.toEqual(['auto1', 'cont1', 'e1', 'sub1', 'u1']);

        await seedSession(client, 's-blocked');
        await client.exec(
          `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES
            ('b1', 'u1', 's-blocked', 'user', 'first visible prompt', NULL, 100),
            ('b2', 'cont1', 's-blocked', 'user', '[UI_ACTION_TRIGGER] Continue.', NULL, 150),
            ('b3', 'u2', 's-blocked', 'user', 'second visible prompt', NULL, 200)`,
        );
        await expect(
          client.tx('rewind.commit', {
            sessionId: 's-blocked',
            targetCreatedAt: 100,
            targetMessageId: 'b1',
            targetClientId: 'u1',
            requireLatestUser: true,
            now: 999,
          }),
        ).rejects.toThrow('REWIND_TARGET_NOT_LATEST');
        const surviving = await client.query(
          "SELECT id, rewind_at FROM messages WHERE session_id = 's-blocked' ORDER BY id",
        );
        expect(surviving).toEqual([
          { id: 'b1', rewind_at: null },
          { id: 'b2', rewind_at: null },
          { id: 'b3', rewind_at: null },
        ]);
      }, { useInlineWorker });
    },
  );

  it.each([false, true])(
    'rewind.commit clears the native session and stores the handoff marker when restarting (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        await seedSession(client, 's1');
        await client.exec('UPDATE sessions SET sdk_session_id = ?, list_message_count = 2 WHERE id = ?', ['sdk-old', 's1']);
        await client.exec(
          'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)',
          ['m1', 'c1', 's1', 'user', 'stopped', 100, 'm2', 'c2', 's1', 'user', 'target', 200],
        );
        const markerContent = JSON.stringify({ handoff: 'kept history', consumed: false, reason: 'message-rewind' });

        await client.tx('rewind.commit', {
          sessionId: 's1',
          targetCreatedAt: 200,
          targetMessageId: 'm2',
          targetClientId: 'c2',
          nativeContextReset: { markerId: 'mk', markerClientId: 'context-rebuild:mk', markerContent },
          now: 999,
        });

        await expect(
          client.query('SELECT id, role, content, created_at, rewind_at FROM messages ORDER BY created_at, id'),
        ).resolves.toEqual([
          { id: 'm1', role: 'user', content: 'stopped', created_at: 100, rewind_at: null },
          { id: 'm2', role: 'user', content: 'target', created_at: 200, rewind_at: 999 },
          { id: 'mk', role: 'context_rebuild', content: markerContent, created_at: 999, rewind_at: 999 },
        ]);
        await expect(
          client.queryOne('SELECT sdk_session_id, list_message_count FROM sessions WHERE id = ?', ['s1']),
        ).resolves.toEqual({ sdk_session_id: null, list_message_count: null });
      }, { useInlineWorker });
    },
  );

  it.each([false, true])(
    'rewind.commit remaps surviving native fork anchors to the replacement thread (inline=%s)',
    async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      const keptMeta = JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId: 'thread-old', id: 'turn-1' },
      });
      const foreignMeta = JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId: 'thread-other', id: 'turn-x' },
      });
      const droppedMeta = JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId: 'thread-old', id: 'turn-2' },
      });
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)',
        [
          'm1', 'c1', 's1', 'assistant', 'kept', keptMeta, 100,
          'm2', 'c2', 's1', 'assistant', 'foreign', foreignMeta, 150,
          'm3', 'c3', 's1', 'user', 'target', null, 200,
          'm4', 'c4', 's1', 'assistant', 'dropped', droppedMeta, 300,
        ],
      );

      await client.tx('rewind.commit', {
        sessionId: 's1',
        targetCreatedAt: 200,
        sdkSessionId: 'thread-new',
        nativeForkAnchorSessionMap: [['thread-old', 'thread-new']],
        now: 999,
      });

      const rows = await client.query('SELECT id, rewind_at, agent_meta FROM messages ORDER BY id') as Array<{
        id: string; rewind_at: number | null; agent_meta: string | null;
      }>;
      expect(rows.map((r) => [r.id, r.rewind_at])).toEqual([
        ['m1', null], ['m2', null], ['m3', 999], ['m4', 999],
      ]);
      expect(JSON.parse(rows[0]!.agent_meta!)).toEqual({
        turnCompleted: true,
        nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId: 'thread-new', id: 'turn-1' },
      });
      expect(rows[1]!.agent_meta).toBe(foreignMeta);
      expect(rows[3]!.agent_meta).toBe(droppedMeta);
    }, { useInlineWorker });
    },
  );

  it.each([false, true])(
    'rewind.commit refuses to mutate when the /clear generation has changed (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
        await seedSession(client, 's1');
        await client.exec(
          'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)',
          ['m1', 'c1', 's1', 'user', 'before', 100, 'm2', 'c2', 's1', 'user', 'after-clear', 400],
        );
        await client.exec('UPDATE sessions SET cleared_at = ? WHERE id = ?', [250, 's1']);

        await expect(
          client.tx('rewind.commit', {
            sessionId: 's1',
            targetCreatedAt: 100,
            expectedClearedAt: null,
            now: 999,
          }),
        ).rejects.toThrow(/CLEAR_GENERATION_CHANGED|clear-boundary changed/i);

        await expect(client.query('SELECT id, rewind_at FROM messages ORDER BY id')).resolves.toEqual([
          { id: 'm1', rewind_at: null },
          { id: 'm2', rewind_at: null },
        ]);
      }, { useInlineWorker });
    },
  );

  it('rewind.commit uses target message id to avoid same-timestamp over-delete', async () => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      await client.exec(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
        [
          'aaa-before-target',
          'c-before',
          's1',
          'user',
          'same ms but before target',
          200,
          'target',
          'target-client',
          's1',
          'user',
          'target',
          200,
          'zzz-after-target',
          'c-after',
          's1',
          'assistant',
          'after target',
          200,
        ],
      );

      const rewoundClientIds = await client.tx('rewind.commit', {
        sessionId: 's1',
        targetCreatedAt: 200,
        targetMessageId: 'target',
        targetClientId: 'target-client',
        now: 999,
      });
      expect(rewoundClientIds.sort()).toEqual(['c-after', 'target-client']);

      await expect(client.query('SELECT id, rewind_at FROM messages ORDER BY id')).resolves.toEqual(
        [
          { id: 'aaa-before-target', rewind_at: null },
          { id: 'target', rewind_at: 999 },
          { id: 'zzz-after-target', rewind_at: 999 },
        ],
      );
    });
  });

  it.each([false, true])(
    'rewind.commit hides linked and parentless Subagent tail rows across providers atomically (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await seedSession(client, 's1');
          await client.exec(
            `INSERT INTO messages
             (id, client_id, session_id, role, content, tool_use_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)`,
            [
              'before',
              'before-client',
              's1',
              'user',
              'before',
              null,
              100,
              'target',
              'target-client',
              's1',
              'tool_use',
              '{}',
              'spawn-tool',
              200,
            ],
          );
          await client.exec(
            `INSERT INTO subagent_runs
             (id, session_id, provider, parent_tool_use_id, started_at, rewind_at)
           VALUES
             (?, ?, ?, ?, ?, NULL),
             (?, ?, ?, ?, ?, NULL),
             (?, ?, ?, ?, ?, NULL),
             (?, ?, ?, ?, ?, NULL),
             (?, ?, ?, ?, ?, NULL),
             (?, ?, ?, ?, ?, NULL)`,
            [
              'linked',
              's1',
              'pi',
              'spawn-tool',
              50,
              'orphan-before',
              's1',
              'claude-code',
              null,
              100,
              'orphan-same-ms-claude',
              's1',
              'claude-code',
              null,
              200,
              'orphan-same-ms-codex',
              's1',
              'codex',
              null,
              200,
              'orphan-after-pi',
              's1',
              'pi',
              null,
              201,
              'orphan-after-codex',
              's1',
              'codex',
              null,
              202,
            ],
          );

          await client.tx('rewind.commit', {
            sessionId: 's1',
            targetCreatedAt: 200,
            targetMessageId: 'target',
            targetClientId: 'target-client',
            now: 999,
          });

          await expect(
            client.query('SELECT id, rewind_at FROM subagent_runs ORDER BY id'),
          ).resolves.toEqual([
            { id: 'linked', rewind_at: 999 },
            { id: 'orphan-after-codex', rewind_at: 999 },
            { id: 'orphan-after-pi', rewind_at: 999 },
            { id: 'orphan-before', rewind_at: null },
            { id: 'orphan-same-ms-claude', rewind_at: 999 },
            { id: 'orphan-same-ms-codex', rewind_at: 999 },
          ]);
        },
        { useInlineWorker },
      );
    },
  );

  it('session.treeRehydrate atomically replaces the visible projection and preserves old branches', async () => {
    await withClient(async (client) => {
      await seedSession(client, 's1', { contextTokens: 999, clearedAt: 50 });
      await client.exec(
        `INSERT INTO messages
          (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at, rewind_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'old-visible',
          'shared-client',
          's1',
          'assistant',
          JSON.stringify('old branch'),
          null,
          'pi',
          100,
          null,
          'old-hidden',
          'hidden-client',
          's1',
          'assistant',
          JSON.stringify('already hidden'),
          null,
          'pi',
          90,
          500,
        ],
      );

      await expect(client.tx('session.treeRehydrate', {
        sessionId: 's1',
        now: 1000,
        contextTokens: 69,
        contextWindow: 200000,
        messages: [
          {
            id: 'ignored-on-upsert',
            clientId: 'shared-client',
            role: 'assistant',
            content: JSON.stringify('active branch'),
            toolUseId: null,
            agentMeta: JSON.stringify({ uuid: 'assistant-a' }),
            agentKind: 'pi',
            createdAt: 200,
          },
          {
            id: 'new-active',
            clientId: 'new-client',
            role: 'user',
            content: JSON.stringify({ text: 'new path' }),
            toolUseId: null,
            agentMeta: JSON.stringify({ uuid: 'user-b' }),
            agentKind: 'pi',
            createdAt: 201,
          },
        ],
      })).resolves.toEqual({
        messageCount: 2,
        hiddenClientIds: ['shared-client'],
      });

      await expect(client.query(
        'SELECT id, client_id, content, created_at, rewind_at FROM messages WHERE session_id = ? ORDER BY id',
        ['s1'],
      )).resolves.toEqual([
        {
          id: 'new-active', client_id: 'new-client', content: JSON.stringify({ text: 'new path' }),
          created_at: 201, rewind_at: null,
        },
        {
          id: 'old-hidden', client_id: 'hidden-client', content: JSON.stringify('already hidden'),
          created_at: 90, rewind_at: 500,
        },
        {
          id: 'old-visible', client_id: 'shared-client', content: JSON.stringify('active branch'),
          created_at: 200, rewind_at: null,
        },
      ]);
      await expect(client.queryOne(
        'SELECT cleared_at, context_tokens, context_window, updated_at FROM sessions WHERE id = ?',
        ['s1'],
      )).resolves.toEqual({
        cleared_at: null, context_tokens: 69, context_window: 200000, updated_at: 1000,
      });
    });
  });

  it('session.treeRehydrate returns every hidden clientId so a concurrently-persisted message is broadcast for removal', async () => {
    await withClient(async (client) => {
      await seedSession(client, 's1', { contextTokens: 10 });
      await client.exec(
        `INSERT INTO messages
          (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at, rewind_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'pre-visible', 'client-pre', 's1', 'user', JSON.stringify('before navigation'),
          null, 'pi', 100, null,
          'concurrent', 'client-concurrent', 's1', 'assistant', JSON.stringify('sent mid-navigation'),
          null, 'pi', 150, null,
        ],
      );

      const result = await client.tx('session.treeRehydrate', {
        sessionId: 's1',
        now: 2000,
        contextTokens: 5,
        contextWindow: 200000,
        messages: [
          {
            id: 'active', clientId: 'client-active', role: 'assistant',
            content: JSON.stringify('new active path'), toolUseId: null,
            agentMeta: null, agentKind: 'pi', createdAt: 300,
          },
        ],
      });

      expect(result.messageCount).toBe(1);
      expect([...result.hiddenClientIds].sort()).toEqual(['client-concurrent', 'client-pre']);
      await expect(client.query(
        'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY client_id',
        ['s1'],
      )).resolves.toEqual([{ client_id: 'client-active' }]);
    });
  });

  it.each([false, true])('session.treeRehydrate preserves Cindy-managed attachments across A→B→A (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      const original = {
        text: 'Review these assets',
        images: [{ url: 'cindy-media://blobs/image-a.webp', name: 'design.webp' }],
        files: [{ path: '/repo/spec.pdf', name: 'spec.pdf' }],
      };
      const hostAgentMeta = {
        origin: { kind: 'scheduler', scheduleId: 'schedule-1', runId: 'run-1' },
        autoResume: true,
        autoResumeInfo: { reason: 'capacity', attempt: 2, maxAttempts: 5, sessionTotal: 3 },
      };
      await client.exec(
        `INSERT INTO messages
          (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at, rewind_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'original-user', 'original-client', 's1', 'user', JSON.stringify(original),
          JSON.stringify({
            uuid: 'host-message-uuid',
            piEntryId: 'pi-user-entry',
            ...hostAgentMeta,
          }), 'pi', 123, null,
        ],
      );

      await client.tx('session.treeRehydrate', {
        sessionId: 's1', now: 200, contextTokens: 1, contextWindow: 200000,
        messages: [{
          id: 'pi-reprojected-user', clientId: 'pi-tree-pi-user-entry-user', role: 'user',
          content: JSON.stringify({ text: 'Review these assets\n\n[image]' }),
          toolUseId: null, agentMeta: JSON.stringify({ uuid: 'pi-user-entry' }),
          agentKind: 'pi', createdAt: 100,
        }],
      });

      await expect(client.queryOne(
        'SELECT content, agent_meta FROM messages WHERE session_id = ? AND client_id = ?',
        ['s1', 'pi-tree-pi-user-entry-user'],
      )).resolves.toEqual({
        content: JSON.stringify({ text: 'Review these assets\n\n[image]', images: original.images, files: original.files }),
        agent_meta: JSON.stringify({ uuid: 'pi-user-entry', ...hostAgentMeta }),
      });

      await client.tx('session.treeRehydrate', {
        sessionId: 's1', now: 250, contextTokens: 1, contextWindow: 200000,
        messages: [{
          id: 'branch-b-user', clientId: 'pi-tree-branch-b-user', role: 'user',
          content: JSON.stringify({ text: 'Different branch' }),
          toolUseId: null, agentMeta: JSON.stringify({ uuid: 'branch-b' }),
          agentKind: 'pi', createdAt: 150,
        }],
      });
      await expect(client.queryOne(
        'SELECT content, agent_meta FROM messages WHERE session_id = ? AND client_id = ?',
        ['s1', 'pi-tree-branch-b-user'],
      )).resolves.toEqual({
        content: JSON.stringify({ text: 'Different branch' }),
        agent_meta: JSON.stringify({ uuid: 'branch-b' }),
      });

      await client.tx('session.treeRehydrate', {
        sessionId: 's1', now: 300, contextTokens: 1, contextWindow: 200000,
        messages: [{
          id: 'pi-reprojected-user', clientId: 'pi-tree-pi-user-entry-user', role: 'user',
          content: JSON.stringify({ text: 'Review these assets\n\n[image]' }),
          toolUseId: null, agentMeta: JSON.stringify({ uuid: 'pi-user-entry' }),
          agentKind: 'pi', createdAt: 100,
        }],
      });
      await expect(client.queryOne(
        'SELECT content, agent_meta FROM messages WHERE session_id = ? AND client_id = ?',
        ['s1', 'pi-tree-pi-user-entry-user'],
      )).resolves.toEqual({
        content: JSON.stringify({ text: 'Review these assets\n\n[image]', images: original.images, files: original.files }),
        agent_meta: JSON.stringify({ uuid: 'pi-user-entry', ...hostAgentMeta }),
      });
    }, { useInlineWorker });
  });

  it.each([false, true])('session.treeRehydrate batches multi-hundred upserts with intra-batch duplicates (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 's-tree-batch');
      const messages = Array.from({ length: 425 }, (_, i) => ({
        id: `tr-m-${i}`,
        clientId: i === 50 ? 'tr-c-5' : `tr-c-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: JSON.stringify({ text: i === 50 ? 'turn-5-intra-batch' : `turn-${i}` }),
        toolUseId: null,
        agentMeta: null,
        agentKind: 'pi',
        createdAt: 1000 + i,
      }));
      messages.push({
        id: 'tr-m-dup',
        clientId: 'tr-c-5',
        role: 'assistant',
        content: JSON.stringify({ text: 'turn-5-final' }),
        toolUseId: null,
        agentMeta: null,
        agentKind: 'pi',
        createdAt: 1005,
      });
      await expect(
        client.tx('session.treeRehydrate', {
          sessionId: 's-tree-batch',
          now: 5000,
          contextTokens: 10,
          contextWindow: 200000,
          messages,
        }),
      ).resolves.toEqual({ messageCount: 426, hiddenClientIds: [] });
      await expect(
        client.queryOne('SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND rewind_at IS NULL', ['s-tree-batch']),
      ).resolves.toEqual({ n: 424 });
      await expect(
        client.queryOne('SELECT content FROM messages WHERE session_id = ? AND client_id = ?', ['s-tree-batch', 'tr-c-5']),
      ).resolves.toEqual({ content: JSON.stringify({ text: 'turn-5-final' }) });
    }, { useInlineWorker });
  });

  it.each([false, true])(
    'recentWorkdirs.mergeWindowsIdentity folds non-ASCII Windows casing (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await client.exec('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)', [
            'D:/École/Project-A',
            3_000,
          ]);

          await client.tx('recentWorkdirs.mergeWindowsIdentity', {
            path: 'd:/école/project-a',
            lastUsedAt: 4_000,
          });

          await expect(
            client.query<{ path: string; lastUsedAt: number }>(
              'SELECT path, last_used_at AS lastUsedAt FROM recent_workdirs',
            ),
          ).resolves.toEqual([{ path: 'D:/École/Project-A', lastUsedAt: 4_000 }]);
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'recentWorkdirs.removeWindowsIdentity deletes every casing variant (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await client.exec(
            'INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?), (?, ?)',
            ['D:/École/Project-A', 3_000, 'd:/école/project-a', 4_000],
          );

          await expect(
            client.tx('recentWorkdirs.removeWindowsIdentity', {
              path: 'D:/ÉCOLE/PROJECT-A',
            }),
          ).resolves.toEqual({ changes: 2 });
          await expect(client.query('SELECT path FROM recent_workdirs')).resolves.toEqual([]);
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'projectAliases.replaceIdentity replaces and clears casing variants atomically (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await client.exec(
            'INSERT INTO project_aliases (project_key, alias, updated_at) VALUES (?, ?, ?), (?, ?, ?)',
            [
              'local:D:/École/Project-A',
              'Newest alias',
              2_000,
              'local:d:/école/project-a',
              'Older alias',
              1_000,
            ],
          );

          await expect(
            client.tx('projectAliases.replaceIdentity', {
              projectKey: 'local:D:/ÉCOLE/PROJECT-A',
              comparisonKey: 'local:d:/école/project-a',
              foldCase: true,
              alias: 'Replacement',
              updatedAt: 3_000,
            }),
          ).resolves.toEqual({
            projectKey: 'local:D:/ÉCOLE/PROJECT-A',
            alias: 'Replacement',
            updatedAt: 3_000,
          });
          await expect(
            client.query('SELECT project_key AS projectKey, alias FROM project_aliases'),
          ).resolves.toEqual([{ projectKey: 'local:D:/ÉCOLE/PROJECT-A', alias: 'Replacement' }]);

          await expect(
            client.tx('projectAliases.replaceIdentity', {
              projectKey: 'local:d:/école/project-a',
              comparisonKey: 'local:d:/école/project-a',
              foldCase: true,
              alias: null,
              updatedAt: 4_000,
            }),
          ).resolves.toBeNull();
          await expect(client.query('SELECT project_key FROM project_aliases')).resolves.toEqual(
            [],
          );
        },
        { useInlineWorker },
      );
    },
  );

  it('sessions.renameTitles applies title changes atomically with preconditions', async () => {
    await withClient(async (client) => {
      await seedSession(client, 's1', {
        title: 'Old title',
        workingDir: '/repo',
        updatedAt: Date.parse('2026-06-23T00:00:00.000Z'),
      });

      const applied = await client.tx('sessions.renameTitles', {
        changes: [
          {
            sessionId: 's1',
            title: 'New title',
            expectedCurrentTitle: 'Old title',
            expectedUpdatedAt: '2026-06-23T00:00:00.000Z',
          },
        ],
      });

      expect(applied).toEqual([
        {
          sessionId: 's1',
          currentTitle: 'Old title',
          newTitle: 'New title',
          workingDir: '/repo',
          updatedAt: expect.stringMatching(/^20\d{2}-\d{2}-\d{2}T/),
        },
      ]);
      await expect(
        client.queryOne('SELECT title FROM sessions WHERE id = ?', ['s1']),
      ).resolves.toEqual({
        title: 'New title',
      });

      await expect(
        client.tx('sessions.renameTitles', {
          changes: [
            {
              sessionId: 's1',
              title: 'Stale overwrite',
              expectedUpdatedAt: '2026-06-23T00:00:00.000Z',
            },
          ],
        }),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await expect(
        client.queryOne('SELECT title FROM sessions WHERE id = ?', ['s1']),
      ).resolves.toEqual({
        title: 'New title',
      });
    });
  });

  it.each([false, true])(
    'sessions.setStatus returns project retention identity (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await seedSession(client, 'local', { workingDir: '/local/repo' });
          await seedSession(client, 'remote', { workingDir: '/remote/repo' });
          await client.exec('UPDATE sessions SET remote_host_id = ?, source = ? WHERE id = ?', [
            'host-a',
            'plugin',
            'remote',
          ]);

          await expect(
            client.tx('sessions.setStatus', {
              sessionIds: ['local', 'remote'],
              status: 'archived',
            }),
          ).resolves.toEqual([
            expect.objectContaining({
              sessionId: 'local',
              remoteHostId: null,
              source: 'desktop',
            }),
            expect.objectContaining({
              sessionId: 'remote',
              remoteHostId: 'host-a',
              source: 'plugin',
            }),
          ]);
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'sessions.setStatus clears the persisted silent turn policy only when restoring (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await seedSession(client, 'restored');
          await seedSession(client, 'archived');
          await client.exec("UPDATE sessions SET last_turn_inbox_policy = 'silent'");
          await client.tx('sessions.setStatus', { sessionIds: ['restored', 'archived'], status: 'archived' });
          await expect(client.query('SELECT id, last_turn_inbox_policy AS policy FROM sessions ORDER BY id')).resolves.toEqual([
            { id: 'archived', policy: 'silent' },
            { id: 'restored', policy: 'silent' },
          ]);
          await client.tx('sessions.setStatus', { sessionIds: ['restored'], status: 'active' });
          await expect(client.query('SELECT id, last_turn_inbox_policy AS policy FROM sessions ORDER BY id')).resolves.toEqual([
            { id: 'archived', policy: 'silent' },
            { id: 'restored', policy: null },
          ]);
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'sessions.setStatus rejects Bot tasks atomically (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await client.exec(
            'CREATE TABLE IF NOT EXISTS bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, route_key TEXT, created_at INTEGER NOT NULL, archived_at INTEGER)',
          );
          await seedSession(client, 'regular');
          await seedSession(client, 'bot', { source: 'bot' });

          await expect(
            client.tx('sessions.setStatus', {
              sessionIds: ['regular', 'bot'],
              status: 'archived',
            }),
          ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
          await expect(
            client.query('SELECT id, status FROM sessions ORDER BY id'),
          ).resolves.toEqual([
            { id: 'bot', status: 'active' },
            { id: 'regular', status: 'active' },
          ]);
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'sessions.setStatus archives listed routine/channel lanes but rejects private Bot chats atomically (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await client.exec(
            'CREATE TABLE IF NOT EXISTS bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, route_key TEXT, created_at INTEGER NOT NULL, archived_at INTEGER)',
          );
          for (const [id, role] of [['routine-lane', 'routine'], ['channel-lane', 'channel'], ['group-lane', 'group'], ['bot-chat', 'canonical']] as const) {
            await seedSession(client, id, { source: 'bot' });
            await client.exec(
              'INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
              [`link-${id}`, 'bot-1', id, role, Date.now()],
            );
          }
          await expect(client.tx('sessions.setStatus', { sessionIds: ['routine-lane', 'channel-lane', 'group-lane'], status: 'archived' }))
            .resolves.toEqual([
              expect.objectContaining({ sessionId: 'routine-lane', source: 'bot', status: 'archived' }),
              expect.objectContaining({ sessionId: 'channel-lane', source: 'bot', status: 'archived' }),
              expect.objectContaining({ sessionId: 'group-lane', source: 'bot', status: 'archived' }),
            ]);
          await client.exec("UPDATE bot_session_links SET route_key='group:g' WHERE session_id='group-lane'");
          await seedSession(client, 'group-successor', { source: 'bot' });
          await client.exec("INSERT INTO bot_session_links (id,bot_id,session_id,role,route_key,created_at) VALUES ('successor','bot-1','group-successor','group','group:g',2)");
          await client.tx('sessions.setStatus', { sessionIds: ['group-lane'], status: 'active' });
          await expect(client.query("SELECT s.id FROM sessions s JOIN bot_session_links l ON l.session_id=s.id WHERE l.role='group' AND l.route_key='group:g' AND l.archived_at IS NULL AND s.status='active'"))
            .resolves.toEqual([{ id: 'group-successor' }]);
          await client.tx('sessions.setStatus', { sessionIds: ['group-lane'], status: 'archived' });
          await client.tx('sessions.setTerminalStatus', { sessionId: 'group-successor', status: 'deleted' });
          await client.exec("DELETE FROM bot_session_links WHERE session_id='group-successor'");
          await client.exec("DELETE FROM sessions WHERE id='group-successor'");
          await client.exec("UPDATE sessions SET status = 'active' WHERE id IN ('routine-lane', 'channel-lane')");
          await expect(client.tx('sessions.setStatus', { sessionIds: ['routine-lane', 'bot-chat'], status: 'archived' }))
            .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
          await expect(client.query('SELECT id, status FROM sessions ORDER BY id')).resolves.toEqual([
            { id: 'bot-chat', status: 'active' },
            { id: 'channel-lane', status: 'active' },
            { id: 'group-lane', status: 'archived' },
            { id: 'routine-lane', status: 'active' },
          ]);
          await client.tx('sessions.setStatus', { sessionIds: ['group-lane'], status: 'active' });
          await client.tx('sessions.setTerminalStatus', { sessionId: 'group-lane', status: 'deleted' });
          await expect(client.query("SELECT status FROM sessions WHERE id='group-lane'"))
            .resolves.toEqual([{ status: 'deleted' }]);
          await seedSession(client, 'digest', { source: 'bot' });
          await client.exec("INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at) VALUES ('digest', 'bot-1', 'digest', 'group', 'group:g:personal-digest', 1)");
          await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'digest', status: 'deleted' }))
            .resolves.toBeDefined();
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'generic archive keeps an active cross-computer Worker proxy for archive_worker (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          for (const id of ['lead', 'ordinary']) await seedSession(client, id);
          for (const id of ['remote-proxy', 'local-worker']) await seedSession(client, id, { orcaRole: 'worker' });
          await client.exec("INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES ('team', 'lead', 'active', 1, 1)");
          await client.exec(`INSERT INTO orca_workers (id, team_id, session_id, label, execution_device_id, remote_session_id, created_at, updated_at)
            VALUES ('remote', 'team', 'remote-proxy', 'remote', 'device-b', 'remote-task', 1, 1),
                   ('local', 'team', 'local-worker', 'local', NULL, NULL, 1, 1)`);

          await expect(client.tx('sessions.setStatus', { sessionIds: ['ordinary', 'remote-proxy'], status: 'archived' }))
            .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringContaining('archive_worker') });
          await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'remote-proxy', status: 'archived' }))
            .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringContaining('archive_worker') });
          await expect(client.query("SELECT id, status FROM sessions WHERE id IN ('ordinary', 'remote-proxy') ORDER BY id"))
            .resolves.toEqual([{ id: 'ordinary', status: 'active' }, { id: 'remote-proxy', status: 'active' }]);

          await expect(client.tx('sessions.setStatus', { sessionIds: ['ordinary', 'local-worker'], status: 'archived' }))
            .resolves.toHaveLength(2);
          await client.exec("UPDATE orca_workers SET remote_stop_confirmed_at = 5 WHERE id = 'remote'");
          await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'remote-proxy', status: 'archived' }))
            .resolves.toEqual(expect.objectContaining({ status: 'archived' }));
          await client.exec("UPDATE sessions SET status = 'active' WHERE id = 'remote-proxy'");
          await client.exec("UPDATE orca_workers SET remote_stop_confirmed_at = NULL WHERE id = 'remote'");
          await client.exec("UPDATE orca_teams SET status = 'completed' WHERE id = 'team'");
          await expect(client.tx('sessions.setStatus', { sessionIds: ['remote-proxy'], status: 'archived' }))
            .resolves.toEqual([expect.objectContaining({ sessionId: 'remote-proxy', status: 'archived' })]);
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'keeps a Worker worktree attached until the remote archive detaches its task (inline=%s)',
    async useInlineWorker => {
      await withClient(async client => {
        await seedSession(client, 'worker', { orcaRole: 'worker' });
        const remoteLead = { leadDeviceId: 'device-a', leadSessionId: 'lead', teamId: 'team', workerId: 'worker', ownedWorktree: 1 };
        await client.exec("UPDATE sessions SET orca_remote_lead = ? WHERE id = 'worker'", [JSON.stringify(remoteLead)]);

        await expect(client.tx('sessions.setStatus', { sessionIds: ['worker'], status: 'archived' }))
          .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringContaining('archive_worker') });
        await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'worker', status: 'deleted' }))
          .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringContaining('archive_worker') });
        expect(await client.queryOne("SELECT status FROM sessions WHERE id = 'worker'")).toEqual({ status: 'active' });

        await client.exec("UPDATE sessions SET orca_remote_lead = NULL, orca_role = NULL WHERE id = 'worker'");
        await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'worker', status: 'archived' }))
          .resolves.toMatchObject({ status: 'archived' });
      }, { useInlineWorker });
    },
  );

  it.each([false, true])(
    'sessions.setTerminalStatus commits the local-close fence atomically (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await seedSession(client, 'terminal');
          await client.exec(
            `INSERT INTO shared_task_events (shared_task_id, session_id, revision, kind, terminal, snapshot, recorded_at)
             VALUES (?, ?, 1, 'authority', 0, ?, ?)`,
            ['share-terminal', 'terminal', JSON.stringify({ sharedTaskId: 'share-terminal' }), Date.now()],
          );
          await expect(client.tx('sessions.setTerminalStatus', {
            sessionId: 'terminal',
            status: 'archived',
          })).resolves.toEqual(expect.objectContaining({ sessionId: 'terminal', status: 'archived' }));
          await expect(client.query('SELECT status FROM sessions WHERE id = ?', ['terminal']))
            .resolves.toEqual([{ status: 'archived' }]);
          await expect(client.query(
            `SELECT terminal FROM shared_task_events
             WHERE shared_task_id = ? AND kind = 'local-close' AND revision = 0`,
            ['share-terminal'],
          )).resolves.toEqual([{ terminal: 1 }]);
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])(
    'sessions.setTerminalStatus archives listed teammate lanes but not private Bot chats (inline=%s)',
    async (useInlineWorker) => {
      await withClient(
        async (client) => {
          await client.exec(
            'CREATE TABLE IF NOT EXISTS bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, route_key TEXT, created_at INTEGER NOT NULL, archived_at INTEGER)',
          );
          for (const [id, role] of [['routine-lane', 'routine'], ['bot-chat', 'canonical']] as const) {
            await seedSession(client, id, { source: 'bot' });
            await client.exec(
              'INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
              [`link-${id}`, 'bot-1', id, role, Date.now()],
            );
          }
          await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'routine-lane', status: 'archived' }))
            .resolves.toEqual(expect.objectContaining({ sessionId: 'routine-lane', status: 'archived' }));
          await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'bot-chat', status: 'archived' }))
            .rejects.toThrow('Bot sessions must use Bot lifecycle');
          await expect(client.query('SELECT id, status FROM sessions ORDER BY id')).resolves.toEqual([
            { id: 'bot-chat', status: 'active' }, { id: 'routine-lane', status: 'archived' },
          ]);
        },
        { useInlineWorker },
      );
    },
  );

  it.each([false, true])('clears plugin page display metadata only on task deletion (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'page', { source: 'plugin-page' });
      await client.exec('CREATE TABLE plugin_task_requests (id TEXT PRIMARY KEY, operation TEXT, payload TEXT)');
      const binding = { viewId: 'editor', sourceKey: 'local', name: 'Fixture' };
      const presentation = { ...binding, phase: 'completed', hoverText: 'Private task text' };
      await client.exec("INSERT INTO plugin_task_requests VALUES ('page', 'createPage', ?)", [JSON.stringify(presentation)]);
      const read = async () => JSON.parse((await client.queryOne<{ payload: string }>("SELECT payload FROM plugin_task_requests WHERE id = 'page'"))!.payload);
      await client.tx('sessions.setTerminalStatus', { sessionId: 'page', status: 'archived' });
      expect(await read()).toEqual(presentation);
      await client.tx('sessions.setTerminalStatus', { sessionId: 'page', status: 'deleted' });
      expect(await read()).toEqual(binding);
    }, { useInlineWorker });
  });
  it.each([false, true])('deletes side chats atomically with their parent (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'parent');
      await seedSession(client, 'active-child', { source: 'side-chat', parentSessionId: 'parent' });
      await seedSession(client, 'archived-child', { source: 'side-chat', parentSessionId: 'parent', status: 'archived' });
      await seedSession(client, 'ordinary-fork', { parentSessionId: 'parent' });
      await seedSession(client, 'promoted', { source: 'side-chat', parentSessionId: 'parent' });
      await client.exec("UPDATE sessions SET side_chat_promoted = 1 WHERE id = 'promoted'");
      for (const deleteTarget of [undefined, 'side-chat'] as const) {
        await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'promoted', status: 'deleted', deleteTarget }))
          .rejects.toThrow('now an independent task');
      }
      for (const session of ['parent', 'active-child', 'archived-child', 'ordinary-fork']) {
        await client.exec("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'assistant', '{}', 1)", [session, session, session]);
        await client.exec("INSERT INTO mcp_app_view_states VALUES (?, ?, 'fixture', 'revision', NULL, '{}', 2)", [session, session]);
      }
      await client.exec(`INSERT INTO shared_task_events (shared_task_id, session_id, revision, kind, terminal, recorded_at)
        VALUES ('parent-share', 'parent', 1, 'authority', 0, 1), ('child-share', 'active-child', 1, 'authority', 0, 1)`);
      await client.exec(`CREATE TRIGGER fail_child_delete BEFORE UPDATE OF status ON sessions
        WHEN OLD.id = 'archived-child' AND NEW.status = 'deleted'
        BEGIN SELECT RAISE(ABORT, 'child write failed'); END`);
      await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'parent', status: 'deleted' })).rejects.toThrow('child write failed');
      await expect(client.query('SELECT id, status FROM sessions ORDER BY id')).resolves.toEqual([
        { id: 'active-child', status: 'active' }, { id: 'archived-child', status: 'archived' },
        { id: 'ordinary-fork', status: 'active' }, { id: 'parent', status: 'active' },
        { id: 'promoted', status: 'active' },
      ]);
      await expect(client.query("SELECT session_id FROM shared_task_events WHERE kind = 'local-close'")).resolves.toEqual([]);
      expect((await client.query('SELECT message_id FROM mcp_app_view_states')).length).toBe(4);
      await client.exec('DROP TRIGGER fail_child_delete');
      await client.exec("CREATE TRIGGER fail_view_state_delete BEFORE DELETE ON mcp_app_view_states BEGIN SELECT RAISE(ABORT, 'state cleanup failed'); END");
      await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'parent', status: 'deleted' })).rejects.toThrow('state cleanup failed');
      expect(await client.query("SELECT status FROM sessions WHERE id = 'parent'")).toEqual([{ status: 'active' }]);
      expect((await client.query('SELECT message_id FROM mcp_app_view_states')).length).toBe(4);
      await client.exec('DROP TRIGGER fail_view_state_delete');
      await client.tx('sessions.setTerminalStatus', { sessionId: 'parent', status: 'archived' });
      await expect(client.query('SELECT status FROM sessions WHERE id = ?', ['active-child'])).resolves.toEqual([{ status: 'active' }]);
      expect((await client.query('SELECT message_id FROM mcp_app_view_states')).length).toBe(4);
      const result = await client.tx('sessions.setTerminalStatus', { sessionId: 'parent', status: 'deleted' });
      expect(await client.query('SELECT message_id FROM mcp_app_view_states')).toEqual([{ message_id: 'ordinary-fork' }]);
      expect(result).toMatchObject({ deletedSideChats: expect.arrayContaining([
        expect.objectContaining({ sessionId: 'active-child' }), expect.objectContaining({ sessionId: 'archived-child' }),
      ]) });
      await expect(client.query('SELECT id, status FROM sessions ORDER BY id')).resolves.toEqual([
        { id: 'active-child', status: 'deleted' }, { id: 'archived-child', status: 'deleted' },
        { id: 'ordinary-fork', status: 'active' }, { id: 'parent', status: 'deleted' },
        { id: 'promoted', status: 'active' },
      ]);
      await expect(client.tx('sessions.setTerminalStatus', { sessionId: 'promoted', status: 'deleted', deleteTarget: 'task' }))
        .resolves.toMatchObject({ sessionId: 'promoted', status: 'deleted' });
      await expect(client.query("SELECT session_id FROM shared_task_events WHERE kind = 'local-close' ORDER BY session_id"))
        .resolves.toEqual([{ session_id: 'active-child' }, { session_id: 'parent' }]);
    }, { useInlineWorker });
  });

  it.each([false, true])('guards follow-up deletion against a Worker commit (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'parent');
      for (const id of ['worker-wins', 'delete-wins']) {
        await seedSession(client, id, { source: 'side-chat', parentSessionId: 'parent' });
        await seedSession(client, id + '-worker');
        await client.exec("INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, 'active', 1, 1)", [id, id]);
      }
      const createWorker = (id: string) => client.tx('orca.upsertWorker', {
        id: id + '-worker', teamId: id, sessionId: id + '-worker', label: 'review', now: 2,
      });
      const closeSideChat = (sessionId: string) => client.tx('sessions.setTerminalStatus', {
        sessionId, status: 'deleted', deleteTarget: 'side-chat',
      });
      await createWorker('worker-wins');
      await expect(closeSideChat('worker-wins')).rejects.toThrow('collaboration is being linked');
      await client.exec("UPDATE sessions SET side_chat_promoted = 1, orca_role = 'lead' WHERE id = 'worker-wins'");
      await client.tx('sessions.setTerminalStatus', { sessionId: 'worker-wins', status: 'archived' });
      await client.tx('sessions.setStatus', { sessionIds: ['worker-wins'], status: 'active' });
      await client.tx('sessions.setTerminalStatus', { sessionId: 'worker-wins', status: 'archived' });
      await client.tx('sessions.setTerminalStatus', {
        sessionId: 'worker-wins', status: 'archived', sideChatCloseParentId: 'parent',
      });
      await expect(client.tx('sessions.setStatus', { sessionIds: ['worker-wins'], status: 'active' }))
        .rejects.toThrow('Finish closing the follow-up');
      await client.exec("UPDATE sessions SET orca_role = NULL WHERE id = 'worker-wins'");
      await expect(client.tx('sessions.setStatus', { sessionIds: ['worker-wins'], status: 'active' }))
        .rejects.toThrow('Finish closing the follow-up');
      await client.exec("UPDATE sessions SET side_chat_close_pending = 0 WHERE id = 'worker-wins'");
      await client.tx('sessions.setStatus', { sessionIds: ['worker-wins'], status: 'active' });
      await client.exec("UPDATE sessions SET side_chat_promoted = 0 WHERE id = 'worker-wins'");
      await closeSideChat('delete-wins');
      await expect(createWorker('delete-wins')).rejects.toThrow('no longer active');
      await client.tx('sessions.setTerminalStatus', { sessionId: 'parent', status: 'deleted' });
      expect(await client.queryOne("SELECT status, side_chat_promoted FROM sessions WHERE id = 'worker-wins'"))
        .toEqual({ status: 'active', side_chat_promoted: 0 });
      expect(await client.query("SELECT session_id FROM orca_workers")).toEqual([{ session_id: 'worker-wins-worker' }]);
    }, { useInlineWorker });
  });

  it.each([false, true])('admits Workers only to the established team of a normally archived follow-up (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'parent');
      await seedSession(client, 'lead', { source: 'side-chat', parentSessionId: 'parent', orcaRole: 'lead' });
      const startTeam = (teamId: string) => client.exec(
        "INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, 'lead', 'active', 1, 1)",
        [teamId],
      );
      const archive = () => client.tx('sessions.setTerminalStatus', { sessionId: 'lead', status: 'archived' });
      const addRemote = (id: string, teamId = 'original') => client.tx('orca.upsertWorker', {
        id, teamId, sessionId: id, label: id, now: 2,
        remoteExecution: {
          deviceId: 'device', remoteSessionId: id,
          proxySession: { title: 'Worker', model: 'model', agentKind: 'codex', effort: null, permissionMode: 'auto', fastMode: false },
        },
      });
      await startTeam('original');
      await addRemote('first');
      await client.exec("UPDATE sessions SET side_chat_promoted = 1 WHERE id = 'lead'");
      await archive();
      await addRemote('added');

      await client.tx('sessions.setTerminalStatus', {
        sessionId: 'lead', status: 'archived', sideChatCloseParentId: 'parent',
      });
      await expect(addRemote('pending')).rejects.toThrow('no longer active');
      await client.exec("UPDATE orca_teams SET status = 'completed' WHERE id = 'original'");
      await client.exec("UPDATE sessions SET side_chat_close_pending = 0 WHERE id = 'lead'");
      await client.tx('sessions.setStatus', { sessionIds: ['lead'], status: 'active' });
      await startTeam('next');
      await expect(addRemote('stale')).rejects.toThrow('no longer active');
      await archive();
      await expect(addRemote('first-in-next', 'next')).rejects.toThrow('no longer active');
      await client.tx('sessions.setStatus', { sessionIds: ['lead'], status: 'active' });
      await addRemote('current', 'next');
      await client.tx('sessions.setTerminalStatus', { sessionId: 'lead', status: 'deleted', deleteTarget: 'task' });
      await expect(addRemote('deleted', 'next')).rejects.toThrow('no longer active');
      await expect(client.query('SELECT id, team_id FROM orca_workers ORDER BY id'))
        .resolves.toEqual([
          { id: 'added', team_id: 'original' }, { id: 'current', team_id: 'next' }, { id: 'first', team_id: 'original' },
        ]);
      await expect(client.query('SELECT id FROM sessions ORDER BY id'))
        .resolves.toEqual([{ id: 'added' }, { id: 'current' }, { id: 'first' }, { id: 'lead' }, { id: 'parent' }]);
    }, { useInlineWorker });
  });

  it('rewind.commit follows transcript parent links and preserves the prior assistant when timestamps are inverted', async () => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      await client.exec(
        `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)`,
        [
          'prior',
          'prior-client',
          's1',
          'assistant',
          'prior conclusion',
          JSON.stringify({ uuid: 'prior-asst' }),
          201,
          'target',
          'target-client',
          's1',
          'user',
          'target question',
          JSON.stringify({ uuid: 'target-user', transcriptParentUuid: 'prior-asst' }),
          200,
          'child',
          'child-client',
          's1',
          'assistant',
          'target answer',
          JSON.stringify({ uuid: 'child-asst', transcriptParentUuid: 'target-user' }),
          202,
          'unrelated',
          'unrelated-client',
          's1',
          'assistant',
          'not in branch',
          JSON.stringify({ uuid: 'other-asst', transcriptParentUuid: 'outside' }),
          203,
        ],
      );

      await client.tx('rewind.commit', {
        sessionId: 's1',
        targetCreatedAt: 200,
        targetClientId: 'target-client',
        targetMessageUuid: 'target-user',
        preserveMessageUuid: 'prior-asst',
        now: 999,
      });

      await expect(client.query('SELECT id, rewind_at FROM messages ORDER BY id')).resolves.toEqual(
        [
          { id: 'child', rewind_at: 999 },
          { id: 'prior', rewind_at: null },
          { id: 'target', rewind_at: 999 },
          { id: 'unrelated', rewind_at: null },
        ],
      );
    });
  });

  it('rewind.commit falls back to time tail when the target user has no SDK uuid', async () => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      await client.exec(
        `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)`,
        [
          'prior',
          'prior-client',
          's1',
          'assistant',
          'prior conclusion',
          JSON.stringify({ uuid: 'prior-asst' }),
          100,
          'target',
          'target-client',
          's1',
          'user',
          'legacy target',
          null,
          200,
          'child',
          'child-client',
          's1',
          'assistant',
          'target answer',
          JSON.stringify({ uuid: 'child-asst', transcriptParentUuid: 'unknown-target-user' }),
          201,
        ],
      );

      await client.tx('rewind.commit', {
        sessionId: 's1',
        targetCreatedAt: 200,
        targetClientId: 'target-client',
        preserveMessageUuid: 'prior-asst',
        now: 999,
      });

      await expect(client.query('SELECT id, rewind_at FROM messages ORDER BY id')).resolves.toEqual(
        [
          { id: 'child', rewind_at: 999 },
          { id: 'prior', rewind_at: null },
          { id: 'target', rewind_at: 999 },
        ],
      );
    });
  });

  it.each([false, true])('fork.session persists runtime provenance and remaps messages (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      await client.exec('UPDATE sessions SET project_dir = ? WHERE id = ?', ['/selected-project', 'src']);
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          'm1',
          'c1',
          'src',
          'assistant',
          'copy',
          JSON.stringify({
            uuid: 'old',
            parentUuid: 'parent',
            transcriptParentUuid: 'old-parent',
          }),
          'cc',
          100,
          'm2',
          'c2',
          'src',
          'user',
          'skip',
          null,
          'codex',
          300,
        ],
      );

      const result = await client.tx('fork.session', {
        sourceSessionId: 'src',
        targetCreatedAt: 200,
        newSession: sessionRow('forked', {
          workingDir: 'D:\\repo\\project',
          parentSessionId: 'src',
          forkedAtMessageId: 'c2',
          providerId: 'xd',
          agentDeviceId: 'provider-computer',
          contextWindow: 100000,
          contextWindowRuntime: 100000,
        }),
        uuidMap: [
          ['old', 'new'],
          ['parent', 'new-parent-tool'],
          ['old-parent', 'new-parent'],
        ],
        newMessageIds: [{ id: 'copy-id-1', clientId: 'copy-client-1' }],
      });

      expect(result).toEqual({ messageCount: 1 });
      await expect(
        client.queryOne(
          'SELECT project_dir, working_dir, parent_session_id, forked_at_message_id, provider_id, agent_device_id, context_window, context_window_runtime FROM sessions WHERE id = ?',
          ['forked'],
        ),
      ).resolves.toEqual({
        working_dir: 'D:/repo/project',
        project_dir: '/selected-project',
        parent_session_id: 'src',
        forked_at_message_id: 'c2',
        provider_id: 'xd',
        agent_device_id: 'provider-computer',
        context_window: 100000,
        context_window_runtime: 100000,
      });
      const copied = await client.queryOne<{
        id: string;
        client_id: string;
        agent_meta: string;
        agent_kind: string;
      }>('SELECT id, client_id, agent_meta, agent_kind FROM messages WHERE session_id = ?', [
        'forked',
      ]);
      expect(copied?.id).toBe('copy-id-1');
      expect(copied?.client_id).toBe('copy-client-1');
      expect(copied?.agent_kind).toBe('cc');
      expect(JSON.parse(copied?.agent_meta ?? '{}')).toEqual({
        uuid: 'new',
        parentUuid: 'new-parent-tool',
        transcriptParentUuid: 'new-parent',
      });
    }, { useInlineWorker });
  });

  it.each([false, true])('fork.session preserves fork-local orcaReportId across fork and fork-of-fork (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 'lead-1');
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          'm-rep-1',
          'report-orig-1',
          'lead-1',
          'user',
          JSON.stringify({ orcaSource: 'worker', content: 'Worker report 1' }),
          JSON.stringify({ origin: { kind: 'orca', senderLabel: 'Backend', displayText: 'Worker report 1' } }),
          'cc',
          100,
          'm-rep-legacy',
          'report-legacy-1',
          'lead-1',
          'user',
          JSON.stringify({ orcaSource: 'worker', content: 'Legacy report' }),
          null,
          'cc',
          110,
          'm-lead-msg',
          'lead-assign-1',
          'lead-1',
          'user',
          JSON.stringify({ orcaSource: 'lead', content: 'Do work' }),
          JSON.stringify({ origin: { kind: 'orca', senderLabel: 'Lead', displayText: 'Do work' } }),
          'cc',
          120,
          'm-plain',
          'plain-user-1',
          'lead-1',
          'user',
          JSON.stringify({ text: 'Hello' }),
          null,
          'cc',
          130,
        ],
      );

      await client.tx('fork.session', {
        sourceSessionId: 'lead-1',
        targetCreatedAt: 200,
        newSession: sessionRow('lead-fork-1', { parentSessionId: 'lead-1', forkedAtMessageId: 'plain-user-1' }),
        uuidMap: [],
        newMessageIds: [
          { id: 'f1-1', clientId: 'f1-c1' },
          { id: 'f1-2', clientId: 'f1-c2' },
          { id: 'f1-3', clientId: 'f1-c3' },
          { id: 'f1-4', clientId: 'f1-c4' },
        ],
      });

      const firstForkRows = await client.query<{ client_id: string; agent_meta: string | null }>(
        'SELECT client_id, agent_meta FROM messages WHERE session_id = ? ORDER BY created_at ASC',
        ['lead-fork-1'],
      );
      expect(JSON.parse(firstForkRows[0]!.agent_meta!)).toMatchObject({ orcaReportId: 'report-orig-1' });
      expect(JSON.parse(firstForkRows[1]!.agent_meta!)).toEqual({ orcaReportId: 'report-legacy-1' });
      expect(JSON.parse(firstForkRows[2]!.agent_meta!).orcaReportId).toBeUndefined();
      expect(firstForkRows[3]!.agent_meta).toBeNull();

      await client.tx('fork.session', {
        sourceSessionId: 'lead-fork-1',
        targetCreatedAt: 200,
        newSession: sessionRow('lead-fork-2', { parentSessionId: 'lead-fork-1', forkedAtMessageId: 'f1-c4' }),
        uuidMap: [],
        newMessageIds: [
          { id: 'f2-1', clientId: 'f2-c1' },
          { id: 'f2-2', clientId: 'f2-c2' },
          { id: 'f2-3', clientId: 'f2-c3' },
          { id: 'f2-4', clientId: 'f2-c4' },
        ],
      });

      const secondForkRows = await client.query<{ client_id: string; agent_meta: string | null }>(
        'SELECT client_id, agent_meta FROM messages WHERE session_id = ? ORDER BY created_at ASC',
        ['lead-fork-2'],
      );
      expect(JSON.parse(secondForkRows[0]!.agent_meta!)).toMatchObject({ orcaReportId: 'report-orig-1' });
      expect(JSON.parse(secondForkRows[1]!.agent_meta!)).toEqual({ orcaReportId: 'report-legacy-1' });
      expect(JSON.parse(secondForkRows[2]!.agent_meta!).orcaReportId).toBeUndefined();
      expect(secondForkRows[3]!.agent_meta).toBeNull();
    }, { useInlineWorker });
  });

  it.each([false, true])('persists side-chat identity and directory grants atomically (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'src');
      await client.exec('UPDATE sessions SET extra_dirs = ?, writable_dirs = ? WHERE id = ?', ['["/reference"]', '["/output"]', 'src']);
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at)
        VALUES ('old-user', 'old-user', 'src', 'user', 'question', 1000),
          ('old-reply', 'old-reply', 'src', 'assistant', 'answer', 1100)`);
      const args = { sourceSessionId: 'src', sourceClearedAt: null, targetCreatedAt: 1200,
        newSession: sessionRow('side', { source: 'side-chat', parentSessionId: 'src', createdAt: 200 }),
        uuidMap: [], newMessageIds: [{ id: 'copied-user', clientId: 'copied-user' }, { id: 'copied-reply', clientId: 'copied-reply' }] };
      await client.tx('fork.session', args);
      expect(await client.queryOne('SELECT source, parent_session_id, extra_dirs, writable_dirs FROM sessions WHERE id = ?', ['side']))
        .toEqual({ source: 'side-chat', parent_session_id: 'src', extra_dirs: '["/reference"]', writable_dirs: '["/output"]' });
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at)
        VALUES ('live-user', 'live-user', 'side', 'user', 'follow up', 200)`);
      expect(await client.query('SELECT id FROM messages WHERE session_id = ? AND created_at >= ? ORDER BY created_at', ['side', 200]))
        .toEqual([{ id: 'live-user' }]);
      expect(await client.query('SELECT created_at FROM messages WHERE session_id = ? ORDER BY created_at', ['side']))
        .toEqual([{ created_at: 99 }, { created_at: 199 }, { created_at: 200 }]);
      expect(await client.query('SELECT created_at FROM messages WHERE session_id = ? ORDER BY created_at', ['src']))
        .toEqual([{ created_at: 1000 }, { created_at: 1100 }]);
      for (const status of ['archived', 'deleted']) {
        await client.exec('UPDATE sessions SET status = ? WHERE id = ?', [status, 'src']);
        await expect(client.tx('fork.session', { ...args, newSession: { ...args.newSession, id: 'orphan' } }))
          .rejects.toThrow('Source task changed');
        expect(await client.queryOne('SELECT id FROM sessions WHERE id = ?', ['orphan'])).toBeUndefined();
      }
    }, { useInlineWorker });
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])(
    'fork.session recovery marker is atomic with the child (inline=%s, sideChat=%s)', async (useInlineWorker, sideChat) => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      await client.exec('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)', ['m1', 'c1', 'src', 'user', 'keep my history', 100]);
      const args = {
        sourceSessionId: 'src', targetCreatedAt: 200,
        newSession: sessionRow('forked', { sdkSessionId: null, parentSessionId: 'src', createdAt: 50,
          ...(sideChat ? { source: 'side-chat' } : {}) }),
        uuidMap: [], newMessageIds: [{ id: 'copy1', clientId: 'copy-client1' }],
        recoveryMarker: { id: 'm1', clientId: 'handoff', createdAt: 50,
          sourceMessagesDigest: computeForkSourceMessagesDigest([{ client_id: 'c1', role: 'user', content: 'keep my history', tool_use_id: null, agent_meta: null, agent_kind: null, created_at: 100 }]),
          content: JSON.stringify({ reason: 'native-session-recovery', consumed: false, handoff: 'keep my history' }) },
      };
      await expect(client.tx('fork.session', args)).rejects.toThrow();
      expect(await client.queryOne('SELECT id FROM sessions WHERE id = ?', ['forked'])).toBeUndefined();
      expect(await client.queryOne('SELECT id FROM messages WHERE id = ?', ['copy1'])).toBeUndefined();
      args.recoveryMarker.id = 'recovery';
      await client.tx('fork.session', args);
      expect(await client.queryOne('SELECT sdk_session_id FROM sessions WHERE id = ?', ['forked'])).toEqual({ sdk_session_id: null });
      expect(await client.queryOne('SELECT role, created_at, rewind_at FROM messages WHERE id = ?', ['recovery']))
        .toEqual({ role: 'context_rebuild', created_at: 50, rewind_at: 50 });
      expect(await client.queryOne('SELECT content, created_at FROM messages WHERE id = ?', ['copy1']))
        .toEqual({ content: 'keep my history', created_at: 49 });
      const card = await client.queryOne<{ agent_meta: string }>('SELECT agent_meta FROM messages WHERE id = ?', ['recovery:card']);
      expect(JSON.parse(card!.agent_meta)).toEqual({ contextRebuild: { reason: 'native-session-recovery', handoff: 'keep my history' } });
      expect(await client.queryOne('SELECT created_at FROM messages WHERE id = ?', ['recovery:card']))
        .toEqual({ created_at: 50 });
      expect(await client.queryOne('SELECT content, created_at FROM messages WHERE id = ?', ['m1']))
        .toEqual({ content: 'keep my history', created_at: 100 });
      await client.exec('UPDATE sessions SET cleared_at = ? WHERE id = ?', [50, 'forked']);
      expect(await client.query('SELECT id FROM messages WHERE session_id = ? AND created_at > ?', ['forked', 50]))
        .toEqual([]);
    }, { useInlineWorker });
  });

  it.each([false, true])('fork preserves hidden turn boundaries in snapshot order (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'src');
      const agentMeta = JSON.stringify({
        deleteEvidence: 1, messageId: 'deleted', head: true, round: 'deleted', tool: null, extra: 'discard',
      });
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at, agent_meta)
        VALUES ('first', 'first', 'src', 'assistant', 'first answer', 100, NULL, NULL),
          ('deleted', 'deleted', 'src', 'message_tombstone', 'null', 100, 200, ?),
          ('second', 'second', 'src', 'assistant', 'second answer', 100, NULL, NULL)`, [agentMeta]);
      const source = await client.query<ForkSourceMessage>(
        'SELECT client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at FROM messages WHERE session_id = ? ORDER BY created_at, rowid',
        ['src'],
      );
      const args = {
        sourceSessionId: 'src', targetCreatedAt: 200, copyDeletedUserHeads: true,
        sourceMessagesDigest: computeForkSourceMessagesDigest(source),
        newSession: sessionRow('forked', { parentSessionId: 'src', createdAt: 300 }),
        uuidMap: [],
        newMessageIds: ['first', 'deleted', 'second'].map(id => ({ id: `copy-${id}`, clientId: `copy-${id}` })),
      };
      await client.exec("UPDATE messages SET rewind_at = 210 WHERE id = 'deleted'");
      await expect(client.tx('fork.session', args)).rejects.toThrow('Source history changed');
      expect(await client.queryOne('SELECT id FROM sessions WHERE id = ?', ['forked'])).toBeUndefined();
      await client.exec("UPDATE messages SET rewind_at = 200 WHERE id = 'deleted'");
      await expect(client.tx('fork.session', args)).resolves.toEqual({ messageCount: 2 });
      expect(await client.query('SELECT id, role, content, rewind_at, agent_meta FROM messages WHERE session_id = ? ORDER BY created_at, rowid', ['forked']))
        .toEqual([
          { id: 'copy-first', role: 'assistant', content: 'first answer', rewind_at: null, agent_meta: null },
          { id: 'copy-deleted', role: 'message_tombstone', content: 'null', rewind_at: 300, agent_meta: JSON.stringify({
            deleteEvidence: 1, messageId: 'copy-deleted', head: true, round: 'copy-deleted', tool: null,
          }) },
          { id: 'copy-second', role: 'assistant', content: 'second answer', rewind_at: null, agent_meta: null },
        ]);
    }, { useInlineWorker });
  });

  it.each([false, true])('fork rechecks its selected anchor atomically (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'src');
      await client.exec('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)',
        ['prefix', 'prefix', 'src', 'assistant', 'keep', 100, 'anchor', 'anchor', 'src', 'user', 'draft', 200]);
      const args = { sourceSessionId: 'src', sourceAnchorClientId: 'anchor', targetCreatedAt: 200,
        newSession: sessionRow('forked', { parentSessionId: 'src', forkedAtMessageId: 'anchor' }),
        uuidMap: [], newMessageIds: [{ id: 'copy', clientId: 'copy' }] };
      for (const change of ["UPDATE messages SET rewind_at = 500 WHERE id = 'anchor'",
        "UPDATE sessions SET status = 'deleted' WHERE id = 'src'",
        "UPDATE sessions SET cleared_at = 150 WHERE id = 'src'"]) {
        await client.exec(change);
        await expect(client.tx('fork.session', args)).rejects.toThrow('Source fork point changed');
        expect(await client.queryOne('SELECT id FROM sessions WHERE id = ?', ['forked'])).toBeUndefined();
        expect(await client.query('SELECT id FROM messages WHERE session_id = ?', ['forked'])).toEqual([]);
        await client.exec("UPDATE messages SET rewind_at = NULL WHERE id = 'anchor'");
        await client.exec("UPDATE sessions SET status = 'active', cleared_at = NULL WHERE id = 'src'");
      }
      await expect(client.tx('fork.session', args)).resolves.toEqual({ messageCount: 1 });
      expect(await client.query('SELECT content FROM messages WHERE session_id = ?', ['forked'])).toEqual([{ content: 'keep' }]);
    }, { useInlineWorker });
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])('fork validates the full ordered prefix despite unchanged count (inline=%s, recovery=%s)', async (useInlineWorker, recovery) => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      const originalContent = 'prefix\n'.repeat(5_000);
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)',
        ['m1', 'c1', 'src', 'user', originalContent, 100, 'm2', 'c2', 'src', 'assistant', 'answer', 100],
      );
      const readPrefix = () => client.query<ForkSourceMessage>(
        'SELECT client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at FROM messages WHERE session_id = ? AND created_at < 200 ORDER BY created_at, rowid', ['src'],
      );
      const originalRows = await readPrefix();
      const args = {
        sourceSessionId: 'src', targetCreatedAt: 200,
        newSession: sessionRow('forked', { sdkSessionId: null, parentSessionId: 'src' }),
        uuidMap: [], newMessageIds: [{ id: 'copy1', clientId: 'copy-client1' }, { id: 'copy2', clientId: 'copy-client2' }],
        ...(!recovery ? { sourceMessagesDigest: computeForkSourceMessagesDigest(originalRows) } : { recoveryMarker: { id: 'recovery', clientId: 'handoff', createdAt: 300,
          sourceMessagesDigest: computeForkSourceMessagesDigest(originalRows),
          content: JSON.stringify({ reason: 'native-session-recovery', consumed: false, handoff: 'bounded handoff from original prefix' }) } }),
      };
      const edits: Array<[string, unknown[]]> = [
        ["UPDATE messages SET content = ? WHERE id = 'm1'", [originalContent + 'edited beyond the handoff limit']],
        ["UPDATE messages SET client_id = ? WHERE id = 'm1'", ['replacement-client']],
        ["UPDATE messages SET role = ? WHERE id = 'm1'", ['assistant']],
        ["UPDATE messages SET tool_use_id = ? WHERE id = 'm1'", ['different-tool']],
        ["UPDATE messages SET agent_meta = ? WHERE id = 'm1'", ['{"nativeForkAnchor":{"id":"changed"}}']],
        ["UPDATE messages SET agent_kind = ? WHERE id = 'm1'", ['codex']],
        ["UPDATE messages SET created_at = ? WHERE id = 'm1'", [101]],
      ];
      for (const [sql, params] of edits) {
        await client.exec(sql, params);
        const changedRows = await readPrefix();
        expect(changedRows).toHaveLength(originalRows.length);
        await expect(client.tx('fork.session', args)).rejects.toThrow('Source history changed');
        expect(await client.queryOne('SELECT id FROM sessions WHERE id = ?', ['forked'])).toBeUndefined();
        expect(await client.query('SELECT id FROM messages WHERE session_id = ?', ['forked'])).toEqual([]);
        expect(await readPrefix()).toEqual(changedRows);
        await client.exec("UPDATE messages SET client_id = 'c1', role = 'user', content = ?, tool_use_id = NULL, agent_meta = NULL, agent_kind = NULL, created_at = 100 WHERE id = 'm1'", [originalContent]);
      }
      await client.exec("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('tail', 'tail-client', 'src', 'user', 'new tail', 200)");
      await expect(client.tx('fork.session', args)).resolves.toEqual({ messageCount: 2 });
      expect(await client.query('SELECT content FROM messages WHERE id IN (?, ?) ORDER BY id', ['copy1', 'copy2']))
        .toEqual([{ content: originalContent }, { content: 'answer' }]);
    }, { useInlineWorker });
  });

  it.each([false, true])('recovery fork accepts an unchanged empty prefix (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      await expect(client.tx('fork.session', {
        sourceSessionId: 'src', targetCreatedAt: 100,
        newSession: sessionRow('forked', { sdkSessionId: null, parentSessionId: 'src' }),
        uuidMap: [], newMessageIds: [],
        recoveryMarker: { id: 'recovery', clientId: 'handoff', createdAt: 300,
          sourceMessagesDigest: computeForkSourceMessagesDigest([]),
          content: JSON.stringify({ reason: 'native-session-recovery', consumed: false, handoff: '' }) },
      })).resolves.toEqual({ messageCount: 0 });
      expect(await client.queryOne('SELECT id FROM sessions WHERE id = ?', ['forked'])).toEqual({ id: 'forked' });
    }, { useInlineWorker });
  });

  it('fork.session rebinds completed Codex turn anchors to the child thread', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          'm1',
          'c1',
          'src',
          'assistant',
          'copy',
          JSON.stringify({
            turnCompleted: true,
            nativeForkAnchor: {
              agentKind: 'codex',
              sdkSessionId: 'source-thread',
              kind: 'turn',
              id: 'turn-1',
            },
          }),
          'codex',
          100,
        ],
      );

      await client.tx('fork.session', {
        sourceSessionId: 'src',
        targetCreatedAt: 200,
        newSession: sessionRow('forked'),
        uuidMap: [],
        nativeForkAnchorSessionMap: [['source-thread', 'child-thread']],
        newMessageIds: [{ id: 'copy-id-1', clientId: 'copy-client-1' }],
      });

      const copied = await client.queryOne<{ agent_meta: string }>(
        'SELECT agent_meta FROM messages WHERE session_id = ?',
        ['forked'],
      );
      expect(JSON.parse(copied?.agent_meta ?? '{}')).toEqual({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          sdkSessionId: 'child-thread',
          kind: 'turn',
          id: 'turn-1',
        },
      });
    });
  });

  it.each([false, true])('recovery fork rejects a concurrent clear without reviving history (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      await client.exec('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ['m1', 'c1', 'src', 'user', 'cleared content', 100]);
      await client.exec('UPDATE sessions SET cleared_at = 500 WHERE id = ?', ['src']);
      await expect(client.tx('fork.session', {
        sourceSessionId: 'src', sourceClearedAt: null, targetCreatedAt: 200,
        newSession: sessionRow('forked', { sdkSessionId: null, parentSessionId: 'src' }),
        uuidMap: [], newMessageIds: [{ id: 'copy1', clientId: 'copy-client1' }],
        recoveryMarker: { id: 'recovery', clientId: 'handoff', createdAt: 300,
          sourceMessagesDigest: computeForkSourceMessagesDigest([{ client_id: 'c1', role: 'user', content: 'cleared content', tool_use_id: null, agent_meta: null, agent_kind: null, created_at: 100 }]),
          content: JSON.stringify({ reason: 'native-session-recovery', consumed: false, handoff: 'cleared content' }) },
      })).rejects.toThrow('Source history changed');
      expect(await client.queryOne('SELECT id FROM sessions WHERE id = ?', ['forked'])).toBeUndefined();
      expect(await client.query('SELECT id FROM messages ORDER BY id')).toEqual([{ id: 'm1' }]);
      expect(await client.queryOne('SELECT cleared_at FROM sessions WHERE id = ?', ['src'])).toEqual({ cleared_at: 500 });
    }, { useInlineWorker });
  });

  it.each([
    { useInlineWorker: false, rebuild: false },
    { useInlineWorker: false, rebuild: true },
    { useInlineWorker: true, rebuild: true },
  ])('fork.session detaches copied switches and restores their handoff ($useInlineWorker, rebuild=$rebuild)', async ({ useInlineWorker, rebuild }) => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      const switchContent = JSON.stringify({
        fromAgentKind: 'codex',
        toAgentKind: 'cc',
        fromModel: 'gpt-5.4',
        toModel: 'claude-sonnet-4-6',
        fromSdkSessionId: 'parent-parked-codex',
        handoff: 'carry context',
        consumed: true,
      });
      await client.exec(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?),
                (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
        [
          'pre-clear',
          'pre-clear-client',
          'src',
          'user',
          'old',
          50,
          'switch',
          'switch-client',
          'src',
          'agent_switch',
          switchContent,
          100,
          'same-before',
          'same-before-client',
          'src',
          'assistant',
          'keep',
          200,
          'target',
          'target-client',
          'src',
          'user',
          'exclude target',
          200,
          'same-after',
          'same-after-client',
          'src',
          'assistant',
          'exclude tail',
          200,
        ],
      );
      const target = await client.queryOne<{ rowid: number }>(
        'SELECT rowid FROM messages WHERE id = ?',
        ['target'],
      );
      expect(target).not.toBeNull();

      const rebuiltHandoff = { handoff: 'rebuilt before the switch', handoffChars: 25, handoffTokens: 7, handoffCoverage: 'complete' as const };
      await client.tx('fork.session', {
        sourceSessionId: 'src',
        sourceClearedAt: 75,
        targetCreatedAt: 200,
        targetRowid: target!.rowid,
        newSession: sessionRow('forked', { parentSessionId: 'src' }),
        uuidMap: [],
        detachAgentSwitchSessions: true,
        resetHandoffBoundaryClientId: 'switch-client',
        ...(rebuild ? { resetHandoff: rebuiltHandoff } : {}),
        newMessageIds: [
          { id: 'copy-switch', clientId: 'copy-switch-client' },
          { id: 'copy-same-before', clientId: 'copy-same-before-client' },
        ],
      });

      const copied = await client.query<{
        id: string;
        role: string;
        content: string;
      }>('SELECT id, role, content FROM messages WHERE session_id = ? ORDER BY created_at, rowid', [
        'forked',
      ]);
      expect(copied.map((row) => row.id)).toEqual(['copy-switch', 'copy-same-before']);
      expect(JSON.parse(copied[0].content)).toMatchObject({
        fromSdkSessionId: null,
        ...(rebuild ? rebuiltHandoff : { handoff: 'carry context' }),
        consumed: false,
      });
      expect(await client.queryOne('SELECT content FROM messages WHERE id = ?', ['switch'])).toEqual({ content: switchContent });
    }, { useInlineWorker });
  });

  it.each([
    { useInlineWorker: false, detachAgentSwitchSessions: false },
    { useInlineWorker: false, detachAgentSwitchSessions: true },
    { useInlineWorker: true, detachAgentSwitchSessions: false },
    { useInlineWorker: true, detachAgentSwitchSessions: true },
  ])('fork.session keeps child-local refusal anchors in truncated replay (inline=$useInlineWorker, detach=$detachAgentSwitchSessions)', async ({ useInlineWorker, detachAgentSwitchSessions }) => {
    await withClient(async client => {
      await seedSession(client, 'src');
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES
        ('plan', 'plan', 'src', 'plan_review', ?, 1),
        ('user', 'user', 'src', 'user', 'Original fork request.', 2),
        ('partial', 'partial', 'src', 'assistant', 'Rejected fork fragment.', 2004),
        ('switch', 'switch', 'src', 'agent_switch', ?, 2005)`,
      [JSON.stringify({ status: 'approved', plan: 'Keep the normal fork plan.' }),
        JSON.stringify({ refusedTurnClientId: 'user', consumed: true, fromSdkSessionId: 'parent-sdk' })]);
      await client.exec(`WITH RECURSIVE tools(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM tools WHERE n < 2000)
        INSERT INTO messages (id, client_id, session_id, role, content, created_at)
        SELECT 'tool-' || n, 'tool-' || n, 'src', 'tool_result', '"Rejected fork tool fragment"', n + 3 FROM tools`);
      const source = await client.query<{ client_id: string }>('SELECT client_id FROM messages WHERE session_id = ? ORDER BY created_at, rowid', ['src']);
      const newMessageIds = source.map(row => ({ id: 'child-' + row.client_id, clientId: 'child-' + row.client_id }));
      await client.tx('fork.session', {
        sourceSessionId: 'src', targetCreatedAt: 3000,
        newSession: sessionRow('forked', { parentSessionId: 'src' }),
        uuidMap: [], newMessageIds, detachAgentSwitchSessions,
      });
      const current = vi.spyOn(currentDb, 'getDbClient').mockReturnValue(client);
      try {
        const page = await readAgentHandoffHistoryPage('forked', { limit: 2000, role: 'replay' });
        const text = buildHandoffText(page.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(page.complete).toBe(false);
        expect(text).toContain('Keep the normal fork plan.');
        expect(text).toContain('Original fork request.');
        expect(text).not.toMatch(/Rejected fork (tool )?fragment/);
        expect(page.messages.find(row => row.clientId === 'child-switch')?.content)
          .toMatchObject({ refusedTurnClientId: 'child-user', consumed: true,
            fromSdkSessionId: detachAgentSwitchSessions ? null : 'parent-sdk' });
        expect(await client.queryOne('SELECT content FROM messages WHERE id = ?', ['switch']))
          .toEqual({ content: JSON.stringify({ refusedTurnClientId: 'user', consumed: true, fromSdkSessionId: 'parent-sdk' }) });
      } finally { current.mockRestore(); }
    }, { useInlineWorker });
  });

  it.each([
    { useInlineWorker: false, removedRole: 'user' as const },
    { useInlineWorker: false, removedRole: 'message_tombstone' as const },
    { useInlineWorker: true, removedRole: 'user' as const },
    { useInlineWorker: true, removedRole: 'message_tombstone' as const },
  ])('fork.session persists removed-user refusal boundaries across nested forks (inline=$useInlineWorker, role=$removedRole)', async ({ useInlineWorker, removedRole }) => {
    await withClient(async client => {
      await seedSession(client, 'src');
      const switchContent = JSON.stringify({
        fromAgentKind: 'cc',
        toAgentKind: 'codex',
        fromSdkSessionId: 'parent-sdk',
        resumed: false,
        refusedTurnClientId: 'removed',
        handoff: 'Trimmed preview',
        handoffChars: 5000,
        consumed: true,
      });
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES
        ('u1', 'u1', 'src', 'user', 'Earlier surviving request.', 1100, NULL),
        ('a1', 'a1', 'src', 'assistant', 'Earlier surviving reply.', 1100, NULL),
        ('removed', 'removed', 'src', ?, ?, 1100, 1200),
        ('a2', 'a2', 'src', 'assistant', 'Refused nested fragment.', 1100, NULL),
        ('t2', 't2', 'src', 'tool_use', ?, 1100, NULL),
        ('sw1', 'sw1', 'src', 'agent_switch', ?, 1100, NULL),
        ('c1', 'c1', 'src', 'user', '/compact', 1500, NULL),
        ('ca1', 'ca1', 'src', 'assistant', 'Compact skill output.', 1600, NULL)`,
      [
        removedRole,
        removedRole === 'user' ? 'Removed refused request.' : 'null',
        JSON.stringify({ toolName: 'Read', input: { path: 'refused-nested-file' } }),
        switchContent,
      ]);
      const forkTo = async (parentId: string, childId: string, resetBoundary: string | null) => {
        const visible = await client.query<{ client_id: string }>(
          'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
          [parentId],
        );
        return client.tx('fork.session', {
          sourceSessionId: parentId,
          targetCreatedAt: 2000,
          newSession: sessionRow(childId, { parentSessionId: parentId, sdkSessionId: `${childId}-sdk` }),
          uuidMap: [],
          detachAgentSwitchSessions: true,
          resetHandoffBoundaryClientId: resetBoundary,
          ...(resetBoundary ? {
            resetHandoff: {
              handoff: 'Supplemental pre-switch handoff',
              handoffChars: 5000,
              handoffTokens: 1000,
              handoffCoverage: 'complete' as const,
            },
          } : {}),
          newMessageIds: visible.map(row => ({ id: `${childId}-${row.client_id}`, clientId: `${childId}-${row.client_id}` })),
        });
      };

      const firstFork = await forkTo('src', 'child1', 'sw1');
      expect(firstFork.messageCount).toBe(7);
      const child1Visible = await client.query<{ client_id: string; role: string; content: string }>(
        'SELECT client_id, role, content FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
        ['child1'],
      );
      expect(child1Visible).toHaveLength(7);
      const child1Switch = JSON.parse(child1Visible.find(row => row.client_id === 'child1-sw1')!.content) as Record<string, unknown>;
      expect(child1Switch.refusedTurnClientId).toEqual(expect.any(String));
      expect(child1Switch.refusedTurnClientId).not.toBe('removed');
      expect(child1Switch.handoff).toBe('Supplemental pre-switch handoff');
      expect(child1Switch.consumed).toBe(false);
      await client.exec(
        'UPDATE messages SET content = ? WHERE session_id = ? AND client_id = ?',
        [JSON.stringify({ ...child1Switch, handoff: 'Trimmed preview', handoffChars: 5000, consumed: true }), 'child1', 'child1-sw1'],
      );

      const secondFork = await forkTo('child1', 'child2', 'child1-sw1');
      expect(secondFork.messageCount).toBe(7);

      const current = vi.spyOn(currentDb, 'getDbClient').mockReturnValue(client);
      try {
        for (const sid of ['child1', 'child2']) {
          const page = await readAgentHandoffHistoryPage(sid, { limit: 200, role: 'replay' });
          const text = buildHandoffText(page.messages, { fromLabel: 'Claude Code', toLabel: 'Codex' });
          expect(text).toContain('Earlier surviving request.');
          expect(text).toContain('Earlier surviving reply.');
          expect(text).not.toMatch(/Refused nested fragment|refused-nested-file|Removed refused request/);
        }
        expect(await client.queryOne('SELECT content FROM messages WHERE id = ?', ['sw1']))
          .toEqual({ content: switchContent });
      } finally { current.mockRestore(); }
    }, { useInlineWorker });
  });

  it.each([
    { useInlineWorker: false, truncated: true },
    { useInlineWorker: true, truncated: true },
    { useInlineWorker: false, truncated: false },
    { useInlineWorker: true, truncated: false },
  ])('fork.session preserves deleted refused user anchors without leaking source ids (inline=$useInlineWorker, truncated=$truncated)', async ({ useInlineWorker, truncated }) => {
    await withClient(async client => {
      await seedSession(client, 'src');
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES
        ('u0', 'u0', 'src', 'user', 'Earlier normal request.', 1),
        ('plan', 'plan', 'src', 'plan_review', ?, 2),
        ('user', 'user', 'src', 'user', 'Deleted refused request.', 2),
        ('partial', 'partial', 'src', 'assistant', 'Rejected fork fragment.', 2004),
        ('switch', 'switch', 'src', 'agent_switch', ?, 2005),
        ('partial-2', 'partial-2', 'src', 'assistant', 'Second rejected fork fragment.', 2006),
        ('switch-2', 'switch-2', 'src', 'agent_switch', ?, 2007),
        ('ok', 'ok', 'src', 'assistant', 'Successful retry answer.', 2008)`,
      [JSON.stringify({ status: 'approved', plan: 'Keep the normal fork plan.' }),
        JSON.stringify({ refusedTurnClientId: 'user', consumed: true, fromSdkSessionId: 'parent-sdk' }),
        JSON.stringify({ refusedTurnClientId: 'user', consumed: true, fromSdkSessionId: 'parent-sdk' })]);
      if (truncated) {
        await client.exec(`WITH RECURSIVE tools(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM tools WHERE n < 2000)
          INSERT INTO messages (id, client_id, session_id, role, content, created_at)
          SELECT 'tool-' || n, 'tool-' || n, 'src', 'tool_result', '"Rejected fork tool fragment"', n + 3 FROM tools`);
      }
      await client.tx('message.delete', {
        sessionId: 'src',
        clientIds: ['user'],
        requestedClientId: 'user',
        updatedAt: 2010,
        contextMarker: {
          id: 'del-marker',
          clientId: 'context-rebuild:del-marker',
          createdAt: 2010,
          content: JSON.stringify({ handoff: '', handoffCoverage: 'complete', consumed: false, reason: 'message-deletion' }),
        },
      });
      const source = await client.query<{ client_id: string }>(
        'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
        ['src'],
      );
      const newMessageIds = source.map(row => ({ id: 'child-' + row.client_id, clientId: 'child-' + row.client_id }));
      await client.tx('fork.session', {
        sourceSessionId: 'src',
        targetCreatedAt: 3000,
        newSession: sessionRow('forked', { parentSessionId: 'src' }),
        uuidMap: [],
        newMessageIds,
        detachAgentSwitchSessions: true,
      });
      const current = vi.spyOn(currentDb, 'getDbClient').mockReturnValue(client);
      try {
        const srcPage = await readAgentHandoffHistoryPage('src', { limit: 2000, role: 'replay' });
        const srcText = buildHandoffText(srcPage.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(srcText).toContain('Keep the normal fork plan.');
        expect(srcText).toContain('Successful retry answer.');
        expect(srcText).not.toMatch(/Rejected fork (tool )?fragment|Second rejected fork fragment/);

        const page = await readAgentHandoffHistoryPage('forked', { limit: 2000, role: 'replay' });
        const text = buildHandoffText(page.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(page.complete).toBe(!truncated);
        expect(text).toContain('Keep the normal fork plan.');
        expect(text).toContain('Successful retry answer.');
        expect(text).not.toMatch(/Rejected fork (tool )?fragment|Second rejected fork fragment/);
        const s1 = page.messages.find(row => row.clientId === 'child-switch')?.content as Record<string, unknown>;
        const s2 = page.messages.find(row => row.clientId === 'child-switch-2')?.content as Record<string, unknown>;
        expect(s1.refusedTurnClientId).toBeTruthy();
        expect(s1.refusedTurnClientId).not.toBe('user');
        expect(s2.refusedTurnClientId).toBe(s1.refusedTurnClientId);
        expect(s1.fromSdkSessionId).toBeNull();
        if (!truncated) {
          const forkedRows = await client.query<{ client_id: string }>(
            'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
            ['forked'],
          );
          await client.tx('fork.session', {
            sourceSessionId: 'forked',
            targetCreatedAt: 3000,
            newSession: sessionRow('grandchild', { parentSessionId: 'forked', source: 'side-chat', createdAt: 500 }),
            uuidMap: [],
            newMessageIds: forkedRows.map(row => ({ id: 'gc-' + row.client_id, clientId: 'gc-' + row.client_id })),
          });
          const gcPage = await readAgentHandoffHistoryPage('grandchild', { limit: 2000, role: 'replay' });
          const gcText = buildHandoffText(gcPage.messages, { fromLabel: 'A', toLabel: 'B' });
          expect(gcText).toContain('Keep the normal fork plan.');
          expect(gcText).toContain('Successful retry answer.');
          expect(gcText).not.toMatch(/Rejected fork (tool )?fragment|Second rejected fork fragment/);
        }
      } finally { current.mockRestore(); }
    }, { useInlineWorker });
  });

  it('fork.session preserves refusal anchor when the deleted refused user was the first message', async () => {
    await withClient(async client => {
      await seedSession(client, 'src');
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES
        ('user', 'user', 'src', 'user', 'Deleted first request.', 10),
        ('partial', 'partial', 'src', 'assistant', 'First rejected fragment.', 11),
        ('switch', 'switch', 'src', 'agent_switch', ?, 12),
        ('ok', 'ok', 'src', 'assistant', 'Successful first retry.', 13)`,
      [JSON.stringify({ refusedTurnClientId: 'user', consumed: true })]);
      await client.tx('message.delete', {
        sessionId: 'src',
        clientIds: ['user'],
        requestedClientId: 'user',
        updatedAt: 20,
        contextMarker: {
          id: 'del-first',
          clientId: 'context-rebuild:del-first',
          createdAt: 20,
          content: JSON.stringify({ handoff: '', handoffCoverage: 'complete', consumed: false, reason: 'message-deletion' }),
        },
      });
      const source = await client.query<{ client_id: string }>(
        'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
        ['src'],
      );
      await client.tx('fork.session', {
        sourceSessionId: 'src',
        targetCreatedAt: 30,
        newSession: sessionRow('forked', { parentSessionId: 'src' }),
        uuidMap: [],
        newMessageIds: source.map(row => ({ id: 'child-' + row.client_id, clientId: 'child-' + row.client_id })),
      });
      const current = vi.spyOn(currentDb, 'getDbClient').mockReturnValue(client);
      try {
        const page = await readAgentHandoffHistoryPage('forked', { limit: 2000, role: 'replay' });
        const text = buildHandoffText(page.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(text).toContain('Successful first retry.');
        expect(text).not.toContain('First rejected fragment.');
        const s1 = page.messages.find(row => row.clientId === 'child-switch')?.content as Record<string, unknown>;
        expect(s1.refusedTurnClientId).toBe('forked-refusal:child-switch');
      } finally { current.mockRestore(); }
    });
  });

  it.each([
    { useInlineWorker: false, prevRole: 'plan_review' as const },
    { useInlineWorker: true, prevRole: 'plan_review' as const },
    { useInlineWorker: false, prevRole: 'assistant' as const },
    { useInlineWorker: true, prevRole: 'assistant' as const },
  ])('fork.session refusal anchors survive session.importShare with new rowids (inline=$useInlineWorker, prev=$prevRole)', async ({ useInlineWorker, prevRole }) => {
    await withClient(async client => {
      await seedSession(client, 'src');
      const prevContent = prevRole === 'plan_review'
        ? JSON.stringify({ status: 'approved', plan: 'Keep imported prev content.' })
        : 'Keep imported prev content.';
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES
        ('u0', 'u0', 'src', 'user', 'Earlier request.', 1),
        ('prev', 'prev', 'src', ?, ?, 2),
        ('user', 'user', 'src', 'user', 'Deleted refused request.', 10),
        ('partial', 'partial', 'src', 'assistant', 'Rejected fragment.', 11),
        ('switch', 'switch', 'src', 'agent_switch', ?, 12),
        ('ok', 'ok', 'src', 'assistant', 'Successful retry answer.', 13)`,
      [prevRole, prevContent, JSON.stringify({ refusedTurnClientId: 'user', consumed: true })]);
      await client.tx('message.delete', {
        sessionId: 'src',
        clientIds: ['user'],
        requestedClientId: 'user',
        updatedAt: 20,
        contextMarker: {
          id: 'del-share',
          clientId: 'context-rebuild:del-share',
          createdAt: 20,
          content: JSON.stringify({ handoff: '', handoffCoverage: 'complete', consumed: false, reason: 'message-deletion' }),
        },
      });
      const source = await client.query<{ client_id: string }>(
        'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
        ['src'],
      );
      await client.tx('fork.session', {
        sourceSessionId: 'src',
        targetCreatedAt: 30,
        newSession: sessionRow('forked', { parentSessionId: 'src' }),
        uuidMap: [],
        newMessageIds: source.map(row => ({ id: 'child-' + row.client_id, clientId: 'child-' + row.client_id })),
      });
      const forkedRows = await client.query<{
        client_id: string;
        role: string;
        content: string;
        tool_use_id: string | null;
        agent_meta: string | null;
        agent_kind: string | null;
        created_at: number;
        rewind_at: number | null;
      }>(
        'SELECT client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at FROM messages WHERE session_id = ? ORDER BY created_at, rowid',
        ['forked'],
      );
      const shareSession = (id: string) => ({
        id,
        title: id,
        workspaceKind: 'project',
        model: 'fixture',
        workingDir: null,
        worktreePath: null,
        providerId: null,
        sdkSessionId: null,
        codexHistoryHasProductPrompt: null,
        clearedAt: null,
        userSendAt: null,
        effort: 'high',
        permissionMode: 'ask',
        status: 'active',
        totalTokenUsage: 0,
        totalCostUsd: 0,
        contextTokens: 0,
        contextWindow: 0,
        fastMode: false,
        planModeEnabled: false,
        agentKind: 'cc',
        orcaRole: null,
        source: 'shared',
        extraDirs: '[]',
        createdAt: 10,
        updatedAt: 10,
      });
      await client.exec('ALTER TABLE sessions ADD COLUMN worktree_path TEXT');
      await client.exec('ALTER TABLE sessions ADD COLUMN plan_mode_enabled INTEGER DEFAULT 0');
      await seedSession(client, 'pad');
      await client.exec(`WITH RECURSIVE pad(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM pad WHERE n < 20)
        INSERT INTO messages (id, client_id, session_id, role, content, created_at)
        SELECT 'pad-' || n, 'pad-' || n, 'pad', 'assistant', 'pad', n + 1 FROM pad`);
      await client.tx('session.importShare', {
        session: shareSession('imported'),
        messages: forkedRows.map((row, index) => ({
          id: `imp-${index}-${row.client_id}`,
          clientId: row.client_id,
          role: row.role,
          content: row.content,
          toolUseId: row.tool_use_id,
          agentMeta: row.agent_meta,
          agentKind: row.agent_kind,
          createdAt: row.created_at,
          rewindAt: row.rewind_at,
        })),
      });
      const current = vi.spyOn(currentDb, 'getDbClient').mockReturnValue(client);
      try {
        const importedPage = await readAgentHandoffHistoryPage('imported', { limit: 2000, role: 'replay' });
        const importedText = buildHandoffText(importedPage.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(importedText).toContain('Keep imported prev content.');
        expect(importedText).toContain('Successful retry answer.');
        expect(importedText).not.toContain('Rejected fragment.');
        const importedSwitch = importedPage.messages.find(row => row.clientId === 'child-switch')?.content as Record<string, unknown>;
        const importedStart = importedSwitch.refusedTurnStart as Record<string, unknown>;
        expect(importedStart).not.toHaveProperty('rowid');
        expect(importedStart.afterClientId).toBe('child-prev');

        const importedOrder = await client.query<{ client_id: string }>(
          'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
          ['imported'],
        );
        await client.tx('fork.session', {
          sourceSessionId: 'imported',
          targetCreatedAt: 30,
          newSession: sessionRow('grandchild', { parentSessionId: 'imported', source: 'side-chat', createdAt: 500 }),
          uuidMap: [],
          newMessageIds: importedOrder.map(row => ({ id: 'gc-' + row.client_id, clientId: 'gc-' + row.client_id })),
        });
        const gcPage = await readAgentHandoffHistoryPage('grandchild', { limit: 2000, role: 'replay' });
        const gcText = buildHandoffText(gcPage.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(gcText).toContain('Keep imported prev content.');
        expect(gcText).toContain('Successful retry answer.');
        expect(gcText).not.toContain('Rejected fragment.');

        await client.tx('message.delete', {
          sessionId: 'imported',
          clientIds: ['child-prev'],
          updatedAt: 40,
          contextMarker: {
            id: 'del-imp-prev',
            clientId: 'context-rebuild:del-imp-prev',
            createdAt: 40,
            content: JSON.stringify({ handoff: '', handoffCoverage: 'complete', consumed: false, reason: 'message-deletion' }),
          },
        });
        const afterPrevDel = await readAgentHandoffHistoryPage('imported', { limit: 2000, role: 'replay' });
        const afterPrevDelText = buildHandoffText(afterPrevDel.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(afterPrevDelText).toContain('Successful retry answer.');
        expect(afterPrevDelText).not.toContain('Rejected fragment.');

        const afterPrevDelRows = await client.query<{ client_id: string }>(
          'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
          ['imported'],
        );
        await client.tx('fork.session', {
          sourceSessionId: 'imported',
          targetCreatedAt: 45,
          newSession: sessionRow('grandchild-after-del', { parentSessionId: 'imported' }),
          uuidMap: [],
          newMessageIds: afterPrevDelRows.map(row => ({ id: 'gcd-' + row.client_id, clientId: 'gcd-' + row.client_id })),
        });
        const gcdPage = await readAgentHandoffHistoryPage('grandchild-after-del', { limit: 2000, role: 'replay' });
        const gcdText = buildHandoffText(gcdPage.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(gcdText).toContain('Earlier request.');
        expect(gcdText).toContain('Successful retry answer.');
        expect(gcdText).not.toContain('Rejected fragment.');
        const gcdSwitch = gcdPage.messages.find(row => row.clientId === 'gcd-child-switch')?.content as Record<string, unknown>;
        expect((gcdSwitch.refusedTurnStart as Record<string, unknown>).afterClientId).toBe('gcd-child-u0');
      } finally { current.mockRestore(); }
    }, { useInlineWorker });
  });

  it('fork.session same-ms refusal anchor and deleted-first anchor survive session.importShare with new rowids', async () => {
    await withClient(async client => {
      await seedSession(client, 'src');
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES
        ('u0', 'u0', 'src', 'user', 'Earlier request.', 1),
        ('prev', 'prev', 'src', 'assistant', 'Same ms normal reply.', 2),
        ('user', 'user', 'src', 'user', 'Same ms deleted request.', 2),
        ('partial', 'partial', 'src', 'assistant', 'Same ms rejected fragment.', 2),
        ('switch', 'switch', 'src', 'agent_switch', ?, 3),
        ('ok', 'ok', 'src', 'assistant', 'Same ms retry answer.', 4)`,
      [JSON.stringify({ refusedTurnClientId: 'user', consumed: true })]);
      await client.tx('message.delete', {
        sessionId: 'src',
        clientIds: ['user'],
        requestedClientId: 'user',
        updatedAt: 10,
        contextMarker: {
          id: 'del-same-ms',
          clientId: 'context-rebuild:del-same-ms',
          createdAt: 10,
          content: JSON.stringify({ handoff: '', handoffCoverage: 'complete', consumed: false, reason: 'message-deletion' }),
        },
      });
      const source = await client.query<{ client_id: string }>(
        'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
        ['src'],
      );
      await client.tx('fork.session', {
        sourceSessionId: 'src',
        targetCreatedAt: 20,
        newSession: sessionRow('forked-same-ms', { parentSessionId: 'src' }),
        uuidMap: [],
        newMessageIds: source.map(row => ({ id: 'ms-' + row.client_id, clientId: 'ms-' + row.client_id })),
      });
      const forkedRows = await client.query<{
        client_id: string;
        role: string;
        content: string;
        tool_use_id: string | null;
        agent_meta: string | null;
        agent_kind: string | null;
        created_at: number;
        rewind_at: number | null;
      }>(
        'SELECT client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at FROM messages WHERE session_id = ? ORDER BY created_at, rowid',
        ['forked-same-ms'],
      );
      const shareSession = (id: string) => ({
        id,
        title: id,
        workspaceKind: 'project',
        model: 'fixture',
        workingDir: null,
        worktreePath: null,
        providerId: null,
        sdkSessionId: null,
        codexHistoryHasProductPrompt: null,
        clearedAt: null,
        userSendAt: null,
        effort: 'high',
        permissionMode: 'ask',
        status: 'active',
        totalTokenUsage: 0,
        totalCostUsd: 0,
        contextTokens: 0,
        contextWindow: 0,
        fastMode: false,
        planModeEnabled: false,
        agentKind: 'cc',
        orcaRole: null,
        source: 'shared',
        extraDirs: '[]',
        createdAt: 10,
        updatedAt: 10,
      });
      await client.exec('ALTER TABLE sessions ADD COLUMN worktree_path TEXT');
      await client.exec('ALTER TABLE sessions ADD COLUMN plan_mode_enabled INTEGER DEFAULT 0');
      await seedSession(client, 'pad');
      await client.exec(`WITH RECURSIVE pad(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM pad WHERE n < 20)
        INSERT INTO messages (id, client_id, session_id, role, content, created_at)
        SELECT 'pad-' || n, 'pad-' || n, 'pad', 'assistant', 'pad', n + 1 FROM pad`);
      await client.tx('session.importShare', {
        session: shareSession('imported-same-ms'),
        messages: forkedRows.map((row, index) => ({
          id: `imp-ms-${index}-${row.client_id}`,
          clientId: row.client_id,
          role: row.role,
          content: row.content,
          toolUseId: row.tool_use_id,
          agentMeta: row.agent_meta,
          agentKind: row.agent_kind,
          createdAt: row.created_at,
          rewindAt: row.rewind_at,
        })),
      });

      await seedSession(client, 'src-first');
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES
        ('f-user', 'f-user', 'src-first', 'user', 'Deleted first.', 10),
        ('f-partial', 'f-partial', 'src-first', 'assistant', 'First rejected.', 11),
        ('f-switch', 'f-switch', 'src-first', 'agent_switch', ?, 12),
        ('f-ok', 'f-ok', 'src-first', 'assistant', 'First retry ok.', 13)`,
      [JSON.stringify({ refusedTurnClientId: 'f-user', consumed: true })]);
      await client.tx('message.delete', {
        sessionId: 'src-first',
        clientIds: ['f-user'],
        requestedClientId: 'f-user',
        updatedAt: 20,
        contextMarker: {
          id: 'del-first-share',
          clientId: 'context-rebuild:del-first-share',
          createdAt: 20,
          content: JSON.stringify({ handoff: '', handoffCoverage: 'complete', consumed: false, reason: 'message-deletion' }),
        },
      });
      const firstSource = await client.query<{ client_id: string }>(
        'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL ORDER BY created_at, rowid',
        ['src-first'],
      );
      await client.tx('fork.session', {
        sourceSessionId: 'src-first',
        targetCreatedAt: 30,
        newSession: sessionRow('forked-first', { parentSessionId: 'src-first' }),
        uuidMap: [],
        newMessageIds: firstSource.map(row => ({ id: 'ff-' + row.client_id, clientId: 'ff-' + row.client_id })),
      });
      const firstRows = await client.query<{
        client_id: string;
        role: string;
        content: string;
        tool_use_id: string | null;
        agent_meta: string | null;
        agent_kind: string | null;
        created_at: number;
        rewind_at: number | null;
      }>(
        'SELECT client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at FROM messages WHERE session_id = ? ORDER BY created_at, rowid',
        ['forked-first'],
      );
      await client.tx('session.importShare', {
        session: shareSession('imported-first'),
        messages: firstRows.map((row, index) => ({
          id: `imp-ff-${index}-${row.client_id}`,
          clientId: row.client_id,
          role: row.role,
          content: row.content,
          toolUseId: row.tool_use_id,
          agentMeta: row.agent_meta,
          agentKind: row.agent_kind,
          createdAt: row.created_at,
          rewindAt: row.rewind_at,
        })),
      });

      const current = vi.spyOn(currentDb, 'getDbClient').mockReturnValue(client);
      try {
        const msPage = await readAgentHandoffHistoryPage('imported-same-ms', { limit: 2000, role: 'replay' });
        const msText = buildHandoffText(msPage.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(msText).toContain('Same ms normal reply.');
        expect(msText).toContain('Same ms retry answer.');
        expect(msText).not.toContain('Same ms rejected fragment.');

        const firstPage = await readAgentHandoffHistoryPage('imported-first', { limit: 2000, role: 'replay' });
        const firstText = buildHandoffText(firstPage.messages, { fromLabel: 'A', toLabel: 'B' });
        expect(firstText).toContain('First retry ok.');
        expect(firstText).not.toContain('First rejected.');
      } finally { current.mockRestore(); }
    });
  });

  it('fork.session normalizes legacy Claude transcript parent metadata before remapping', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          'legacy-message',
          'legacy-client',
          'src',
          'assistant',
          'legacy copy',
          JSON.stringify({ uuid: 'legacy-asst', parentUuid: 'legacy-user' }),
          'cc',
          100,
        ],
      );

      await client.tx('fork.session', {
        sourceSessionId: 'src',
        targetCreatedAt: 200,
        newSession: sessionRow('forked', { parentSessionId: 'src' }),
        uuidMap: [
          ['legacy-asst', 'new-asst'],
          ['legacy-user', 'new-user'],
        ],
        legacyTranscriptParentUuids: ['legacy-asst'],
        newMessageIds: [{ id: 'copy-id', clientId: 'copy-client' }],
      });

      const copied = await client.queryOne<{ agent_meta: string }>(
        'SELECT agent_meta FROM messages WHERE session_id = ?',
        ['forked'],
      );
      expect(JSON.parse(copied?.agent_meta ?? '{}')).toEqual({
        uuid: 'new-asst',
        transcriptParentUuid: 'new-user',
      });
    });
  });

  it('fork.session preserves imported Claude tool-use parents absent from uuidMap', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          'tool-message',
          'tool-client',
          'src',
          'assistant',
          'tool child',
          JSON.stringify({ uuid: 'asst', parentUuid: 'toolu_external' }),
          'cc',
          100,
        ],
      );

      await client.tx('fork.session', {
        sourceSessionId: 'src',
        targetCreatedAt: 200,
        newSession: sessionRow('forked', { parentSessionId: 'src' }),
        uuidMap: [['asst', 'new-asst']],
        toolParentUuids: ['toolu_external'],
        newMessageIds: [{ id: 'copy-id', clientId: 'copy-client' }],
      });

      const copied = await client.queryOne<{ agent_meta: string }>(
        'SELECT agent_meta FROM messages WHERE session_id = ?',
        ['forked'],
      );
      expect(JSON.parse(copied?.agent_meta ?? '{}')).toEqual({
        uuid: 'new-asst',
        parentUuid: 'toolu_external',
      });
    });
  });

  it('fork.session rejects when newMessageIds length does not match copied source messages', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ['m1', 'c1', 'src', 'assistant', 'copy', 100],
      );

      await expect(
        client.tx('fork.session', {
          sourceSessionId: 'src',
          targetCreatedAt: 200,
          newSession: sessionRow('forked', { parentSessionId: 'src', forkedAtMessageId: 'c1' }),
          uuidMap: [],
          newMessageIds: [],
        }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    });
  });

  it.each([false, true])('fork.session copies multi-batch history with inline agent_switch parity, escape handling, and atomic rollback (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 'src');
      const total = 451;
      const newMessageIds: Array<{ id: string; clientId: string }> = [];
      const rows: Array<[string, string, string, string, string, string | null, string, number]> = [];
      for (let i = 0; i < total; i += 1) {
        const cid = `src-c-${i}`;
        const ts = 1000 + i;
        let role = 'tool_use';
        let content = JSON.stringify({ id: `tu-${i}`, name: 'Read', input: { index: i } });
        let meta: string | null = JSON.stringify({ model: 'claude-sonnet-4-6', step: i });
        if (i === 0) {
          role = 'user';
          content = JSON.stringify({ text: 'First turn' });
          meta = null;
        } else if (i === 5) {
          role = 'assistant';
          content = 'escaped-uuid-row';
          meta = '{"\\u0075uid":"esc-old","keep":true}';
        } else if (i === 10) {
          role = 'assistant';
          content = 'strip-unmapped-uuid';
          meta = JSON.stringify({ uuid: 'unmapped-u', parentUuid: 'unmapped-p', transcriptParentUuid: 'unmapped-tp', model: 'cc' });
        } else if (i === 15) {
          role = 'user';
          content = '{"\\u006frcaSource":"worker","content":"Escaped worker report"}';
          meta = null;
        } else if (i === 20) {
          role = 'assistant';
          content = 'codex-anchor';
          meta = JSON.stringify({
            turnCompleted: true,
            nativeForkAnchor: { agentKind: 'codex', kind: 'turn', id: 'turn-1', sdkSessionId: 'old-sdk' },
          });
        } else if (i === 250) {
          role = 'agent_switch';
          content = JSON.stringify({ refusedTurnClientId: 'src-c-0', consumed: true, fromSdkSessionId: 'keep-sdk' });
          meta = null;
        }
        rows.push([`src-m-${i}`, cid, 'src', role, content, meta, 'cc', ts]);
        newMessageIds.push({ id: `fork-m-${i}`, clientId: `fork-c-${i}` });
      }
      for (let start = 0; start < rows.length; start += 100) {
        const chunk = rows.slice(start, start + 100);
        const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        await client.exec(
          `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at) VALUES ${placeholders}`,
          chunk.flat(),
        );
      }
      const sourceRows = await client.query<ForkSourceMessage>(
        'SELECT client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
        ['src'],
      );
      const digest = computeForkSourceMessagesDigest(sourceRows);

      const result = await client.tx('fork.session', {
        sourceSessionId: 'src',
        targetCreatedAt: 2000,
        sourceMessagesDigest: digest,
        newSession: sessionRow('forked-batch', { parentSessionId: 'src', forkedAtMessageId: 'src-c-0', createdAt: 3000 }),
        uuidMap: [['esc-old', 'esc-new']],
        nativeForkAnchorSessionMap: [['old-sdk', 'new-sdk']],
        detachAgentSwitchSessions: false,
        resetHandoffBoundaryClientId: null,
        newMessageIds,
        recoveryMarker: {
          id: 'rec-marker-1',
          clientId: 'rec-client-1',
          content: JSON.stringify({ reason: 'native-session-recovery', handoff: 'summary' }),
          createdAt: 3000,
          sourceMessagesDigest: digest,
        },
      });
      expect(result).toEqual({ messageCount: total });

      const copied = await client.query<{
        id: string;
        client_id: string;
        role: string;
        content: string;
        agent_meta: string | null;
      }>(
        'SELECT id, client_id, role, content, agent_meta FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
        ['forked-batch'],
      );
      expect(copied).toHaveLength(total + 2);
      expect(JSON.parse(copied[5]!.agent_meta!)).toEqual({ uuid: 'esc-new', keep: true });
      expect(JSON.parse(copied[10]!.agent_meta!)).toEqual({ model: 'cc' });
      expect(JSON.parse(copied[15]!.agent_meta!)).toEqual({ orcaReportId: 'src-c-15' });
      expect(JSON.parse(copied[20]!.agent_meta!)).toEqual({
        turnCompleted: true,
        nativeForkAnchor: { agentKind: 'codex', kind: 'turn', id: 'turn-1', sdkSessionId: 'new-sdk' },
      });
      expect(JSON.parse(copied[250]!.content)).toEqual({
        refusedTurnClientId: 'fork-c-0',
        consumed: true,
        fromSdkSessionId: 'keep-sdk',
      });
      expect(copied[total]!.role).toBe('context_rebuild');
      expect(copied[total + 1]!.id).toBe('rec-marker-1:card');

      const badIds = newMessageIds.map((entry, idx) => (idx === 250 ? { id: 'dup-id', clientId: entry.clientId } : idx === 0 ? { id: 'dup-id', clientId: entry.clientId } : { id: `rb-${idx}`, clientId: `rb-c-${idx}` }));
      await expect(
        client.tx('fork.session', {
          sourceSessionId: 'src',
          targetCreatedAt: 2000,
          sourceMessagesDigest: digest,
          newSession: sessionRow('forked-rollback', { parentSessionId: 'src', forkedAtMessageId: 'src-c-0' }),
          uuidMap: [],
          newMessageIds: badIds,
        }),
      ).rejects.toThrow();
      await expect(client.queryOne('SELECT id FROM sessions WHERE id = ?', ['forked-rollback'])).resolves.toBeUndefined();
      await expect(client.queryOne('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', ['forked-rollback'])).resolves.toEqual({ n: 0 });
    }, { useInlineWorker });
  });

  it('fork.session executes batched multi-row INSERT INTO messages statements instead of one statement per row', () => {
    const db = new Database(':memory:');
    try {
      db.exec(INIT_SQL);
      db.prepare('INSERT INTO sessions (id, title, agent_kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('src', 'Source', 'cc', 100, 100);
      const total = 450;
      const seedInsert = db.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
      );
      for (let i = 0; i < total; i += 1) {
        seedInsert.run(`src-m-${i}`, `src-c-${i}`, 'src', i % 2 === 0 ? 'user' : 'assistant', JSON.stringify(`msg-${i}`), 'cc', 1000 + i);
      }
      const insertBatches: number[] = [];
      const origPrepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (/^\s*INSERT\s+INTO\s+messages\b/i.test(sql)) {
          const origRun = stmt.run.bind(stmt);
          stmt.run = ((...params: unknown[]) => {
            insertBatches.push(params.length);
            return origRun(...params);
          }) as typeof stmt.run;
        }
        return stmt;
      }) as typeof db.prepare;
      const newMessageIds = Array.from({ length: total }, (_, i) => ({ id: `f-m-${i}`, clientId: `f-c-${i}` }));
      const result = workerTx(db, {
        name: 'fork.session',
        args: {
          sourceSessionId: 'src',
          targetCreatedAt: 2000,
          newSession: sessionRow('forked-batched', { parentSessionId: 'src', forkedAtMessageId: 'src-c-0' }),
          uuidMap: [],
          newMessageIds,
        },
      });
      expect(result).toEqual({ messageCount: total });
      expect(insertBatches).toHaveLength(Math.ceil(total / 200));
    } finally {
      db.close();
    }
  });

  it('session.agentSwitchFallback atomically clears sdk id and rewrites boundary', async () => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      await client.exec('UPDATE sessions SET sdk_session_id = ? WHERE id = ?', ['stale-sdk', 's1']);
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ['sw', 'sw-client', 's1', 'agent_switch', '{"handoff":"delta"}', 100],
      );
      await client.tx('session.agentSwitchFallback', {
        sessionId: 's1',
        boundaryClientId: 'sw-client',
        boundaryContent: '{"handoff":"full","resumed":false}',
        updatedAt: 500,
      });
      await expect(
        client.queryOne('SELECT sdk_session_id, updated_at FROM sessions WHERE id = ?', ['s1']),
      ).resolves.toEqual({ sdk_session_id: null, updated_at: 500 });
      await expect(
        client.queryOne('SELECT content FROM messages WHERE session_id = ? AND client_id = ?', [
          's1',
          'sw-client',
        ]),
      ).resolves.toEqual({ content: '{"handoff":"full","resumed":false}' });
    });
  });

  it.each([false, true])('moves a restored cloud model and its handoff together (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 's1', { contextTokens: 42_000 });
      await client.exec("UPDATE sessions SET source='desktop', agent_kind='codex', sdk_session_id=?, agent_device_id=?, model=?, provider_id=? WHERE id=?",
        ['native', 'retired', 'model', 'provider', 's1']);
      const route = { from: 'retired', to: 'restored', agentKind: 'codex', model: 'model', providerId: 'provider' } as const;
      const args = {
        sessionId: 's1', markerId: 'move', markerClientId: 'move',
        markerContent: JSON.stringify({ reason: 'native-session-recovery', handoff: 'context', consumed: false }),
        markerCreatedAt: 1000, updatedAt: 1000, expectedSdkSessionId: 'native', expectedClearedAt: null,
        restoredModelRoute: route,
      };
      const read = () => client.queryOne('SELECT agent_device_id, sdk_session_id, context_tokens FROM sessions WHERE id=?', ['s1']);
      for (const stale of [
        { expectedSdkSessionId: 'newer' }, { expectedClearedAt: 1 },
        { restoredModelRoute: { ...route, from: 'other' } }, { restoredModelRoute: { ...route, model: 'other' } },
        { restoredModelRoute: { ...route, providerId: 'other' } }, { restoredModelRoute: { ...route, to: 'share:other' } },
      ]) {
        await expect(client.tx('context.rebuild', { ...args, ...stale })).rejects.toThrow();
      }
      expect(await client.query('SELECT id FROM messages WHERE client_id=?', ['move'])).toEqual([]);
      expect(await read()).toEqual({ agent_device_id: 'retired', sdk_session_id: 'native', context_tokens: 42_000 });
      await client.tx('context.rebuild', args);
      expect(await read()).toEqual({ agent_device_id: 'restored', sdk_session_id: null, context_tokens: 0 });
      expect(await client.queryOne('SELECT content FROM messages WHERE client_id=?', ['move'])).toEqual({ content: args.markerContent });
      await client.exec('UPDATE sessions SET sdk_session_id=?, agent_device_id=? WHERE id=?', ['native', 'retired', 's1']);
      await expect(client.tx('context.rebuild', args)).rejects.toThrow();
      expect(await read()).toMatchObject({ agent_device_id: 'retired', sdk_session_id: 'native' });
    }, { useInlineWorker });
  });

  it.each([false, true])('context recovery commits route and durable handoff atomically (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 's1', { contextTokens: 90_000, contextWindow: 272_000 });
      await client.exec('UPDATE sessions SET sdk_session_id = ?, model = ?, provider_id = ?, effort = ?, fast_mode = ? WHERE id = ?',
        ['source-native', 'codex/gpt-5.6-sol', 'xd', 'high', 1, 's1']);
      const args = {
        sessionId: 's1', markerId: 'recovery', markerClientId: 'recovery',
        markerContent: JSON.stringify({ reason: 'native-session-recovery', handoff: 'KEEP_CONTEXT', consumed: false }),
        markerCreatedAt: 1000, updatedAt: 1000,
        replacementRoute: { expectedSdkSessionId: 'source-native', model: 'gpt-6-astra', providerId: 'openai', effort: 'low', fastMode: false },
      };
      await expect(client.tx('context.rebuild', { ...args, replacementRoute: { ...args.replacementRoute, expectedSdkSessionId: 'stale-native' } })).rejects.toThrow();
      expect(await client.query('SELECT id FROM messages WHERE client_id = ?', ['recovery'])).toEqual([]);
      expect(await client.queryOne('SELECT sdk_session_id, model FROM sessions WHERE id = ?', ['s1'])).toEqual({ sdk_session_id: 'source-native', model: 'codex/gpt-5.6-sol' });
      await client.tx('context.rebuild', args);
      expect(await client.queryOne('SELECT sdk_session_id, model, provider_id, effort, fast_mode, context_tokens FROM sessions WHERE id = ?', ['s1'])).toEqual({
        sdk_session_id: null, model: 'gpt-6-astra', provider_id: 'openai', effort: 'low', fast_mode: 0, context_tokens: 0,
      });
      expect(await client.queryOne('SELECT content FROM messages WHERE client_id = ?', ['recovery'])).toEqual({ content: args.markerContent });
      await client.exec('UPDATE sessions SET sdk_session_id = ?, model = ?, provider_id = ? WHERE id = ?', ['source-native', 'codex/gpt-5.6-sol', 'xd', 's1']);
      await expect(client.tx('context.rebuild', args)).rejects.toThrow();
      expect(await client.queryOne('SELECT sdk_session_id, model, provider_id FROM sessions WHERE id = ?', ['s1'])).toEqual({ sdk_session_id: 'source-native', model: 'codex/gpt-5.6-sol', provider_id: 'xd' });
      await client.tx('context.rebuild', {
        ...args, markerId: 'fixed-effort', markerClientId: 'fixed-effort',
        replacementRoute: { ...args.replacementRoute, effort: null },
      });
      expect(await client.queryOne('SELECT effort, sdk_session_id FROM sessions WHERE id = ?', ['s1'])).toEqual({ effort: 'low', sdk_session_id: null });
    }, { useInlineWorker });
  });

  it.each([false, true])('context.rebuild conditionally replaces only the rejected SDK id (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 's1', { contextTokens: 42_000 });
      await client.exec('UPDATE sessions SET sdk_session_id = ?, model = ?, provider_id = ?, effort = ?, fast_mode = ? WHERE id = ?',
        ['rejected-native', 'current-model', 'current-provider', 'high', 1, 's1']);
      const args = { sessionId: 's1', markerId: 'recovery', markerClientId: 'recovery',
        markerContent: JSON.stringify({ reason: 'native-session-recovery', handoff: 'KEEP_HISTORY', consumed: false }),
        markerCreatedAt: 1000, updatedAt: 1000, expectedSdkSessionId: 'rejected-native', expectedClearedAt: null };
      for (const changed of [{ expectedSdkSessionId: 'stale-native' }, { expectedClearedAt: 123 }]) {
        await expect(client.tx('context.rebuild', { ...args, ...changed })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect(await client.query('SELECT id FROM messages WHERE client_id = ?', ['recovery'])).toEqual([]);
      }
      await client.exec('UPDATE sessions SET status = ? WHERE id = ?', ['deleted', 's1']);
      await expect(client.tx('context.rebuild', args)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await client.exec('UPDATE sessions SET status = ? WHERE id = ?', ['active', 's1']);
      await client.tx('context.rebuild', args);
      expect(await client.queryOne('SELECT sdk_session_id, model, provider_id, effort, fast_mode, context_tokens FROM sessions WHERE id = ?', ['s1'])).toEqual({
        sdk_session_id: null, model: 'current-model', provider_id: 'current-provider', effort: 'high', fast_mode: 1, context_tokens: 0,
      });
      expect(await client.queryOne('SELECT content FROM messages WHERE client_id = ?', ['recovery'])).toEqual({ content: args.markerContent });
      await client.exec('UPDATE sessions SET sdk_session_id = ?, context_tokens = ? WHERE id = ?', ['rejected-native', 42_000, 's1']);
      await expect(client.tx('context.rebuild', args)).rejects.toThrow();
      expect(await client.queryOne('SELECT sdk_session_id, context_tokens FROM sessions WHERE id = ?', ['s1'])).toEqual({ sdk_session_id: 'rejected-native', context_tokens: 42_000 });
    }, { useInlineWorker });
  });

  it.each([false, true])('context.rebuild resets usage and appends markers (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 's1', { contextTokens: 245_000, contextWindow: 500_000 });
      await client.exec(
        'UPDATE sessions SET sdk_session_id = ?, list_preview = ?, list_preview_role = ?, list_message_count = ? WHERE id = ?',
        ['native-a', 'keep me', 'user', 9, 's1'],
      );
      await client.tx('context.rebuild', {
        sessionId: 's1',
        markerId: 'rebuild-1',
        markerClientId: 'rebuild-1',
        markerContent: '{"reason":"context-overflow","sourceAgentKind":"cc"}',
        markerCreatedAt: 1000,
        updatedAt: 1000,
      });
      await client.exec('UPDATE sessions SET sdk_session_id = ? WHERE id = ?', ['native-b', 's1']);
      await client.tx('context.rebuild', {
        sessionId: 's1',
        markerId: 'rebuild-2',
        markerClientId: 'rebuild-2',
        markerContent: '{"reason":"context-overflow","sourceAgentKind":"codex"}',
        markerCreatedAt: 2000,
        updatedAt: 2000,
      });
      await expect(
        client.query<{ id: string; content: string; rewind_at: number | null }>(
          'SELECT id, content, rewind_at FROM messages WHERE session_id = ? AND role = ? ORDER BY created_at',
          ['s1', 'context_rebuild'],
        ),
      ).resolves.toEqual([
        {
          id: 'rebuild-1',
          content: '{"reason":"context-overflow","sourceAgentKind":"cc"}',
          rewind_at: 1000,
        },
        {
          id: 'rebuild-2',
          content: '{"reason":"context-overflow","sourceAgentKind":"codex"}',
          rewind_at: 2000,
        },
      ]);
      await expect(
        client.queryOne(
          'SELECT sdk_session_id, context_tokens, context_window, updated_at, list_preview, list_message_count FROM sessions WHERE id = ?',
          ['s1'],
        ),
      ).resolves.toEqual({
        sdk_session_id: null,
        context_tokens: 0,
        context_window: 500_000,
        updated_at: 2000,
        list_preview: 'keep me',
        list_message_count: null,
      });
    }, { useInlineWorker });
  });

  it.each([false, true])('session.agentSwitchWithBoundary commits the route row and the boundary together (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      await client.exec("UPDATE sessions SET sdk_session_id = 'native-old', agent_device_id = 'old-pc', list_message_count = 2 WHERE id = 's1'");
      const row = { sql: 'update "sessions" set "agent_device_id" = ?, "sdk_session_id" = ? where "sessions"."id" = ?', params: ['mini', null, 's1'] };
      const boundary = { id: 'b1', clientId: 'agent-switch:b1', content: '{"handoff":"SUMMARY","consumed":false}', createdAt: 900 };
      await client.tx('session.agentSwitchWithBoundary', { sessionId: 's1', row, boundary });
      await expect(client.queryOne('SELECT agent_device_id, sdk_session_id, list_message_count FROM sessions WHERE id = ?', ['s1']))
        .resolves.toEqual({ agent_device_id: 'mini', sdk_session_id: null, list_message_count: 3 });
      await expect(client.queryOne('SELECT role, content, created_at FROM messages WHERE client_id = ?', ['agent-switch:b1']))
        .resolves.toEqual({ role: 'agent_switch', content: boundary.content, created_at: 900 });

      await client.exec("UPDATE sessions SET agent_device_id = 'old-pc', sdk_session_id = 'native-old' WHERE id = 's1'");
      await expect(client.tx('session.agentSwitchWithBoundary', { sessionId: 's1', row, boundary: { ...boundary, id: 'b2' } })).rejects.toThrow();
      await expect(client.queryOne('SELECT agent_device_id, sdk_session_id, list_message_count FROM sessions WHERE id = ?', ['s1']))
        .resolves.toEqual({ agent_device_id: 'old-pc', sdk_session_id: 'native-old', list_message_count: 3 });
      await expect(client.query('SELECT id FROM messages WHERE role = ?', ['agent_switch'])).resolves.toEqual([{ id: 'b1' }]);

      for (const foreign of [
        { ...row, params: ['mini', null, 's2'] },
        { sql: 'update "messages" set "content" = ? where "sessions"."id" = ?', params: ['x', 's1'] },
        { sql: 'update "sessions" set "agent_device_id" = ? where 1 = 1 or "sessions"."id" = ?', params: ['mini', 's1'] },
      ]) {
        await expect(client.tx('session.agentSwitchWithBoundary', { sessionId: 's1', row: foreign, boundary: { ...boundary, id: 'b3', clientId: 'agent-switch:b3' } }))
          .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      }
      await expect(client.queryOne('SELECT agent_device_id FROM sessions WHERE id = ?', ['s1'])).resolves.toEqual({ agent_device_id: 'old-pc' });
      await expect(client.query('SELECT id FROM messages WHERE role = ?', ['agent_switch'])).resolves.toEqual([{ id: 'b1' }]);
    }, { useInlineWorker });
  });

  it('session.agentSwitchFallback missing boundary rolls back sdk id clear', async () => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      await client.exec('UPDATE sessions SET sdk_session_id = ? WHERE id = ?', ['stale-sdk', 's1']);
      await expect(
        client.tx('session.agentSwitchFallback', {
          sessionId: 's1',
          boundaryClientId: 'missing',
          boundaryContent: '{}',
          updatedAt: 500,
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        client.queryOne('SELECT sdk_session_id FROM sessions WHERE id = ?', ['s1']),
      ).resolves.toEqual({ sdk_session_id: 'stale-sdk' });
    });
  });

  it.each([false, true])(
    'message.delete scrubs the selected AI round and parentless Subagents across providers atomically (inline=%s)',
    async (useInlineWorker) => {
      await withClient(async (client) => {
      await seedSession(client, 's1');
      await client.exec('UPDATE sessions SET sdk_session_id = ? WHERE id = ?', [
        'old-native',
        's1',
      ]);
      for (const [id, role, createdAt] of [
        ['before', 'user', 100],
        ['target', 'assistant', 200],
        ['thinking', 'thinking', 225],
        ['auto-resume', 'user', 250],
        ['tool', 'tool_result', 275],
        ['after', 'user', 300],
      ] as const) {
        await client.exec(
          'INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [id, id, 's1', role, JSON.stringify(id), createdAt, id === 'auto-resume' ? '{"autoResume":true}' : null],
        );
      }
      for (const id of ['target', 'thinking', 'after']) {
        await client.exec("INSERT INTO mcp_app_view_states VALUES (?, 's1', 'fixture', 'revision', NULL, '{}', 2)", [id]);
      }
      const job = await client.exec(
        "INSERT INTO embedding_jobs (source, source_id, model_id, vec_table, scheduled_at) VALUES ('chat', ?, 'test', 'chat_vec', 0)",
        ['target'],
      );
      await client.exec('INSERT INTO chat_vec (rowid, embedding) VALUES (?, ?)', [
        job.lastInsertRowid,
        Buffer.from([1, 2, 3]),
      ]);
      await client.exec('UPDATE messages SET tool_use_id = ? WHERE id = ?', [
        'spawn-tool',
        'tool',
      ]);
      await client.exec(
        `INSERT INTO subagent_runs
          (id, session_id, provider, logical_agent_id, parent_tool_use_id, title, description, summary, activity, started_at, updated_at)
         VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'linked',
          's1',
          'pi',
          'linked-task',
          'spawn-tool',
          'linked title',
          'linked prompt',
          'linked result',
          '[{"sequence":1,"summary":"linked activity"}]',
          50,
          60,
          'parentless-claude',
          's1',
          'claude-code',
          'claude-task',
          null,
          'claude title',
          'claude prompt',
          'claude result',
          '[{"sequence":1,"summary":"claude activity"}]',
          210,
          220,
          'next-claude',
          's1',
          'claude-code',
          'next-task',
          null,
          'next title',
          'next prompt',
          'next result',
          '[{"sequence":1,"summary":"next activity"}]',
          300,
          310,
          'parentless-codex',
          's1',
          'codex',
          'codex-task',
          null,
          'codex title',
          'codex prompt',
          'codex result',
          '[{"sequence":1,"summary":"codex activity"}]',
          220,
          230,
          'parentless-pi',
          's1',
          'pi',
          'pi-task',
          null,
          'pi title',
          'pi prompt',
          'pi result',
          '[{"sequence":1,"summary":"pi activity"}]',
          230,
          240,
        ],
      );

      await client.exec(`INSERT INTO subagent_transcript_entries (run_id, event_id, revision, entry)
        SELECT id, 'entry', 1, 'private output' FROM subagent_runs`);
      await client.exec("UPDATE sessions SET im_channel = '' WHERE id = 's1'");

      await expect(
        client.tx('message.delete', {
          sessionId: 's1',
          clientIds: ['target', 'thinking', 'auto-resume', 'tool'],
          subagentTurnWindow: {
            startedAtInclusive: 100,
            startedAtExclusive: 300,
          },
          contextMarker: {
            id: 'ctx-id',
            clientId: 'ctx-client',
            content: '{"handoff":"before + after","consumed":false}',
            createdAt: 400,
          },
          updatedAt: 500,
        }),
      ).resolves.toEqual({
        messages: [
          { messageId: 'target', clientId: 'target' },
          { messageId: 'thinking', clientId: 'thinking' },
          { messageId: 'auto-resume', clientId: 'auto-resume' },
          { messageId: 'tool', clientId: 'tool' },
        ],
        subagentRunIds: ['linked', 'parentless-claude', 'parentless-codex', 'parentless-pi'],
      });
      expect(await client.query('SELECT run_id FROM subagent_transcript_entries')).toEqual([{ run_id: 'next-claude' }]);
      expect(await client.query('SELECT message_id FROM mcp_app_view_states')).toEqual([{ message_id: 'after' }]);
      await expect(client.queryOne('SELECT im_channel FROM sessions WHERE id = ?', ['s1'])).resolves.toEqual({ im_channel: null });

      const outputEvidence = (messageId: string, tool: string | null = null) => JSON.stringify({
        deleteEvidence: 1, messageId, head: false, round: 'before', tool,
      });
      await expect(
        client.query<{
          id: string;
          role: string;
          content: string;
          agent_meta: string | null;
          rewind_at: number | null;
        }>(
          'SELECT id, role, content, agent_meta, rewind_at FROM messages WHERE session_id = ? ORDER BY created_at',
          ['s1'],
        ),
      ).resolves.toEqual([
        { id: 'before', role: 'user', content: '"before"', agent_meta: null, rewind_at: null },
        {
          id: 'target',
          role: 'message_tombstone',
          content: 'null',
          agent_meta: outputEvidence('target'),
          rewind_at: 500,
        },
        {
          id: 'thinking',
          role: 'message_tombstone',
          content: 'null',
          agent_meta: outputEvidence('thinking'),
          rewind_at: 500,
        },
        {
          id: 'auto-resume',
          role: 'message_tombstone',
          content: 'null',
          agent_meta: outputEvidence('auto-resume'),
          rewind_at: 500,
        },
        {
          id: 'tool',
          role: 'message_tombstone',
          content: 'null',
          agent_meta: outputEvidence('tool', createHash('sha256').update('spawn-tool').digest('hex')),
          rewind_at: 500,
        },
        { id: 'after', role: 'user', content: '"after"', agent_meta: null, rewind_at: null },
        {
          id: 'ctx-id',
          role: 'context_rebuild',
          content: '{"handoff":"before + after","consumed":false}',
          agent_meta: null,
          rewind_at: 400,
        },
      ]);
      await expect(
        client.queryOne('SELECT sdk_session_id, updated_at FROM sessions WHERE id = ?', ['s1']),
      ).resolves.toEqual({ sdk_session_id: null, updated_at: 500 });
      await expect(
        client.query('SELECT rowid FROM embedding_jobs WHERE source_id = ?', ['target']),
      ).resolves.toEqual([]);
      await expect(client.query('SELECT rowid FROM chat_vec')).resolves.toEqual([]);
      await expect(
        client.query(
          'SELECT id, title, description, summary, activity, deleted_at FROM subagent_runs ORDER BY id',
        ),
      ).resolves.toEqual([
        {
          id: 'linked',
          title: null,
          description: null,
          summary: null,
          activity: '[]',
          deleted_at: 500,
        },
        {
          id: 'next-claude',
          title: 'next title',
          description: 'next prompt',
          summary: 'next result',
          activity: '[{"sequence":1,"summary":"next activity"}]',
          deleted_at: null,
        },
        {
          id: 'parentless-claude',
          title: null,
          description: null,
          summary: null,
          activity: '[]',
          deleted_at: 500,
        },
        {
          id: 'parentless-codex',
          title: null,
          description: null,
          summary: null,
          activity: '[]',
          deleted_at: 500,
        },
        {
          id: 'parentless-pi',
          title: null,
          description: null,
          summary: null,
          activity: '[]',
          deleted_at: 500,
        },
      ]);
      }, { useInlineWorker });
    },
  );

  for (const inline of [false, true]) {
    for (const scenario of ['consecutive', 'embedded', 'legacy', 'forward', 'reverse']) {
      it(`Host deletion round evidence: ${scenario}, inline=${inline}`, async () => {
        await withClient(async (initial, reopen) => {
          let client = initial;
          await seedSession(client, 's1');
          const repeated = scenario === 'forward' || scenario === 'reverse';
          for (const id of ['U1', 'A1', 'U2', 'A2', 'U3']) {
            const assistant = id.startsWith('A');
            const tool = assistant ? (repeated ? 'reused' : id) : null;
            await client.exec(
              'INSERT INTO messages(id,client_id,session_id,role,content,tool_use_id,created_at) VALUES (?,?,?,?,?,?,?)',
              [id, id, 's1', assistant ? 'assistant' : 'user', JSON.stringify('原文' + id), tool, 100],
            );
            if (!assistant) continue;
            await client.exec(`INSERT INTO subagent_runs
              (id, session_id, provider, logical_agent_id, parent_tool_use_id, started_at, updated_at)
              VALUES (?, 's1', 'pi', ?, ?, 100, 100)`, [id, id, tool]);
            await client.exec("INSERT INTO subagent_transcript_entries(run_id,event_id,revision,entry) VALUES (?, 'event', 1, ?)", [id, '记录' + id]);
            await client.exec("INSERT INTO mcp_app_view_states VALUES (?, 's1', 'server', 'v', NULL, '{}', 2)", [id]);
          }
          const snapshot = (id: string) => Promise.all([
            client.query('SELECT * FROM messages WHERE id = ?', [id]),
            client.query('SELECT * FROM mcp_app_view_states WHERE message_id = ?', [id]),
            client.query('SELECT * FROM subagent_runs WHERE id = ?', [id]),
            client.query('SELECT * FROM subagent_transcript_entries WHERE run_id = ?', [id]),
          ]);
          const prev = await snapshot('A1');
          const next = await snapshot('A2');
          const erase = async (id: string) => {
            const target = await client.tx('message.deleteTarget', { sessionId: 's1', clientId: id });
            expect(target?.deletedClientIds).toEqual([id]);
            return client.tx('message.delete', { sessionId: 's1', requestedClientId: id,
              clientIds: target!.deletedClientIds, updatedAt: 500,
              contextMarker: { id: 'ctx', clientId: 'ctx', content: '{}', createdAt: 500 } });
          };
          if (repeated) {
            const ids = scenario === 'forward' ? ['A1', 'A2'] : ['A2', 'A1'];
            for (const [index, id] of ids.entries()) {
              if (index) client = await reopen();
              expect((await erase(id)).subagentRunIds).toEqual([]);
              expect((await snapshot('A1')).slice(2)).toEqual(prev.slice(2));
              expect((await snapshot('A2')).slice(2)).toEqual(next.slice(2));
            }
          } else {
            if (scenario === 'embedded') {
              await client.tx('message.delete', {
                sessionId: 's1', clientIds: ['U2'], updatedAt: 400,
                contextMarker: { id: 'embedded-context', clientId: 'embedded-context', content: '{}', createdAt: 400 },
              });
              client = await reopen();
              expect(await snapshot('A2')).toEqual(next);
              expect(await client.query('SELECT role, content, agent_meta FROM messages WHERE id = ?', ['U2']))
                .toEqual([{ role: 'message_tombstone', content: 'null', agent_meta: JSON.stringify({
                  deleteEvidence: 1, messageId: 'U2', head: true, round: 'U2', tool: null,
                }) }]);
            } else {
              await erase('U2');
            }
            if (scenario === 'legacy') {
              await client.exec("UPDATE messages SET agent_meta = NULL WHERE id = 'U2'");
              await expect(client.tx('message.deleteTarget', { sessionId: 's1', clientId: 'A2' }))
                .rejects.toThrow();
              expect(await snapshot('A2')).toEqual(next);
            } else {
              expect((await erase('A2')).subagentRunIds).toEqual(['A2']);
            }
            expect(await snapshot('A1')).toEqual(prev);
          }
        }, { useInlineWorker: inline });
      });
    }
  }

  for (const inline of [false, true]) {
    const addRun = async (client: DbClient, id: string, parentToolUseId: string | null, startedAt: number) => {
      await client.exec(
        `INSERT INTO subagent_runs
          (id, session_id, provider, logical_agent_id, parent_tool_use_id, title, description, summary, activity, started_at, updated_at)
         VALUES (?, 's1', 'pi', ?, ?, ?, ?, ?, '[{"sequence":1,"summary":"activity"}]', ?, ?)`,
        [id, 'logical-' + id, parentToolUseId, id + ' title', id + ' prompt', id + ' result', startedAt, startedAt + 10],
      );
      await client.exec(
        "INSERT INTO subagent_transcript_entries (run_id, event_id, revision, entry) VALUES (?, 'entry', 1, 'private output')",
        [id],
      );
    };
    const seedMessages = async (client: DbClient, rows: Array<[string, string, number, string | null, string | null]>) => {
      for (const [id, role, createdAt, toolUseId, agentMeta] of rows) {
        await client.exec(
          'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, created_at, agent_meta, rewind_at) VALUES (?,?,?,?,?,?,?,?,?)',
          [id, id, 's1', role, role === 'message_tombstone' ? 'null' : JSON.stringify('text-' + id), toolUseId, createdAt, agentMeta, role === 'message_tombstone' ? createdAt + 10 : null],
        );
      }
    };
    const eraseScoped = (client: DbClient, id: string) => client.tx('message.delete', {
      sessionId: 's1', requestedClientId: id, clientIds: [id], updatedAt: 900,
      contextMarker: { id: 'ctx', clientId: 'ctx', content: '{}', createdAt: 900 },
    });
    const runState = (client: DbClient) => client.query<{
      id: string; title: string | null; description: string | null; summary: string | null; deleted_at: number | null;
    }>('SELECT id, title, description, summary, deleted_at FROM subagent_runs ORDER BY id');

    it(`Host deletion scrubs target round Subagents after an earlier invalid tombstone, inline=${inline}`, async () => {
      await withClient(async (client) => {
        await seedSession(client, 's1');
        await seedMessages(client, [
          ['U1', 'user', 100, null, null],
          ['A1', 'assistant', 200, null, null],
          ['legacy', 'message_tombstone', 300, null, null],
          ['U2', 'user', 400, null, null],
          ['A2', 'assistant', 500, 'spawn-tool', null],
          ['U3', 'user', 600, null, null],
          ['A3', 'assistant', 700, 'next-tool', null],
        ]);
        for (const [id, parent, startedAt] of [
          ['target-linked', 'spawn-tool', 500],
          ['target-parentless-at-head', null, 400],
          ['target-parentless-mid', null, 550],
          ['earlier-parentless', null, 350],
          ['next-parentless-at-head', null, 600],
          ['next-linked', 'next-tool', 700],
        ] as const) await addRun(client, id, parent, startedAt);

        const target = await client.tx('message.deleteTarget', { sessionId: 's1', clientId: 'A2' });
        expect(target?.deletedClientIds).toEqual(['A2']);
        await expect(eraseScoped(client, 'A2')).resolves.toMatchObject({
          subagentRunIds: ['target-linked', 'target-parentless-at-head', 'target-parentless-mid'],
        });
        expect(await runState(client)).toEqual([
          { id: 'earlier-parentless', title: 'earlier-parentless title', description: 'earlier-parentless prompt', summary: 'earlier-parentless result', deleted_at: null },
          { id: 'next-linked', title: 'next-linked title', description: 'next-linked prompt', summary: 'next-linked result', deleted_at: null },
          { id: 'next-parentless-at-head', title: 'next-parentless-at-head title', description: 'next-parentless-at-head prompt', summary: 'next-parentless-at-head result', deleted_at: null },
          { id: 'target-linked', title: null, description: null, summary: null, deleted_at: 900 },
          { id: 'target-parentless-at-head', title: null, description: null, summary: null, deleted_at: 900 },
          { id: 'target-parentless-mid', title: null, description: null, summary: null, deleted_at: 900 },
        ]);
        expect(await client.query('SELECT run_id FROM subagent_transcript_entries ORDER BY run_id')).toEqual([
          { run_id: 'earlier-parentless' },
          { run_id: 'next-linked' },
          { run_id: 'next-parentless-at-head' },
        ]);
      }, { useInlineWorker: inline });
    });

    it(`Host deletion ignores an invalid tombstone in a later round, inline=${inline}`, async () => {
      await withClient(async (client) => {
        await seedSession(client, 's1');
        await seedMessages(client, [
          ['U1', 'user', 100, null, null],
          ['A1', 'assistant', 200, null, null],
          ['U2', 'user', 300, null, null],
          ['A2', 'assistant', 400, 'spawn-tool', null],
          ['U3', 'user', 500, null, null],
          ['broken', 'message_tombstone', 550, null, null],
          ['A3', 'assistant', 600, null, null],
        ]);
        await addRun(client, 'target-linked', 'spawn-tool', 400);
        await addRun(client, 'target-parentless', null, 450);
        await addRun(client, 'earlier-linked', 'old-tool', 150);

        await expect(eraseScoped(client, 'A2')).resolves.toMatchObject({
          subagentRunIds: ['target-linked', 'target-parentless'],
        });
        expect(await runState(client)).toEqual([
          { id: 'earlier-linked', title: 'earlier-linked title', description: 'earlier-linked prompt', summary: 'earlier-linked result', deleted_at: null },
          { id: 'target-linked', title: null, description: null, summary: null, deleted_at: 900 },
          { id: 'target-parentless', title: null, description: null, summary: null, deleted_at: 900 },
        ]);
      }, { useInlineWorker: inline });
    });

    it(`Host deletion refuses and leaves Subagents untouched when the target round boundary is broken, inline=${inline}`, async () => {
      await withClient(async (client) => {
        await seedSession(client, 's1');
        await seedMessages(client, [
          ['U1', 'user', 100, null, null],
          ['A1', 'assistant', 200, null, null],
          ['U2', 'user', 300, null, null],
          ['broken', 'message_tombstone', 350, null, null],
          ['A2', 'assistant', 400, 'spawn-tool', null],
          ['U3', 'user', 500, null, null],
        ]);
        await addRun(client, 'target-linked', 'spawn-tool', 400);
        await addRun(client, 'target-parentless', null, 450);

        await expect(client.tx('message.deleteTarget', { sessionId: 's1', clientId: 'A2' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        await expect(eraseScoped(client, 'A2')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect(await runState(client)).toEqual([
          { id: 'target-linked', title: 'target-linked title', description: 'target-linked prompt', summary: 'target-linked result', deleted_at: null },
          { id: 'target-parentless', title: 'target-parentless title', description: 'target-parentless prompt', summary: 'target-parentless result', deleted_at: null },
        ]);
        expect(await client.query('SELECT run_id FROM subagent_transcript_entries ORDER BY run_id')).toEqual([
          { run_id: 'target-linked' },
          { run_id: 'target-parentless' },
        ]);
      }, { useInlineWorker: inline });
    });

    it(`Host deletion keeps reused tool ids ambiguous while scrubbing parentless runs in the proven round, inline=${inline}`, async () => {
      await withClient(async (client) => {
        await seedSession(client, 's1');
        await seedMessages(client, [
          ['U1', 'user', 100, null, null],
          ['A1', 'assistant', 200, 'reused', null],
          ['U2', 'user', 300, null, null],
          ['A2', 'assistant', 400, 'reused', null],
          ['U3', 'user', 500, null, null],
        ]);
        for (const [id, parent, startedAt] of [
          ['first-linked', 'reused', 200],
          ['target-linked-ambiguous', 'reused', 400],
          ['target-parentless', null, 450],
          ['next-parentless', null, 550],
        ] as const) await addRun(client, id, parent, startedAt);

        await expect(eraseScoped(client, 'A2')).resolves.toMatchObject({ subagentRunIds: ['target-parentless'] });
        expect(await runState(client)).toEqual([
          { id: 'first-linked', title: 'first-linked title', description: 'first-linked prompt', summary: 'first-linked result', deleted_at: null },
          { id: 'next-parentless', title: 'next-parentless title', description: 'next-parentless prompt', summary: 'next-parentless result', deleted_at: null },
          { id: 'target-linked-ambiguous', title: 'target-linked-ambiguous title', description: 'target-linked-ambiguous prompt', summary: 'target-linked-ambiguous result', deleted_at: null },
          { id: 'target-parentless', title: null, description: null, summary: null, deleted_at: 900 },
        ]);
      }, { useInlineWorker: inline });
    });
  }

  it('message.delete rejects non-deletable rows without clearing the sdk binding', async () => {
    await withClient(async (client) => {
      await seedSession(client, 's1');
      await client.exec('UPDATE sessions SET sdk_session_id = ? WHERE id = ?', [
        'old-native',
        's1',
      ]);
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ['switch', 'switch', 's1', 'agent_switch', '{}', 100],
      );
      await expect(
        client.tx('message.delete', {
          sessionId: 's1',
          clientIds: ['switch'],
          contextMarker: {
            id: 'ctx-id',
            clientId: 'ctx-client',
            content: '{"handoff":"empty","consumed":false}',
            createdAt: 400,
          },
          updatedAt: 500,
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        client.queryOne('SELECT sdk_session_id FROM sessions WHERE id = ?', ['s1']),
      ).resolves.toEqual({ sdk_session_id: 'old-native' });
    });
  });

  it('im.replaceBinding atomically replaces the target owner and the identity old target', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'desktop-target');
      await seedSession(client, 'discord-old-target');
      await client.exec(
        `INSERT INTO im_bindings (
          channel, bot_context_id, user_id, scope_key, target_session_id,
          attached_at, attached_via_card_message_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)`,
        [
          'feishu',
          'feishu-bot',
          'ou_old',
          '',
          'desktop-target',
          100,
          'feishu-card',
          'discord',
          'discord-bot',
          '123456',
          '',
          'discord-old-target',
          150,
          'discord-old-card',
        ],
      );

      await client.tx('im.replaceBinding', {
        channel: 'discord',
        botContextId: 'discord-bot',
        userId: '123456',
        scopeKey: '',
        targetSessionId: 'desktop-target',
        attachedAt: 200,
        attachedViaCardMessageId: 'discord-card',
      });

      await expect(
        client.query(
          `SELECT channel, bot_context_id, user_id, scope_key, target_session_id,
                  attached_at, attached_via_card_message_id
           FROM im_bindings`,
        ),
      ).resolves.toEqual([
        {
          channel: 'discord',
          bot_context_id: 'discord-bot',
          user_id: '123456',
          scope_key: '',
          target_session_id: 'desktop-target',
          attached_at: 200,
          attached_via_card_message_id: 'discord-card',
        },
      ]);
    });
  });

  it('im.replaceBinding restores the previous owner when the new insert fails', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'desktop-target');
      await client.exec(
        `INSERT INTO im_bindings (
          channel, bot_context_id, user_id, scope_key, target_session_id,
          attached_at, attached_via_card_message_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['feishu', 'feishu-bot', 'ou_old', '', 'desktop-target', 100, 'feishu-card'],
      );
      await client.exec(
        `CREATE TRIGGER reject_discord_binding
         BEFORE INSERT ON im_bindings
         WHEN NEW.channel = 'discord'
         BEGIN
           SELECT RAISE(ABORT, 'simulated binding insert failure');
         END`,
      );

      await expect(
        client.tx('im.replaceBinding', {
          channel: 'discord',
          botContextId: 'discord-bot',
          userId: '123456',
          scopeKey: '',
          targetSessionId: 'desktop-target',
          attachedAt: 200,
          attachedViaCardMessageId: 'discord-card',
        }),
      ).rejects.toThrow('simulated binding insert failure');

      await expect(
        client.query(
          `SELECT channel, bot_context_id, user_id, scope_key, target_session_id,
                  attached_at, attached_via_card_message_id
           FROM im_bindings`,
        ),
      ).resolves.toEqual([
        {
          channel: 'feishu',
          bot_context_id: 'feishu-bot',
          user_id: 'ou_old',
          scope_key: '',
          target_session_id: 'desktop-target',
          attached_at: 100,
          attached_via_card_message_id: 'feishu-card',
        },
      ]);
    });
  });

  it('im.rotateSession atomically inserts the new route and retires the previous task', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'telegram-old');
      await client.exec(
        `UPDATE sessions
         SET source = 'telegram', im_bot_context_id = 'bot', im_user_id = 'user'
         WHERE id = 'telegram-old'`,
      );
      await client.exec(
        `INSERT INTO im_bindings (
           channel, bot_context_id, user_id, scope_key, target_session_id, attached_at
         ) VALUES ('telegram', 'bot', 'user', '', 'telegram-old', 100)`,
      );
      await client.exec(
        `INSERT INTO shared_task_events (
           shared_task_id, session_id, revision, kind, terminal, recorded_at
         ) VALUES ('shared-old', 'telegram-old', 1, 'authority', 0, 400)`,
      );

      const result = await client.tx('im.rotateSession', {
        previousSessionId: 'telegram-old',
        detachBinding: {
          channel: 'telegram',
          botContextId: 'bot',
          userId: 'user',
          scopeKey: '',
          targetSessionId: 'telegram-old',
        },
        session: {
          id: 'telegram-new',
          title: 'TG · New',
          workingDir: '/repo',
          workspaceKind: 'project',
          model: 'grok-4.6',
          effort: 'high',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          agentKind: 'pi',
          providerId: 'xai',
          agentDeviceId: 'share:owner',
          imDefaultRoute: 'default-route-record',
          source: 'telegram',
          imBotContextId: 'bot',
          imUserId: 'user',
        },
        now: 500,
      });

      expect(result).toEqual({ previousStatus: 'active' });
      await expect(client.query("SELECT agent_device_id FROM sessions WHERE id = 'telegram-new'"))
        .resolves.toEqual([{ agent_device_id: 'share:owner' }]);
      await expect(
        client.query(
          `SELECT id, status, im_bot_context_id, im_user_id, im_default_route
           FROM sessions WHERE id IN ('telegram-old', 'telegram-new') ORDER BY id`,
        ),
      ).resolves.toEqual([
        {
          id: 'telegram-new',
          status: 'active',
          im_bot_context_id: 'bot',
          im_user_id: 'user',
          im_default_route: 'default-route-record',
        },
        {
          id: 'telegram-old',
          status: 'archived',
          im_bot_context_id: null,
          im_user_id: null,
          im_default_route: null,
        },
      ]);
      await expect(client.query('SELECT * FROM im_bindings')).resolves.toEqual([]);
      await expect(
        client.query(
          `SELECT shared_task_id, session_id, revision, kind, terminal, recorded_at
             FROM shared_task_events ORDER BY id`,
        ),
      ).resolves.toEqual([
        {
          shared_task_id: 'shared-old',
          session_id: 'telegram-old',
          revision: 1,
          kind: 'authority',
          terminal: 0,
          recorded_at: 400,
        },
        {
          shared_task_id: 'shared-old',
          session_id: 'telegram-old',
          revision: 0,
          kind: 'local-close',
          terminal: 1,
          recorded_at: 500,
        },
      ]);
    });
  });

  it('im.rotateSession never revives a concurrently deleted previous task', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'telegram-deleted');
      await client.exec(
        `UPDATE sessions
         SET status = 'deleted', source = 'telegram',
             im_bot_context_id = 'bot', im_user_id = 'user'
         WHERE id = 'telegram-deleted'`,
      );

      const result = await client.tx('im.rotateSession', {
        previousSessionId: 'telegram-deleted',
        detachBinding: null,
        session: {
          id: 'telegram-after-delete',
          title: 'TG · New',
          workingDir: '/repo',
          workspaceKind: 'project',
          model: 'grok-4.6',
          effort: 'high',
          permissionMode: 'bypassPermissions',
          fastMode: false,
          agentKind: 'pi',
          providerId: 'xai',
          source: 'telegram',
          imBotContextId: 'bot',
          imUserId: 'user',
        },
        now: 600,
      });

      expect(result).toEqual({ previousStatus: 'deleted' });
      await expect(
        client.queryOne('SELECT status FROM sessions WHERE id = ?', ['telegram-deleted']),
      ).resolves.toEqual({ status: 'deleted' });
    });
  });

  it('im.rotateSession supports Feishu routing columns and retires the previous Feishu task', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'feishu-old');
      await client.exec(
        `UPDATE sessions
         SET source = 'feishu', feishu_bot_app_id = 'cli_app', feishu_open_id = 'ou_owner'
         WHERE id = 'feishu-old'`,
      );

      const result = await client.tx('im.rotateSession', {
        previousSessionId: 'feishu-old',
        detachBinding: null,
        session: {
          id: 'feishu-new',
          title: '[飞书·DM] owner',
          workingDir: '/tmp/feishu',
          workspaceKind: 'dialogue',
          model: 'claude-opus-4-8',
          effort: 'high',
          permissionMode: 'auto',
          fastMode: false,
          agentKind: 'cc',
          providerId: null,
          source: 'feishu',
          feishuBotAppId: 'cli_app',
          feishuOpenId: 'ou_owner',
        },
        now: 700,
      });

      expect(result).toEqual({ previousStatus: 'active' });
      await expect(
        client.query(
          `SELECT id, status, feishu_bot_app_id, feishu_open_id
           FROM sessions WHERE id IN ('feishu-old', 'feishu-new') ORDER BY id`,
        ),
      ).resolves.toEqual([
        {
          id: 'feishu-new',
          status: 'active',
          feishu_bot_app_id: 'cli_app',
          feishu_open_id: 'ou_owner',
        },
        {
          id: 'feishu-old',
          status: 'archived',
          feishu_bot_app_id: null,
          feishu_open_id: null,
        },
      ]);
    });
  });

  it('im.deleteBindings rolls back every startup cleanup when a later delete fails', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'desktop-target');
      await client.exec(
        `INSERT INTO im_bindings (
          channel, bot_context_id, user_id, scope_key, target_session_id,
          attached_at, attached_via_card_message_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)`,
        [
          'feishu',
          'feishu-bot',
          'ou_old',
          '',
          'desktop-target',
          100,
          'feishu-card',
          'discord',
          'discord-bot',
          '123456',
          '',
          'desktop-target',
          150,
          'discord-card',
        ],
      );
      await client.exec(
        `CREATE TRIGGER reject_discord_binding_delete
         BEFORE DELETE ON im_bindings
         WHEN OLD.channel = 'discord'
         BEGIN
           SELECT RAISE(ABORT, 'simulated binding delete failure');
         END`,
      );

      await expect(
        client.tx('im.deleteBindings', {
          identities: [
            {
              channel: 'feishu',
              botContextId: 'feishu-bot',
              userId: 'ou_old',
              scopeKey: '',
            },
            {
              channel: 'discord',
              botContextId: 'discord-bot',
              userId: '123456',
              scopeKey: '',
            },
          ],
        }),
      ).rejects.toThrow('simulated binding delete failure');

      await expect(
        client.query(
          `SELECT channel, bot_context_id, user_id, scope_key, target_session_id,
                  attached_at, attached_via_card_message_id
           FROM im_bindings
           ORDER BY attached_at`,
        ),
      ).resolves.toEqual([
        {
          channel: 'feishu',
          bot_context_id: 'feishu-bot',
          user_id: 'ou_old',
          scope_key: '',
          target_session_id: 'desktop-target',
          attached_at: 100,
          attached_via_card_message_id: 'feishu-card',
        },
        {
          channel: 'discord',
          bot_context_id: 'discord-bot',
          user_id: '123456',
          scope_key: '',
          target_session_id: 'desktop-target',
          attached_at: 150,
          attached_via_card_message_id: 'discord-card',
        },
      ]);
    });
  });

  it('embedding.markDone marks jobs done without writing vectors', async () => {
    await withClient(async (client) => {
      const rowid = await insertJob(client, { sourceId: 'm1' });
      await client.tx('embedding.markDone', { rowids: [rowid] });
      await expect(
        client.queryOne('SELECT status, last_error FROM embedding_jobs WHERE rowid = ?', [rowid]),
      ).resolves.toEqual({
        status: 'done',
        last_error: null,
      });
    });
  });

  it('embedding.commit writes Float32Array blobs and marks jobs done', async () => {
    await withClient(async (client) => {
      const rowid = await insertJob(client, { sourceId: 'm1' });
      const embedding = new Float32Array([1, 2, 3, 4]);
      await client.tx('embedding.commit', { items: [{ rowid, vecTable: 'chat_vec', embedding }] }, [
        embedding.buffer,
      ]);

      await expect(
        client.queryOne('SELECT status FROM embedding_jobs WHERE rowid = ?', [rowid]),
      ).resolves.toEqual({
        status: 'done',
      });
      await expect(
        client.queryOne('SELECT rowid, length(embedding) AS len FROM chat_vec'),
      ).resolves.toEqual({
        rowid,
        len: 16,
      });
      expect(embedding.buffer.byteLength).toBe(0);
    });
  });

  it('embedding.commit does not restore a vector after its job was deleted', async () => {
    await withClient(async (client) => {
      const rowid = await insertJob(client, { sourceId: 'deleted-message' });
      await client.exec('INSERT INTO chat_vec (rowid, embedding) VALUES (?, ?)', [
        rowid,
        Buffer.from([1, 2, 3, 4]),
      ]);
      await client.exec('DELETE FROM embedding_jobs WHERE rowid = ?', [rowid]);

      const lateEmbedding = new Float32Array([9, 9, 9, 9]);
      await client.tx(
        'embedding.commit',
        { items: [{ rowid, vecTable: 'chat_vec', embedding: lateEmbedding }] },
        [lateEmbedding.buffer],
      );

      await expect(client.query('SELECT rowid FROM chat_vec')).resolves.toEqual([]);
    });
  });

  it('embedding.commit replaces existing vec row on retry without UNIQUE conflict', async () => {
    await withClient(async (client) => {
      const rowid = await insertJob(client, { sourceId: 'm1' });
      const first = new Float32Array([1, 2, 3, 4]);
      await client.tx(
        'embedding.commit',
        { items: [{ rowid, vecTable: 'chat_vec', embedding: first }] },
        [first.buffer],
      );

      await client.exec(`UPDATE embedding_jobs SET status = 'pending' WHERE rowid = ?`, [rowid]);
      const second = new Float32Array([9, 9, 9, 9, 9, 9, 9, 9]);
      await client.tx(
        'embedding.commit',
        { items: [{ rowid, vecTable: 'chat_vec', embedding: second }] },
        [second.buffer],
      );

      await expect(
        client.queryOne('SELECT status FROM embedding_jobs WHERE rowid = ?', [rowid]),
      ).resolves.toEqual({
        status: 'done',
      });
      await expect(
        client.queryOne('SELECT COUNT(*) AS n FROM chat_vec WHERE rowid = ?', [rowid]),
      ).resolves.toEqual({
        n: 1,
      });
      await expect(
        client.queryOne('SELECT rowid, length(embedding) AS len FROM chat_vec'),
      ).resolves.toEqual({
        rowid,
        len: 32,
      });
    });
  });

  it('embedding.recordFailures reschedules retries and marks exhausted jobs failed', async () => {
    await withClient(async (client) => {
      const retryRowid = await insertJob(client, { sourceId: 'retry', attempts: 0 });
      const failRowid = await insertJob(client, { sourceId: 'fail', attempts: 4 });
      const result = await client.tx('embedding.recordFailures', {
        jobs: [
          { rowid: retryRowid, attempts: 0 },
          { rowid: failRowid, attempts: 4 },
        ],
        errMsg: 'boom',
        now: 10_000,
      });

      expect(result).toEqual({ failCount: 1 });
      await expect(
        client.query(
          'SELECT rowid, status, attempts, scheduled_at FROM embedding_jobs ORDER BY rowid',
        ),
      ).resolves.toEqual([
        { rowid: retryRowid, status: 'pending', attempts: 1, scheduled_at: 11_000 },
        { rowid: failRowid, status: 'failed', attempts: 5, scheduled_at: 0 },
      ]);
    });
  });

  it('embedding.recordFailures terminal=true 整批直接进 failed,不消耗退避尝试 (#3416)', async () => {
    await withClient(async (client) => {
      const freshRowid = await insertJob(client, { sourceId: 'fresh', attempts: 0 });
      const result = await client.tx('embedding.recordFailures', {
        jobs: [{ rowid: freshRowid, attempts: 0 }],
        errMsg: '[INVALID_MODEL] Invalid model name',
        now: 10_000,
        terminal: true,
      });

      expect(result).toEqual({ failCount: 1 });
      await expect(
        client.query('SELECT rowid, status, attempts FROM embedding_jobs ORDER BY rowid'),
      ).resolves.toEqual([{ rowid: freshRowid, status: 'failed', attempts: 1 }]);
    });
  });

  it('embedding.enqueue inserts only new natural-key jobs', async () => {
    await withClient(async (client) => {
      const result = await client.tx('embedding.enqueue', {
        source: 'chat',
        now: 123,
        items: [
          { sourceId: 'm1', modelId: 'voyage', vecTable: 'chat_vec' },
          { sourceId: 'm1', modelId: 'voyage', vecTable: 'chat_vec' },
          { sourceId: 'm2', chunkIndex: 1, modelId: 'voyage', vecTable: 'chat_vec' },
        ],
      });

      expect(result).toEqual({ inserted: 2, skipped: 1 });
      await expect(
        client.query(
          'SELECT source_id, chunk_index, scheduled_at FROM embedding_jobs ORDER BY rowid',
        ),
      ).resolves.toEqual([
        { source_id: 'm1', chunk_index: 0, scheduled_at: 123 },
        { source_id: 'm2', chunk_index: 1, scheduled_at: 123 },
      ]);
    });
  });


  it.each([false, true])('commits remote Worker routing and the open receipt atomically (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'lead');
      await client.exec("INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES ('t', 'lead', 'active', 1, 1)");
      await client.exec("INSERT INTO orca_remote_opens VALUES ('remote', 'device', 1)");
      const args = { id: 'w', teamId: 't', sessionId: 'proxy', label: 'dev', role: 'developer',
        remoteExecution: { deviceId: 'device', remoteSessionId: 'remote',
          proxySession: { title: 'Remote Worker', model: 'remote-model', agentKind: 'acp',
            providerId: 'acp-plugin:example:engine', agentDeviceId: 'models',
            effort: null, permissionMode: 'auto', fastMode: true } }, now: 2 };
      await client.exec("CREATE TRIGGER fail_receipt BEFORE DELETE ON orca_remote_opens BEGIN SELECT RAISE(ABORT, 'receipt failure'); END");
      await expect(client.tx('orca.upsertWorker', args)).rejects.toThrow('receipt failure');
      await expect(client.query('SELECT * FROM orca_workers')).resolves.toEqual([]);
      await expect(client.queryOne('SELECT id FROM sessions WHERE id = ?', ['proxy'])).resolves.toBeUndefined();
      await expect(client.query('SELECT remote_session_id FROM orca_remote_opens')).resolves.toEqual([{ remote_session_id: 'remote' }]);
      await client.exec('DROP TRIGGER fail_receipt');
      await client.tx('orca.upsertWorker', args);
      await expect(client.queryOne('SELECT execution_device_id, remote_session_id FROM orca_workers WHERE id = ?', ['w']))
        .resolves.toEqual({ execution_device_id: 'device', remote_session_id: 'remote' });
      await expect(client.queryOne('SELECT title, working_dir, model, effort, permission_mode, fast_mode, status, agent_kind, orca_role, provider_id, agent_device_id FROM sessions WHERE id = ?', ['proxy']))
        .resolves.toEqual({ title: 'Remote Worker', working_dir: null, model: 'remote-model', effort: 'high',
          permission_mode: 'auto', fast_mode: 1, status: 'active', agent_kind: 'acp', orca_role: 'worker',
          provider_id: 'acp-plugin:example:engine', agent_device_id: 'models' });
      await expect(client.query('SELECT * FROM orca_remote_opens')).resolves.toEqual([]);
    }, { useInlineWorker });
  });

  it.each([
    [false, 'medium'], [true, 'medium'],
    [false, 'low'], [true, 'low'],
    [false, ''], [true, ''],
  ] as const)('persists remote admitted effort unchanged (inline=%s, effort=%s)', async (useInlineWorker, effort) => {
    await withClient(async client => {
      await seedSession(client, 'lead');
      await client.exec("INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES ('t', 'lead', 'active', 1, 1)");
      await client.exec("INSERT INTO orca_remote_opens VALUES ('remote', 'device', 1)");
      await client.tx('orca.upsertWorker', { id: 'w', teamId: 't', sessionId: 'proxy', label: 'dev', now: 2,
        remoteExecution: { deviceId: 'device', remoteSessionId: 'remote',
          proxySession: { title: 'Worker', model: 'device-model', agentKind: 'codex', effort,
            permissionMode: 'auto', fastMode: false } },
      });
      await expect(client.queryOne('SELECT effort FROM sessions WHERE id = ?', ['proxy']))
        .resolves.toEqual({ effort });
    }, { useInlineWorker });
  });

  it.each([false, true])('rejects a proxy id collision without changing the existing task (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'lead');
      await seedSession(client, 'existing');
      const before = await client.queryOne('SELECT * FROM sessions WHERE id = ?', ['existing']);
      await client.exec("INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES ('t', 'lead', 'active', 1, 1)");
      await client.exec("INSERT INTO orca_remote_opens VALUES ('remote', 'device', 1)");
      await expect(client.tx('orca.upsertWorker', { id: 'w', teamId: 't', sessionId: 'existing', label: 'dev',
        remoteExecution: { deviceId: 'device', remoteSessionId: 'remote',
          proxySession: { title: 'Proxy', model: 'remote-model', agentKind: 'codex',
            effort: null, permissionMode: 'auto', fastMode: true } }, now: 2 }))
        .rejects.toThrow('UNIQUE');
      await expect(client.queryOne('SELECT * FROM sessions WHERE id = ?', ['existing'])).resolves.toEqual(before);
      await expect(client.query('SELECT * FROM orca_workers')).resolves.toEqual([]);
      await expect(client.query('SELECT remote_session_id FROM orca_remote_opens')).resolves.toEqual([{ remote_session_id: 'remote' }]);
    }, { useInlineWorker });
  });

  it.each([false, true])('retains rollback cleanup routing until remote release is confirmed (inline=%s)', async useInlineWorker => {
    await withClient(async client => {
      await seedSession(client, 'lead');
      await seedSession(client, 'proxy');
      await client.exec("INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES ('t', 'lead', 'active', 1, 1)");
      await client.tx('orca.upsertWorker', { id: 'w', teamId: 't', sessionId: 'proxy', label: 'dev',
        remoteExecution: { deviceId: 'device', remoteSessionId: 'remote' }, now: 2 });
      await client.tx('orca.removeWorker', { workerId: 'w', now: 3 });
      await expect(client.queryOne('SELECT execution_device_id, remote_session_id, label FROM orca_workers WHERE id = ?', ['w']))
        .resolves.toEqual({ execution_device_id: 'device', remote_session_id: 'remote', label: null });
      await expect(client.queryOne('SELECT status, orca_role FROM sessions WHERE id = ?', ['proxy']))
        .resolves.toEqual({ status: 'archived', orca_role: null });
      await seedSession(client, 'proxy2');
      await client.tx('orca.upsertWorker', { id: 'w2', teamId: 't', sessionId: 'proxy2', label: 'dev', now: 4 });
      await client.exec('UPDATE orca_workers SET remote_released_at = ? WHERE id = ?', [5, 'w']);
      await client.tx('orca.removeWorker', { workerId: 'w', now: 6 });
      await expect(client.queryOne('SELECT id FROM orca_workers WHERE id = ?', ['w'])).resolves.toBeUndefined();
      await expect(client.queryOne('SELECT label FROM orca_workers WHERE id = ?', ['w2'])).resolves.toEqual({ label: 'dev' });
    }, { useInlineWorker });
  });

  it('orca.removeWorker deletes the worker and archives its session atomically', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'lead');
      await seedSession(client, 'worker', { orcaRole: 'worker' });
      await client.exec(
        'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        ['team-1', 'lead', 'active', 1, 1],
      );
      await client.exec(
        'INSERT INTO orca_workers (id, team_id, session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        ['worker-1', 'team-1', 'worker', 'idle', 1, 1],
      );

      const archivedSessionId = await client.tx<string | null>('orca.removeWorker', {
        workerId: 'worker-1',
        now: 999,
      });
      const missingSessionId = await client.tx<string | null>('orca.removeWorker', {
        workerId: 'missing',
        now: 1000,
      });

      expect(archivedSessionId).toBe('worker');
      expect(missingSessionId).toBeNull();
      await expect(
        client.queryOne('SELECT id FROM orca_workers WHERE id = ?', ['worker-1']),
      ).resolves.toBeUndefined();
      await expect(
        client.queryOne('SELECT status, orca_role, updated_at FROM sessions WHERE id = ?', [
          'worker',
        ]),
      ).resolves.toEqual({
        status: 'archived',
        orca_role: null,
        updated_at: 999,
      });
    });
  });

  it.each([
    { label: 'bundled worker', useInlineWorker: false },
    { label: 'inline worker', useInlineWorker: true },
  ])('applies SkillHub usage mutations atomically through the $label tx path', async ({ useInlineWorker }) => {
    await withClient(async (client) => {
      type PersistArgs = Extract<SkillUsageApplyMutationArgs, { kind: 'persist' }>;
      const source = (rawFilePath: string, analyzerVersion: string, mtimeMs: number): PersistArgs['source'] => ({
        rawFilePath,
        analyzerVersion,
        agentKind: 'codex',
        sessionId: `session-${rawFilePath}`,
        sdkSessionId: `sdk-${rawFilePath}`,
        mtimeMs,
        sizeBytes: 10,
        scannedAt: mtimeMs,
      });
      const exposure = (
        id: string,
        rawFilePath: string,
        analyzerVersion: string,
        seenAt: number,
      ): PersistArgs['exposures'][number] => ({
        id,
        rawFilePath,
        rawLineNo: 1,
        sessionId: `session-${rawFilePath}`,
        sdkSessionId: `sdk-${rawFilePath}`,
        agentKind: 'codex',
        skillName: 'word-doc',
        skillPath: null,
        skillDocumentHash: `doc-${analyzerVersion}`,
        exposureContentHash: `content-${id}`,
        documentHashSource: 'transcript_file_read',
        source: 'codex_skill_file_read',
        toolUseId: null,
        seenAt,
        toolCallCount: 1,
        repeatedToolCallCount: 0,
        toolErrorCount: 0,
        commandCallCount: 0,
        commandFailureCount: 0,
      });

      await client.tx('skillUsage.applyMutation', {
        kind: 'persist',
        source: source('current.jsonl', '6', 1),
        exposures: [exposure('first', 'current.jsonl', '6', 200)],
      });
      await client.tx('skillUsage.applyMutation', {
        kind: 'persist',
        source: source('current.jsonl', '6', 2),
        exposures: [exposure('replacement', 'current.jsonl', '6', 201)],
      });
      await expect(client.query<{ id: string }>(
        'SELECT id FROM skill_usage_exposures WHERE raw_file_path = ?',
        ['current.jsonl'],
      )).resolves.toEqual([{ id: '6:replacement' }]);

      await expect(client.tx('skillUsage.applyMutation', {
        kind: 'persist',
        source: source('current.jsonl', '6', 999),
        exposures: [
          exposure('duplicate', 'current.jsonl', '6', 300),
          exposure('duplicate', 'current.jsonl', '6', 301),
        ],
      })).rejects.toThrow();
      await expect(client.queryOne(
        'SELECT mtime_ms, status FROM skill_usage_sources WHERE raw_file_path = ?',
        ['current.jsonl'],
      )).resolves.toEqual({ mtime_ms: 2, status: 'ok' });
      await expect(client.query<{ id: string }>(
        'SELECT id FROM skill_usage_exposures WHERE raw_file_path = ?',
        ['current.jsonl'],
      )).resolves.toEqual([{ id: '6:replacement' }]);

      await client.tx('skillUsage.applyMutation', {
        kind: 'persist',
        source: source('old.jsonl', '6', 10),
        exposures: [exposure('old', 'old.jsonl', '6', 10)],
      });
      await client.tx('skillUsage.applyMutation', {
        kind: 'deleteBefore',
        analyzerVersion: '6',
        recentSince: 100,
      });
      await expect(client.queryOne(
        'SELECT raw_file_path FROM skill_usage_sources WHERE raw_file_path = ?',
        ['old.jsonl'],
      )).resolves.toBeUndefined();

      await client.tx('skillUsage.applyMutation', {
        kind: 'persist',
        source: source('previous.jsonl', '5', 200),
        exposures: [exposure('previous', 'previous.jsonl', '5', 200)],
      });
      await client.tx('skillUsage.applyMutation', {
        kind: 'persist',
        source: source('deleted.jsonl', '5', 200),
        exposures: [exposure('deleted', 'deleted.jsonl', '5', 200)],
      });
      await client.tx('skillUsage.applyMutation', {
        kind: 'carryForward',
        fromVersion: '5',
        toVersion: '6',
        rawFilePaths: ['deleted.jsonl'],
      });
      await expect(client.query(
        `SELECT s.raw_file_path AS path, s.analyzer_version AS source, e.analyzer_version AS exposure
         FROM skill_usage_sources s JOIN skill_usage_exposures e USING (raw_file_path)
         WHERE s.raw_file_path IN ('deleted.jsonl', 'previous.jsonl') ORDER BY path`,
      )).resolves.toEqual([
        { path: 'deleted.jsonl', source: '6', exposure: '6' },
        { path: 'previous.jsonl', source: '5', exposure: '5' },
      ]);
      await client.tx('skillUsage.applyMutation', { kind: 'promote', analyzerVersion: '6' });
      await expect(client.queryOne(
        "SELECT value FROM migration_meta WHERE key = 'skill_usage_analyzer_version'",
      )).resolves.toEqual({ value: '6' });
      await expect(client.queryOne(
        "SELECT id FROM skill_usage_exposures WHERE analyzer_version = '5'",
      )).resolves.toBeUndefined();
    }, { useInlineWorker });
  });

  it.each([
    { label: 'bundled worker', useInlineWorker: false },
    { label: 'inline worker', useInlineWorker: true },
  ])('returns exact Orca archive ids through the $label tx path', async ({ useInlineWorker }) => {
    await withClient(
      async (client) => {
        await seedSession(client, 'lead');
        await seedSession(client, 'active-worker', { orcaRole: 'worker' });
        await seedSession(client, 'archived-worker', {
          orcaRole: 'worker',
          status: 'archived',
        });
        await seedSession(client, 'deleted-worker', {
          orcaRole: 'worker',
          status: 'deleted',
        });
        await seedSession(client, 'orphan-worker', { orcaRole: 'worker' });
        await client.exec(
          'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          ['active-team', 'lead', 'active', 1, 1],
        );
        await client.exec(
          'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          ['inactive-team', 'lead', 'completed', 1, 1],
        );
        for (const [id, teamId, sessionId] of [
          ['active-link', 'active-team', 'active-worker'],
          ['archived-link', 'active-team', 'archived-worker'],
          ['deleted-link', 'active-team', 'deleted-worker'],
          ['orphan-link', 'inactive-team', 'orphan-worker'],
        ]) {
          await client.exec(
            'INSERT INTO orca_workers (id, team_id, session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            [id, teamId, sessionId, 'idle', 1, 1],
          );
        }

        await expect(
          client.tx('orca.archiveWorkersByTeam', {
            teamId: 'active-team',
            sessionIds: ['active-worker'],
            now: 100,
          }),
        ).resolves.toEqual(['active-worker']);
        await expect(
          client.tx('orca.reconcileInactiveTeamWorkersForLead', {
            leadSessionId: 'lead',
            sessionIds: ['orphan-worker'],
            now: 200,
          }),
        ).resolves.toEqual(['orphan-worker']);

        await expect(
          client.query<{ id: string; status: string; updated_at: number }>(
            'SELECT id, status, updated_at FROM sessions WHERE id != ? ORDER BY id',
            ['lead'],
          ),
        ).resolves.toEqual([
          { id: 'active-worker', status: 'archived', updated_at: 100 },
          { id: 'archived-worker', status: 'archived', updated_at: 1 },
          { id: 'deleted-worker', status: 'deleted', updated_at: 1 },
          { id: 'orphan-worker', status: 'archived', updated_at: 200 },
        ]);
        await expect(
          client.query<{ id: string; status: string; updated_at: number }>(
            'SELECT id, status, updated_at FROM orca_workers ORDER BY id',
          ),
        ).resolves.toEqual([
          { id: 'active-link', status: 'idle', updated_at: 1 },
          { id: 'archived-link', status: 'idle', updated_at: 1 },
          { id: 'deleted-link', status: 'idle', updated_at: 1 },
          { id: 'orphan-link', status: 'done', updated_at: 200 },
        ]);
      },
      { useInlineWorker },
    );
  });

  it('serializes the same worker label across independent database workers', async () => {
    await withTwoClients(async ([first, second]) => {
      await seedSession(first, 'lead');
      await first.exec(
        'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        ['team-1', 'lead', 'active', 1, 1],
      );
      const results = await Promise.all([
        first.tx('orca.reserveWorkerCreation', {
          reservationId: 'first',
          teamId: 'team-1',
          label: 'tester',
          hardLimit: 5,
          now: 100,
          expiresAt: 200,
        }),
        second.tx('orca.reserveWorkerCreation', {
          reservationId: 'second',
          teamId: 'team-1',
          label: 'TESTER',
          hardLimit: 5,
          now: 100,
          expiresAt: 200,
        }),
      ]);
      expect(results).toContainEqual({ ok: true, occupiedSlotsBefore: 0 });
      expect(results).toContainEqual({ ok: false, errorCode: 'WORKER_CREATION_IN_PROGRESS' });
    });
  });

  it.each([
    { label: 'bundled worker', useInlineWorker: false },
    { label: 'inline worker', useInlineWorker: true },
  ])('rejects a worker link persisted after its team has ended in the $label tx path', async ({ useInlineWorker }) => {
    await withClient(async (client) => {
      await seedSession(client, 'lead');
      await seedSession(client, 'late-worker', { orcaRole: 'worker' });
      await client.exec(
        'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?)',
        ['team-1', 'lead', 'completed', 1, 2, 2],
      );

      await expect(client.tx('orca.upsertWorker', {
        id: 'late-worker-link',
        teamId: 'team-1',
        sessionId: 'late-worker',
        status: 'idle',
        label: 'late',
        role: 'reviewer',
        focused: false,
        now: 3,
      })).rejects.toThrow('Orca team team-1 is no longer active');

      await expect(
        client.queryOne('SELECT id FROM orca_workers WHERE id = ?', ['late-worker-link']),
      ).resolves.toBeUndefined();
    }, { useInlineWorker });
  });

  it.each([false, true])('frees an archived worker label for reuse and keeps active labels unique (inline=%s)', async (useInlineWorker) => {
    await withClient(async (client) => {
      await seedSession(client, 'lead');
      await seedSession(client, 'done-worker', { orcaRole: 'worker' });
      await seedSession(client, 'active-worker', { orcaRole: 'worker' });
      await client.exec(
        'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        ['team-1', 'lead', 'active', 1, 1],
      );
      for (const [id, sessionId, label] of [['worker-1', 'done-worker', 'done'], ['worker-2', 'active-worker', 'busy']]) {
        await client.exec(
          `INSERT INTO orca_workers (
            id, team_id, session_id, status, label, role, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, 'team-1', sessionId, 'done', label, 'tester', 1, 1],
        );
      }
      const reserve = (reservationId: string, label: string) => client.tx('orca.reserveWorkerCreation', {
        reservationId, teamId: 'team-1', label, hardLimit: 8, now: 100, expiresAt: 200,
      });

      await expect(reserve('still-active', 'done')).resolves.toEqual({ ok: false, errorCode: 'DUPLICATE_LABEL' });

      await client.exec("UPDATE sessions SET status = 'archived' WHERE id = ?", ['done-worker']);
      await expect(reserve('reuse', 'DONE')).resolves.toEqual({ ok: true, occupiedSlotsBefore: 1 });
      await expect(reserve('active-name', 'BUSY')).resolves.toEqual({ ok: false, errorCode: 'DUPLICATE_LABEL' });

      await expect(client.query('SELECT id, label FROM orca_workers ORDER BY id')).resolves.toEqual([
        { id: 'worker-1', label: 'done~worker-1' },
        { id: 'worker-2', label: 'busy' },
      ]);
      await seedSession(client, 'new-worker', { orcaRole: 'worker' });
      await client.tx('orca.upsertWorker', {
        id: 'worker-3', teamId: 'team-1', sessionId: 'new-worker', status: 'idle', label: 'done', role: 'tester', focused: false, now: 101,
      });
      await expect(client.queryOne('SELECT label FROM orca_workers WHERE id = ?', ['worker-3'])).resolves.toEqual({ label: 'done' });
    }, { useInlineWorker });
  });

  it('counts terminal workers until their sessions are archived', async () => {
    await withClient(async (client) => {
      await seedSession(client, 'lead');
      await seedSession(client, 'done-worker', { orcaRole: 'worker' });
      await seedSession(client, 'errored-worker', { orcaRole: 'worker' });
      await client.exec(
        'INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        ['team-1', 'lead', 'active', 1, 1],
      );
      await client.exec(
        `INSERT INTO orca_workers (
          id, team_id, session_id, status, label, role, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ['worker-1', 'team-1', 'done-worker', 'done', 'done', 'tester', 1, 1],
      );
      await client.exec(
        `INSERT INTO orca_workers (
          id, team_id, session_id, status, label, role, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ['worker-2', 'team-1', 'errored-worker', 'error', 'errored', 'reviewer', 1, 1],
      );

      await expect(
        client.tx('orca.reserveWorkerCreation', {
          reservationId: 'blocked',
          teamId: 'team-1',
          label: 'blocked',
          hardLimit: 2,
          now: 100,
          expiresAt: 200,
        }),
      ).resolves.toEqual({ ok: false, errorCode: 'WORKER_LIMIT_HARD_EXCEEDED' });

      await client.exec("UPDATE sessions SET status = 'archived' WHERE id = ?", ['done-worker']);

      await expect(
        client.tx('orca.reserveWorkerCreation', {
          reservationId: 'replacement',
          teamId: 'team-1',
          label: 'replacement',
          hardLimit: 2,
          now: 100,
          expiresAt: 200,
        }),
      ).resolves.toEqual({ ok: true, occupiedSlotsBefore: 1 });
    });
  });
});

async function withClient(
  fn: (client: DbClient, reopen: () => Promise<DbClient>) => Promise<void>,
  opts: { useInlineWorker?: boolean; authorityProjection?: boolean } = {},
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-tx-'));
  const drizzleDir = path.join(dir, 'drizzle');
  const dbPath = path.join(dir, 'xdt-maker-test-user.db');
  fs.mkdirSync(drizzleDir);
  fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), INIT_SQL, 'utf-8');
  createMigratedTxDb(dbPath);
  if (opts.authorityProjection) {
    const db = new Database(dbPath);
    try {
      db.exec(fs.readFileSync(path.resolve('drizzle/0122_auto_review_projections.sql'), 'utf8'));
      const module = { exports: {} as { run?: (db: Database.Database) => void } };
      new Function('module', fs.readFileSync(path.resolve('drizzle/scripts/0122_auto_review_projections.ts'), 'utf8'))(module);
      module.exports.run!(db);
    } finally { db.close(); }
  }
  let client: DbClient | undefined;
  try {
    client = await createDbClient({
      userId: 'test-user',
      dbPath,
      drizzleDir,
      betterSqliteModulePath: require.resolve('better-sqlite3'),
      ...(opts.useInlineWorker ? { useInlineWorker: true } : { workerScriptPath }),
    });
    await fn(client, async () => {
      await client!.dispose();
      client = await createDbClient({
        userId: 'test-user', dbPath, drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        ...(opts.useInlineWorker ? { useInlineWorker: true } : { workerScriptPath }),
      });
      return client;
    });
  } finally {
    if (client) {
      await client.dispose();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTwoClients(fn: (clients: [DbClient, DbClient]) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-tx-two-'));
  const drizzleDir = path.join(dir, 'drizzle');
  const dbPath = path.join(dir, 'xdt-maker-test-user.db');
  fs.mkdirSync(drizzleDir);
  fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), INIT_SQL, 'utf-8');
  createMigratedTxDb(dbPath);
  const clients: DbClient[] = [];
  try {
    for (let index = 0; index < 2; index += 1) {
      const client = await createDbClient({
        userId: `test-user-${index}`,
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        workerScriptPath,
      });
      clients.push(client);
      await client.queryOne('SELECT 1 AS ready');
    }
    await fn(clients as [DbClient, DbClient]);
  } finally {
    await Promise.all(clients.map((client) => client.dispose()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createMigratedTxDb(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec(INIT_SQL);
    db.prepare("INSERT INTO migration_meta (key, value) VALUES ('schema_version', '0')").run();
  } finally {
    db.close();
  }
}

async function seedToolResults(client: DbClient, sessionId: string, count: number): Promise<void> {
  await seedSession(client, sessionId);
  const card = JSON.stringify({ ok: true, xdt_card_id: 'card-1', output: 'x'.repeat(64) });
  const image = JSON.stringify({
    ok: true, xdt_image_urls: [`cindy-media://blobs/${'a'.repeat(64)}.png`], output: 'y'.repeat(12_000),
  });
  await client.exec(
    `WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i + 1 < ?)
     INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, created_at)
     SELECT ? || '-' || i, ? || '-' || i, ?, CASE WHEN i % 10 = 9 THEN 'assistant' ELSE 'tool_result' END,
            CASE WHEN i % 50 = 3 THEN ? WHEN i % 50 = 7 THEN ? ELSE json_quote('plain output ' || i || ' ' || hex(zeroblob(300))) END,
            'tool-' || i, 1000 + i / 7
       FROM seq`,
    [count, sessionId, sessionId, sessionId, card, image],
  );
  await client.exec("UPDATE sessions SET status = 'archived' WHERE id = ?", [sessionId]);
}

async function readToolResults(client: DbClient, sessionId: string): Promise<unknown[]> {
  const rows = await client.query<{ content: string }>(
    'SELECT content FROM messages WHERE session_id = ? ORDER BY created_at, rowid', [sessionId],
  );
  return rows.map((row) => JSON.parse(row.content.replace(/"compactedAt":\d+/, '"compactedAt":0')));
}

async function seedSession(
  client: DbClient,
  id: string,
  overrides: Partial<TestSessionRow> = {},
): Promise<void> {
  const s = sessionRow(id, overrides);
  await client.exec(
    `INSERT INTO sessions (
      id, title, working_dir, model, effort, permission_mode, status,
      sdk_session_id, total_token_usage, total_cost_usd, context_tokens,
      context_window, fast_mode, cleared_at, pinned_at, user_send_at,
      agent_kind, orca_role, workspace_kind, parent_session_id, forked_at_message_id,
      source, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      s.id,
      s.title,
      s.workingDir,
      s.model,
      s.effort,
      s.permissionMode,
      s.status,
      s.sdkSessionId,
      s.totalTokenUsage,
      s.totalCostUsd,
      s.contextTokens,
      s.contextWindow,
      s.fastMode ? 1 : 0,
      s.clearedAt,
      s.pinnedAt,
      s.userSendAt,
      s.agentKind,
      s.orcaRole,
      s.workspaceKind,
      s.parentSessionId,
      s.forkedAtMessageId,
      s.source,
      s.createdAt,
      s.updatedAt,
    ],
  );
}

function sessionRow(id: string, overrides: Partial<TestSessionRow> = {}): TestSessionRow {
  return {
    id,
    title: `Session ${id}`,
    workingDir: null,
    model: 'claude',
    providerId: null,
    effort: 'high',
    permissionMode: 'ask',
    status: 'active',
    sdkSessionId: `sdk-${id}`,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 10,
    contextWindow: 100,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: 1,
    agentKind: 'cc',
    orcaRole: null,
    source: 'desktop',
    workspaceKind: 'project',
    codexHistoryHasProductPrompt: null,
    parentSessionId: null,
    forkedAtMessageId: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

async function insertJob(
  client: DbClient,
  opts: { sourceId: string; attempts?: number },
): Promise<number> {
  const info = await client.exec(
    `INSERT INTO embedding_jobs
      (source, source_id, chunk_index, model_id, vec_table, status, attempts, scheduled_at)
     VALUES (?, ?, 0, ?, ?, 'pending', ?, 0)`,
    ['chat', opts.sourceId, 'voyage', 'chat_vec', opts.attempts ?? 0],
  );
  return Number(info.lastInsertRowid);
}
