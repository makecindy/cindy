import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { beginChannelToolScope } from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { setSessionRestoreObserver } from '../../../desktop/src/main/localDb/sessionRestoreRetention.js';
import { setSessionRouteLockImplementation } from '../../../desktop/src/main/localDb/sessionRouteLock.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createTaskTagService } from '../../../desktop/src/main/localDb/ipc/taskTagService.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostToolService } from './host-tools.js';
import { completeHostInboxSessions } from './inbox-completion.js';
import { createHostSessionUpdate } from './session-update.js';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.js';

const OWNER = 'host-session-tools-owner';

async function setupSessionToolsFixture(context: test.TestContext, options?: { wireSessionTools?: boolean }) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-sess-tools-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'app-data');
  const projectA = path.join(root, 'project-a');
  const projectB = path.join(root, 'project-b');
  for (const dir of [profile, appData, projectA, projectB, ownerScopedPath(profile, OWNER)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: projectA, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: projectA, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectA, stdio: 'ignore' });
  fs.writeFileSync(path.join(projectA, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '.'], { cwd: projectA, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: projectA, stdio: 'ignore' });

  configureUserDataDir(profile);
  configureAppDataDir(appData);
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const dbPath = path.join(profile, `cindy-${OWNER}.db`);
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(
    path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`),
  );
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const sqlite = new Database(dbPath);
  loadSqliteVec(sqlite);
  await runMigrations(sqlite, dbPath);
  const db = drizzle(sqlite, { schema });
  let onAutoTitlePreSend: (() => void) | null = null;
  const baseClient = createDbClientForHandle({ db: sqlite, drizzle: db });
  const client = {
    ...baseClient,
    drizzleWithPreSend: (preSend: () => void) => {
      onAutoTitlePreSend?.();
      preSend();
      return baseClient.drizzle;
    },
  };
  setCurrentDbClient(client, OWNER);
  t.after(() => {
    clearCurrentDbClient(client);
    sqlite.close();
  });

  const nowMs = Date.now();
  await db.insert(schema.sessions).values([
    {
      id: 'caller-task',
      title: 'Initial Title',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'desktop',
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    },
    {
      id: 'idle-task',
      title: 'Idle Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'desktop',
      userSendAt: nowMs - 8_000,
      lastActivityAt: nowMs - 5_000,
      createdAt: nowMs - 9_000,
      updatedAt: nowMs - 5_000,
    },
    {
      id: 'pinned-task',
      title: 'Pinned Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'desktop',
      pinnedAt: nowMs - 7_000,
      userSendAt: nowMs - 6_000,
      lastActivityAt: nowMs - 4_000,
      createdAt: nowMs - 8_000,
      updatedAt: nowMs - 4_000,
    },
    {
      id: 'busy-task',
      title: 'Busy Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'desktop',
      createdAt: nowMs - 7_000,
      updatedAt: nowMs - 3_000,
    },
    {
      id: 'move-anchor-b',
      title: 'Project B Anchor',
      agentKind: 'cc',
      workingDir: projectB,
      projectDir: projectB,
      workspaceKind: 'project',
      status: 'active',
      source: 'desktop',
      createdAt: nowMs - 6_000,
      updatedAt: nowMs - 2_000,
    },
    {
      id: 'bot-task',
      title: 'Bot Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'bot',
      createdAt: nowMs - 6_000,
      updatedAt: nowMs - 2_000,
    },
    {
      id: 'guest-task',
      title: 'Guest Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'feishu',
      createdAt: nowMs - 6_000,
      updatedAt: nowMs - 2_000,
    },
    {
      id: 'guest-im-direct',
      title: 'Guest IM Direct Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'feishu',
      createdAt: nowMs - 6_000,
      updatedAt: nowMs - 2_000,
    },
    {
      id: 'waiting-task',
      title: 'Waiting Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'desktop',
      createdAt: nowMs - 6_000,
      updatedAt: nowMs - 2_000,
    },
    {
      id: 'deleted-task',
      title: 'Deleted Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'deleted',
      source: 'desktop',
      createdAt: nowMs - 6_000,
      updatedAt: nowMs - 2_000,
    },
    {
      id: 'scheduler-task',
      title: 'Scheduler Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'scheduler',
      createdAt: nowMs - 6_000,
      updatedAt: nowMs - 2_000,
    },
    {
      id: 'viewed-task',
      title: 'Viewed Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'desktop',
      userSendAt: nowMs - 8_000,
      lastActivityAt: nowMs - 5_000,
      createdAt: nowMs - 9_000,
      updatedAt: nowMs - 5_000,
    },
    {
      id: 'draft-task',
      title: 'Draft Task',
      agentKind: 'cc',
      workingDir: projectA,
      projectDir: projectA,
      workspaceKind: 'project',
      status: 'active',
      source: 'desktop',
      userSendAt: nowMs - 8_000,
      lastActivityAt: nowMs - 5_000,
      createdAt: nowMs - 9_000,
      updatedAt: nowMs - 5_000,
    },
  ]);

  const state = {
    current: true,
    held: false,
    protection: {
      ready: true,
      viewed: new Set(['viewed-task']),
      drafts: new Set(['draft-task']),
      remoteUnknown: false,
    } as { ready: boolean; viewed: Set<string>; drafts: Set<string>; remoteUnknown: boolean } | null,
    setAutoTitlePreSendHook(fn: (() => void) | null) { onAutoTitlePreSend = fn; },
    busyIds: new Set(['busy-task']),
    waitingIds: new Set(['waiting-task']),
    runningIds: new Set(['busy-task']),
    manualRenames: [] as string[],
    events: [] as Array<Record<string, unknown>>,
    worktreeChanges: [] as string[],
  };

  const sessionUpdate = createHostSessionUpdate({
    isBusyForArchive: id => state.busyIds.has(id),
    persistSessionFields: async () => {},
    publish: event => state.events.push(event),
    restoreTaskToActive: async id => {
      sqlite.prepare("UPDATE sessions SET status = 'active', archived_at = NULL WHERE id = ?").run(id);
    },
    onManualTitleWrite: id => state.manualRenames.push(id),
    onPinned: () => {},
    setModel: async () => ({}),
    move: {
      lookupSessionWorktreeBinding: () => null,
      closeIdleSessionForMove: async () => true,
      broadcastRecentWorkdirsChanged: () => {},
    },
  });

  const taskTags = createTaskTagService({
    captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: `cloud:${OWNER}:1`, ownerStamp: { dataOwnerId: OWNER, ownerGeneration: 1 } }),
    isDataOwnerBroadcastScopeCurrent: () => state.current,
    broadcastSessionPatched: (sessionId, patch) => state.events.push({ type: 'session_changed', sessionId, patch }),
    tapWindowBroadcast: (_channel, payload) => state.events.push({ type: 'task_tags_changed', payload }),
  });
  const worktreeLifecycle = createHostWorktreeLifecycle(profile);

  const liveSessions = new Map<string, { instanceId: string }>([
    ['guest-im-direct', { instanceId: 'inst-guest-im' }],
  ]);

  const toolService = createHostToolService({
    profileDir: profile,
    ownerId: OWNER,
    owner: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
    current: () => state.current,
    profileHold: () => (state.held
      ? { code: 'PRECONDITION_FAILED', reason: 'HOST_OWNER_WRITE_DRAINING', message: 'The active account is changing' }
      : null),
    isSessionCallerBlocked: id => id === 'guest-task',
    getGhost: () => null,
    getSession: id => liveSessions.get(id) as never,
    confirmations: createHostConfirmations({ current: () => state.current }),
    taskActions: {
      input: id => ({
        key: 'input',
        ownerInput: id !== 'guest-task' && id !== 'guest-im-direct' && id !== 'scheduler-task',
        boundary: 'input',
      }),
    },
    ...(options?.wireSessionTools === false
      ? {}
      : {
          sessionTools: {
            isCallerBlocked: id => id === 'guest-task',
            updateSession: (sessionId, patch, opts, assertWriteAllowed, onWriteDispatched) =>
              sessionUpdate(sessionId, patch, opts, assertWriteAllowed, onWriteDispatched),
            completeSessions: (sessionIds, assertAccess, callerSessionId) => completeHostInboxSessions(sessionIds, {
              patch: (id, patch, assertCommit, onWriteDispatched, opts) =>
                sessionUpdate(id, patch, opts, assertCommit, onWriteDispatched),
              waitForError: async () => {},
              assertAccess,
              isBusyForArchive: id => state.busyIds.has(id),
              acknowledgeAttention: async () => {},
              publish: event => state.events.push(event),
              callerSessionId,
            }),
            isBusyForArchive: id => state.busyIds.has(id),
            readArchiveProtection: () => state.protection,
            isWaitingOrPending: id => state.waitingIds.has(id),
            isSessionRunning: id => state.runningIds.has(id),
            onManualTitleWrite: id => state.manualRenames.push(id),
            publish: event => state.events.push(event),
            executeTaskTags: taskTags.executeTaskTags,
            worktree: {
              lifecycle: () => worktreeLifecycle,
              onChanged: id => state.worktreeChanges.push(id),
            },
          },
        }),
    t: k => k,
  });
  t.after(() => toolService.close());

  const helperProvider = toolService.providers.find(p => p.name === 'cindy_helper');
  assert.ok(helperProvider?.toHostTools);

  const openRuntime = (sessionId: string) => {
    const rt = helperProvider.toHostTools!({
      sessionId,
      agentKind: 'claude-code',
      workingDir: projectA,
    });
    t.after(() => rt.close());
    return async (name: string, args: Record<string, unknown> = {}) => {
      const res = await rt.call(name, args);
      return JSON.parse((res.content.find(item => item.type === 'text') as { text: string }).text);
    };
  };

  return { sqlite, projectA, projectB, state, openRuntime, worktreeLifecycle };
}

test('cindy_helper session lifecycle tools rename, archive, complete, pin, snooze, delete, move, tag, and create worktree', async context => {
  const f = await setupSessionToolsFixture(context);
  const call = f.openRuntime('caller-task');

  const titled = await call('set_current_session_title', { title: 'Renamed Current', mode: 'explicit' });
  assert.equal(titled.ok, true, JSON.stringify(titled));
  assert.equal(titled.title, 'Renamed Current');

  const preview = await call('rename_sessions', {
    changes: [{ session_id: 'idle-task', title: 'Idle Renamed', expected_current_title: 'Idle Task' }],
    dry_run: true,
  });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.changes[0].new_title, 'Idle Renamed');
  assert.equal(typeof preview.confirmation_token, 'string');

  const renamed = await call('rename_sessions', {
    changes: [{ session_id: 'idle-task', title: 'Idle Renamed', expected_current_title: 'Idle Task' }],
    dry_run: false,
    confirmation_token: preview.confirmation_token,
  });
  assert.equal(renamed.ok, true, JSON.stringify(renamed));
  assert.ok(f.state.manualRenames.includes('idle-task'));

  const pinBefore = (f.sqlite.prepare('SELECT pinned_at FROM sessions WHERE id = ?').get('pinned-task') as { pinned_at: number }).pinned_at;
  const repin = await call('pin_sessions', { session_ids: ['pinned-task'] });
  assert.equal(repin.ok, true, JSON.stringify(repin));
  const pinAfter = (f.sqlite.prepare('SELECT pinned_at FROM sessions WHERE id = ?').get('pinned-task') as { pinned_at: number }).pinned_at;
  assert.equal(pinAfter, pinBefore);

  assert.equal((await call('pin_sessions', { session_ids: ['idle-task', 'deleted-task'] })).ok, false);
  assert.equal((f.sqlite.prepare('SELECT pinned_at FROM sessions WHERE id = ?').get('idle-task') as { pinned_at: number | null }).pinned_at, null);

  assert.equal((await call('snooze_sessions', { session_ids: ['idle-task', 'deleted-task'], until: 'indefinite' })).ok, false);
  assert.equal((f.sqlite.prepare('SELECT snoozed_until FROM sessions WHERE id = ?').get('idle-task') as { snoozed_until: number | null }).snoozed_until, null);

  const pinned = await call('pin_sessions', { session_ids: ['idle-task'] });
  assert.equal(pinned.ok, true, JSON.stringify(pinned));
  const unpinned = await call('unpin_sessions', { session_ids: ['idle-task'] });
  assert.equal(unpinned.ok, true, JSON.stringify(unpinned));

  const snoozed = await call('snooze_sessions', { session_ids: ['idle-task'], until: 'indefinite' });
  assert.equal(snoozed.ok, true, JSON.stringify(snoozed));
  const unsnoozed = await call('snooze_sessions', { session_ids: ['idle-task'], until: 'cancel' });
  assert.equal(unsnoozed.ok, true, JSON.stringify(unsnoozed));

  const atomicArchiveDenied = await call('archive_sessions', { session_ids: ['idle-task', 'busy-task'], only_if_safe: false });
  assert.equal(atomicArchiveDenied.ok, false, JSON.stringify(atomicArchiveDenied));
  assert.equal((f.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get('idle-task') as { status: string }).status, 'active');

  const archived = await call('archive_sessions', {
    session_ids: ['busy-task', 'waiting-task', 'pinned-task', 'bot-task', 'viewed-task', 'draft-task', 'idle-task'],
    only_if_safe: true,
  });
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.deepEqual(archived.changed.map((item: { session_id: string }) => item.session_id), ['idle-task']);
  assert.deepEqual(
    archived.skipped.map((item: { session_id: string; reason: string }) => [item.session_id, item.reason]),
    [
      ['busy-task', 'running'],
      ['waiting-task', 'pending'],
      ['pinned-task', 'pinned'],
      ['bot-task', 'managed'],
      ['viewed-task', 'viewed'],
      ['draft-task', 'draft'],
    ],
  );

  const restoredObservations: Array<{ ids: string[]; statusBeforeTx: string }> = [];
  let unarchived: { ok: boolean };
  setSessionRestoreObserver(async (ids) => {
    const row = f.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(ids[0]) as { status: string };
    restoredObservations.push({ ids: [...ids], statusBeforeTx: row.status });
  });
  try {
    unarchived = await call('unarchive_sessions', { session_ids: ['idle-task'] });
  } finally {
    setSessionRestoreObserver(null);
  }
  assert.equal(unarchived.ok, true, JSON.stringify(unarchived));
  assert.deepEqual(restoredObservations, [{ ids: ['idle-task'], statusBeforeTx: 'archived' }]);
  assert.equal((f.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get('idle-task') as { status: string }).status, 'active');

  const now = Date.now();
  const insertSession = f.sqlite.prepare(
    `INSERT INTO sessions (id, title, agent_kind, working_dir, project_dir, workspace_kind, status, source, side_chat_close_pending, user_send_at, last_activity_at, created_at, updated_at)
     VALUES (?, ?, 'cc', ?, ?, 'project', 'active', 'desktop', ?, ?, ?, ?, ?)`,
  );
  for (const id of ['race-clean', 'race-pinned', 'race-viewed', 'race-draft', 'race-waiting']) {
    insertSession.run(id, id, f.projectA, f.projectA, 0, now - 80_000, now - 60_000, now - 90_000, now - 60_000);
  }
  insertSession.run('closing-side-chat', 'Closing Side Chat', f.projectA, f.projectA, 1, now - 80_000, now - 60_000, now - 90_000, now - 60_000);
  let racedOnce = false;
  setSessionRouteLockImplementation(async (_id, task) => {
    if (!racedOnce) {
      racedOnce = true;
      f.sqlite.prepare('UPDATE sessions SET pinned_at = ? WHERE id = ?').run(now, 'race-pinned');
      f.state.protection!.viewed.add('race-viewed');
      f.state.protection!.drafts.add('race-draft');
      f.state.waitingIds.add('race-waiting');
    }
    return task();
  });
  let racedSafeArchive: {
    ok: boolean;
    changed: Array<{ session_id: string }>;
    skipped: Array<{ session_id: string; reason: string }>;
  };
  try {
    racedSafeArchive = await call('archive_sessions', {
      session_ids: ['race-clean', 'race-pinned', 'race-viewed', 'race-draft', 'race-waiting', 'closing-side-chat'],
      only_if_safe: true,
    });
  } finally {
    setSessionRouteLockImplementation(null);
  }
  assert.equal(racedSafeArchive.ok, true, JSON.stringify(racedSafeArchive));
  assert.deepEqual(racedSafeArchive.changed.map(item => item.session_id), ['race-clean']);
  assert.deepEqual(
    racedSafeArchive.skipped.map(item => [item.session_id, item.reason]),
    [
      ['race-pinned', 'pinned'],
      ['race-viewed', 'viewed'],
      ['race-draft', 'draft'],
      ['race-waiting', 'pending'],
      ['closing-side-chat', 'managed'],
    ],
  );
  assert.equal((f.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get('race-clean') as { status: string }).status, 'archived');
  for (const id of ['race-pinned', 'race-viewed', 'race-draft', 'race-waiting', 'closing-side-chat']) {
    assert.equal((f.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(id) as { status: string }).status, 'active');
  }

  const savedProtection = f.state.protection;
  f.state.protection = null;
  const unavailableSafeArchive = await call('archive_sessions', {
    session_ids: ['idle-task'],
    only_if_safe: true,
  });
  assert.equal(unavailableSafeArchive.ok, true, JSON.stringify(unavailableSafeArchive));
  assert.deepEqual(unavailableSafeArchive.changed, []);
  assert.deepEqual(
    unavailableSafeArchive.skipped.map((item: { session_id: string; reason: string }) => [item.session_id, item.reason]),
    [['idle-task', 'unknown']],
  );
  f.state.protection = savedProtection;

  const atomicArchiveFail = await call('archive_sessions', {
    session_ids: ['idle-task', 'deleted-task'],
  });
  assert.equal(atomicArchiveFail.ok, false, JSON.stringify(atomicArchiveFail));
  assert.equal((f.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get('idle-task') as { status: string }).status, 'active');

  const atomicArchiveMidTxFail = await call('archive_sessions', {
    session_ids: ['idle-task', 'missing-task-id'],
  });
  assert.equal(atomicArchiveMidTxFail.ok, false, JSON.stringify(atomicArchiveMidTxFail));
  assert.equal((f.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get('idle-task') as { status: string }).status, 'active');

  const completeBatchDenied = await call('complete_sessions', { session_ids: ['idle-task', 'caller-task'] });
  assert.equal(completeBatchDenied.ok, false, JSON.stringify(completeBatchDenied));
  assert.equal(completeBatchDenied.errorCode, 'PRECONDITION_FAILED');
  assert.equal((f.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get('idle-task') as { status: string }).status, 'active');

  const completed = await call('complete_sessions', { session_ids: ['pinned-task'] });
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.changed[0].mode, 'handled');

  const createdProjectB = await call('create_project', { working_dir: f.projectB, name: 'Project B' });
  assert.equal(createdProjectB.ok, true, JSON.stringify(createdProjectB));

  const moved = await call('move_session', { session_id: 'idle-task', working_dir: f.projectB });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(moved.working_dir, createdProjectB.working_dir);

  const moveBotDenied = await call('move_session', { session_id: 'bot-task', working_dir: f.projectB });
  assert.equal(moveBotDenied.ok, false);
  const moveBusyDenied = await call('move_session', { session_id: 'busy-task', working_dir: f.projectB });
  assert.equal(moveBusyDenied.ok, false);

  const createdTag = await call('create_task_tag', { name: 'P0', color: 'red' });
  assert.equal(createdTag.ok, true, JSON.stringify(createdTag));
  const tagId = (createdTag.tags as Array<{ id: string; name: string }>).find(item => item.name === 'P0')!.id;

  const addedTags = await call('add_task_tags', { session_ids: ['idle-task'], tag_ids: [tagId] });
  assert.equal(addedTags.ok, true, JSON.stringify(addedTags));
  const listedTags = await call('list_task_tags', {});
  assert.equal(listedTags.ok, true, JSON.stringify(listedTags));
  assert.ok(listedTags.tags.some((item: { id: string }) => item.id === tagId));

  const deleteTagPreview = await call('delete_task_tag', { tag_id: tagId });
  assert.equal(deleteTagPreview.ok, true, JSON.stringify(deleteTagPreview));
  const deletedTag = await call('delete_task_tag', { tag_id: tagId, confirmation_token: deleteTagPreview.confirmation_token });
  assert.equal(deletedTag.ok, true, JSON.stringify(deletedTag));

  const worktree = await call('create_task_worktree', { repo_dir: f.projectA });
  assert.equal(worktree.ok, true, JSON.stringify(worktree));
  assert.equal(worktree.created, true);
  assert.ok(fs.existsSync(worktree.worktree_path));
  assert.deepEqual(f.state.worktreeChanges, ['caller-task']);

  const deleted = await call('delete_session', { session_id: 'idle-task' });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.status, 'deleted');
});

test('enforces guest, profileHold, account-switch, and unwired rejections for session tools', async context => {
  const f = await setupSessionToolsFixture(context);
  const t = lifoCleanup(context);
  const call = f.openRuntime('caller-task');
  const guestCall = f.openRuntime('guest-task');
  const guestImCall = f.openRuntime('guest-im-direct');
  const schedulerCall = f.openRuntime('scheduler-task');

  const releaseGuestIm = beginChannelToolScope({
    sessionId: 'guest-im-direct',
    sessionInstanceId: 'inst-guest-im',
    scope: {
      channel: 'telegram',
      botId: 'bot-1',
      laneUserId: 'guest-1',
      chatId: 'chat-guest',
      chatKind: 'group',
      requesterIsOwner: false,
      companion: false,
    },
  });
  t.after(releaseGuestIm);

  assert.equal((await guestCall('rename_sessions', {
    changes: [{ session_id: 'idle-task', title: 'Hijacked' }],
    dry_run: true,
  })).ok, false);
  assert.equal((await guestCall('archive_sessions', { session_ids: ['idle-task'] })).ok, false);
  assert.equal((await guestCall('delete_session', { session_id: 'idle-task' })).ok, false);
  const guestWorktree = await guestCall('create_task_worktree', { repo_dir: f.projectA });
  assert.equal(guestWorktree.ok, false, JSON.stringify(guestWorktree));
  assert.equal(guestWorktree.errorCode, 'PERMISSION_DENIED');
  assert.equal(f.state.worktreeChanges.length, 0);
  assert.equal((await guestCall('create_task_tag', { name: 'GuestTag', color: 'blue' })).ok, false);
  assert.equal((await guestCall('list_task_tags', {})).ok, false);

  assert.equal((await guestImCall('archive_sessions', { session_ids: ['idle-task'] })).ok, false);
  assert.equal((await guestImCall('list_task_tags', {})).ok, false);

  assert.equal((await schedulerCall('delete_session', { session_id: 'idle-task' })).ok, false);
  assert.equal((await schedulerCall('move_session', { session_id: 'idle-task', working_dir: null })).ok, false);

  f.state.held = true;
  assert.equal((await call('set_current_session_title', { title: 'Blocked', mode: 'explicit' })).ok, false);
  assert.equal((await call('archive_sessions', { session_ids: ['idle-task'] })).ok, false);
  assert.equal((await call('pin_sessions', { session_ids: ['idle-task'] })).ok, false);
  assert.equal((await call('delete_session', { session_id: 'idle-task' })).ok, false);
  assert.equal((await call('create_task_tag', { name: 'HeldTag', color: 'blue' })).ok, false);
  f.state.held = false;

  f.state.setAutoTitlePreSendHook(() => { f.state.held = true; });
  const autoTitleHeld = await call('set_current_session_title', { title: 'Held During Auto Write', mode: 'auto' });
  f.state.setAutoTitlePreSendHook(null);
  f.state.held = false;
  assert.equal(autoTitleHeld.ok, false);
  assert.equal((f.sqlite.prepare('SELECT title FROM sessions WHERE id = ?').get('caller-task') as { title: string }).title, 'Initial Title');

  f.state.current = false;
  assert.equal((await call('archive_sessions', { session_ids: ['idle-task'] })).ok, false);
  assert.equal((await call('delete_session', { session_id: 'idle-task' })).ok, false);
  assert.equal((await call('move_session', { session_id: 'idle-task', working_dir: null })).ok, false);
  f.state.current = true;

  const unwired = await setupSessionToolsFixture(context, { wireSessionTools: false });
  const unwiredCall = unwired.openRuntime('caller-task');
  assert.equal((await unwiredCall('archive_sessions', { session_ids: ['idle-task'] })).ok, false);
});

test('create_task_worktree forwards sparse_profile, returns it in the receipt, and enforces profile validation and mismatch checks', async context => {
  const f = await setupSessionToolsFixture(context);
  const call = f.openRuntime('caller-task');
  fs.mkdirSync(path.join(f.projectA, '.cindy'), { recursive: true });
  fs.mkdirSync(path.join(f.projectA, 'packages', 'app'), { recursive: true });
  fs.mkdirSync(path.join(f.projectA, 'packages', 'api'), { recursive: true });
  fs.writeFileSync(path.join(f.projectA, 'packages', 'app', 'index.ts'), 'export const app = 1;\n');
  fs.writeFileSync(path.join(f.projectA, 'packages', 'api', 'index.ts'), 'export const api = 1;\n');
  fs.writeFileSync(
    path.join(f.projectA, '.cindy', 'worktree-profiles.json'),
    JSON.stringify({
      version: 1,
      profiles: {
        client: { label: 'Client', sparse_paths: ['packages/app'] },
        server: { label: 'Server', sparse_paths: ['packages/api'] },
      },
    }),
  );
  execFileSync('git', ['-C', f.projectA, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', f.projectA, '-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'add sparse profiles'], { stdio: 'ignore' });

  const unknown = await call('create_task_worktree', { repo_dir: f.projectA, sparse_profile: 'missing-profile' });
  assert.equal(unknown.ok, false, JSON.stringify(unknown));
  assert.equal(f.state.worktreeChanges.length, 0);

  const created = await call('create_task_worktree', { repo_dir: f.projectA, sparse_profile: 'client' });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.created, true);
  assert.equal(created.sparse_profile, 'client');
  assert.equal(fs.existsSync(path.join(created.worktree_path, 'packages', 'app', 'index.ts')), true);
  assert.equal(fs.existsSync(path.join(created.worktree_path, 'packages', 'api', 'index.ts')), false);

  const mismatch = await call('create_task_worktree', { repo_dir: f.projectA, sparse_profile: 'server' });
  assert.equal(mismatch.ok, false, JSON.stringify(mismatch));
});

test('create_task_worktree isolates concurrent base_ref and repo_dir mismatches while deduplicating identical normalized requests', async context => {
  const f = await setupSessionToolsFixture(context);
  execFileSync('git', ['-C', f.projectA, 'checkout', '-qb', 'qa-base-alpha'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(f.projectA, 'alpha-marker.txt'), 'alpha\n');
  execFileSync('git', ['-C', f.projectA, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', f.projectA, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'alpha'], { stdio: 'ignore' });
  execFileSync('git', ['-C', f.projectA, 'checkout', '-q', 'main'], { stdio: 'ignore' });

  execFileSync('git', ['init', '-b', 'main'], { cwd: f.projectB, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: f.projectB, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: f.projectB, stdio: 'ignore' });
  fs.writeFileSync(path.join(f.projectB, 'repo-b-marker.txt'), 'beta\n');
  execFileSync('git', ['add', '.'], { cwd: f.projectB, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init-b'], { cwd: f.projectB, stdio: 'ignore' });

  const callerCall = f.openRuntime('caller-task');
  const [defaultBase, alphaBase] = await Promise.all([
    callerCall('create_task_worktree', { repo_dir: f.projectA }),
    callerCall('create_task_worktree', { repo_dir: f.projectA, base_ref: 'qa-base-alpha' }),
  ]);
  assert.equal(defaultBase.ok, true, JSON.stringify(defaultBase));
  assert.equal(defaultBase.created, true);
  assert.equal(defaultBase.source_branch, 'main');
  assert.equal(alphaBase.ok, false, JSON.stringify(alphaBase));
  assert.equal(alphaBase.errorCode, 'WORKTREE_UNAVAILABLE');

  const sequentialMismatchBase = await callerCall('create_task_worktree', { repo_dir: f.projectA, base_ref: 'qa-base-alpha' });
  assert.equal(sequentialMismatchBase.ok, false, JSON.stringify(sequentialMismatchBase));
  assert.equal(sequentialMismatchBase.errorCode, 'WORKTREE_UNAVAILABLE');

  const sequentialReuse = await callerCall('create_task_worktree', { repo_dir: f.projectA });
  assert.equal(sequentialReuse.ok, true, JSON.stringify(sequentialReuse));
  assert.equal(sequentialReuse.created, false);
  assert.equal(sequentialReuse.worktree_path, defaultBase.worktree_path);

  const idleCall = f.openRuntime('idle-task');
  const [repoA, repoB, duplicateA] = await Promise.all([
    idleCall('create_task_worktree', { repo_dir: f.projectA }),
    idleCall('create_task_worktree', { repo_dir: f.projectB }),
    idleCall('create_task_worktree', { repo_dir: f.projectA }),
  ]);
  assert.equal(repoA.ok, true, JSON.stringify(repoA));
  assert.equal(repoA.created, true);
  assert.equal(repoA.base_repo, f.projectA);
  assert.equal(repoB.ok, false, JSON.stringify(repoB));
  assert.equal(repoB.errorCode, 'WORKTREE_UNAVAILABLE');
  assert.deepEqual(duplicateA, repoA);

  const sequentialMismatchRepo = await idleCall('create_task_worktree', { repo_dir: f.projectB });
  assert.equal(sequentialMismatchRepo.ok, false, JSON.stringify(sequentialMismatchRepo));
  assert.equal(sequentialMismatchRepo.errorCode, 'WORKTREE_UNAVAILABLE');

  const bound = await idleCall('create_task_worktree', { repo_dir: f.projectA });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  assert.equal(bound.created, false);
  assert.equal(bound.worktree_path, repoA.worktree_path);
  assert.deepEqual(f.state.worktreeChanges.filter(id => id === 'idle-task'), ['idle-task']);

  const pinnedCall = f.openRuntime('pinned-task');
  const [sameFirst, sameSecond] = await Promise.all([
    pinnedCall('create_task_worktree', { repo_dir: f.projectA, base_ref: 'qa-base-alpha' }),
    pinnedCall('create_task_worktree', { repo_dir: `${f.projectA}${path.sep}`, base_ref: ' qa-base-alpha ' }),
  ]);
  assert.equal(sameFirst.ok, true, JSON.stringify(sameFirst));
  assert.equal(sameSecond.ok, true, JSON.stringify(sameSecond));
  assert.equal(sameSecond.worktree_path, sameFirst.worktree_path);
  assert.equal(sameFirst.source_branch, 'qa-base-alpha');
  assert.equal(fs.existsSync(path.join(sameFirst.worktree_path, 'alpha-marker.txt')), true);

  const busyCall = f.openRuntime('busy-task');
  const waitingCall = f.openRuntime('waiting-task');
  const [busyAlpha, waitingB] = await Promise.all([
    busyCall('create_task_worktree', { repo_dir: f.projectA, base_ref: 'qa-base-alpha' }),
    waitingCall('create_task_worktree', { repo_dir: f.projectB }),
  ]);
  assert.equal(busyAlpha.ok, true, JSON.stringify(busyAlpha));
  assert.equal(busyAlpha.source_branch, 'qa-base-alpha');
  assert.equal(fs.existsSync(path.join(busyAlpha.worktree_path, 'alpha-marker.txt')), true);
  assert.equal(waitingB.ok, true, JSON.stringify(waitingB));
  assert.equal(fs.existsSync(path.join(waitingB.worktree_path, 'repo-b-marker.txt')), true);
  assert.notEqual(busyAlpha.worktree_path, waitingB.worktree_path);
});

test('create_task_worktree reuses concurrent implicit and explicit requests targeting the same default repo', async t => {
  const f = await setupSessionToolsFixture(t);

  const call1 = f.openRuntime('idle-task');
  const [implicitFirst, explicitSecond] = await Promise.all([
    call1('create_task_worktree', {}),
    call1('create_task_worktree', { repo_dir: f.projectA }),
  ]);
  assert.equal(implicitFirst.ok, true, JSON.stringify(implicitFirst));
  assert.equal(explicitSecond.ok, true, JSON.stringify(explicitSecond));
  assert.equal(explicitSecond.worktree_path, implicitFirst.worktree_path);
  assert.deepEqual(f.state.worktreeChanges.filter(id => id === 'idle-task'), ['idle-task']);

  const call2 = f.openRuntime('pinned-task');
  const [explicitFirst, implicitSecond] = await Promise.all([
    call2('create_task_worktree', { repo_dir: f.projectA }),
    call2('create_task_worktree', {}),
  ]);
  assert.equal(explicitFirst.ok, true, JSON.stringify(explicitFirst));
  assert.equal(implicitSecond.ok, true, JSON.stringify(implicitSecond));
  assert.equal(implicitSecond.worktree_path, explicitFirst.worktree_path);
  assert.deepEqual(f.state.worktreeChanges.filter(id => id === 'pinned-task'), ['pinned-task']);

  const call3 = f.openRuntime('busy-task');
  const [implicitA, explicitB] = await Promise.all([
    call3('create_task_worktree', {}),
    call3('create_task_worktree', { repo_dir: f.projectB }),
  ]);
  assert.equal(implicitA.ok, true, JSON.stringify(implicitA));
  assert.equal(explicitB.ok, false, JSON.stringify(explicitB));
  assert.equal(explicitB.errorCode, 'WORKTREE_UNAVAILABLE');

  const call4 = f.openRuntime('waiting-task');
  const [implicitOk, unknownDir, sparseReq] = await Promise.all([
    call4('create_task_worktree', {}),
    call4('create_task_worktree', { repo_dir: path.join(f.projectA, '..__missing_repo__') }),
    call4('create_task_worktree', { repo_dir: f.projectA, sparse_profile: 'docs-only' }),
  ]);
  assert.equal(implicitOk.ok, true, JSON.stringify(implicitOk));
  assert.equal(unknownDir.ok, false, JSON.stringify(unknownDir));
  assert.equal(unknownDir.errorCode, 'WORKTREE_UNAVAILABLE');
  assert.equal(sparseReq.ok, false, JSON.stringify(sparseReq));
  assert.equal(sparseReq.errorCode, 'WORKTREE_UNAVAILABLE');
});

test('create_task_worktree returns structured error when concurrent reuse detect throws', async t => {
  const f = await setupSessionToolsFixture(t);
  let detectCalls = 0;
  const origDetect = f.worktreeLifecycle.detect.bind(f.worktreeLifecycle);
  f.worktreeLifecycle.detect = async (cwd: string) => {
    detectCalls += 1;
    if (detectCalls === 2) throw new Error('network drive timeout');
    return origDetect(cwd);
  };
  const call = f.openRuntime('idle-task');
  const [first, second] = await Promise.all([
    call('create_task_worktree', {}),
    call('create_task_worktree', { repo_dir: f.projectA }),
  ]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, false, JSON.stringify(second));
  assert.equal(typeof second.errorCode, 'string');
});
