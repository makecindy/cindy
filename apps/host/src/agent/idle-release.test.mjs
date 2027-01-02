import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import {
  noteClaudeSessionTurnState, recordClaudeApiActivity, resetClaudeBackgroundActivityForTests,
} from '../../../desktop/src/main/maker-host/claude-session-background-activity.ts';
import { readHostCollaborationSettings } from '../../../desktop/src/main/maker-host/collaborationSettingsCore.ts';
import { bindImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.ts';
import { createImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.ts';
import { createHostIdleRelease } from './idle-release.ts';

const MINUTE = 60_000;

async function fixture(t, automaticMemoryPressure = () => false) {
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => { if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile; });
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-idle-release-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-idle-release' });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'owner-idle-release',
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, 'owner-idle-release');
  const storage = new OwnerSessionStorage({ db: () => database });
  const clock = { monotonic: 0, wall: Date.parse('2026-11-15T00:00:00Z') };
  const live = new Map();
  const closes = [];
  const lookups = [];
  const maker = {
    listActiveSessions: () => [...live.values()],
    getSession(id) { lookups.push(id); return live.get(id); },
    async closeSessionIfCurrent(session, reason, options) {
      closes.push({ id: session.id, reason, options });
      if (live.get(session.id) !== session) return 'not-current';
      if (options?.onlyIfIdle && !(await session.closeIfIdle())) return 'busy';
      live.delete(session.id);
      return 'closed';
    },
  };
  const queued = new Map();
  const coordinator = new AgentInputCoordinator({
    sendToAgent: async () => 'accepted', steerToAgent: async () => {}, abortSession: async () => {},
    isTurnRunning: () => false, getTurnGeneration: () => 0, hasPendingInteraction: () => false,
    getAgentKind: () => 'claude-code', getSdkSessionId: async () => undefined,
    hasAssistantProgressAfter: async () => false, createUserMessage: async () => undefined,
    touchUserSend: async () => {}, emitProjection: () => {}, persistQueueSnapshot: async () => {},
    loadQueueSnapshot: async id => queued.get(id) ?? [], getPersistedClientIds: async () => new Set(),
  });
  const running = new Set();
  const interactions = new Set();
  let claudeMinutes = 30;
  const pendingReports = new Set();
  const orcaBroadcasts = [];
  const orcaHold = { held: false };
  const release = createHostIdleRelease({
    coordinator, getMaker: () => maker,
    isTurnPendingCompletion: id => running.has(id),
    hasPendingInteraction: id => interactions.has(id),
    readClaudeMinutes: () => claudeMinutes,
    automaticMemoryPressure,
    readOrcaWorkerIdleMinutes: async () => (await readHostCollaborationSettings(profile)).workerIdleReleaseMinutes,
    hasPendingOrcaWorkerReport: id => pendingReports.has(id),
    assertOrcaWriteAllowed() {
      if (orcaHold.held) throw Object.assign(new Error('profile held for Desktop'), { code: 'PRECONDITION_FAILED' });
    },
    publishOrcaWorkerChanged: leadSessionId => orcaBroadcasts.push(leadSessionId),
    clock: { monotonic: () => clock.monotonic, wall: () => clock.wall },
  });
  t.after(async () => {
    release.stop();
    resetClaudeBackgroundActivityForTests();
    clearCurrentDbClient(); await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    rmSync(root, { recursive: true, force: true });
  });
  async function task(id, agentKind) {
    const dbKind = agentKind === 'claude-code' ? 'cc' : agentKind;
    await storage.create({ id, title: id, agentKind, model: 'model', workDir: root });
    opened.db.prepare('UPDATE sessions SET sdk_session_id = ?, updated_at = ?, last_turn_ended_at = ?, user_send_at = ? WHERE id = ?')
      .run(`native-${id}`, clock.wall, clock.wall, clock.wall, id);
    assert.equal(opened.db.prepare('SELECT agent_kind FROM sessions WHERE id = ?').get(id).agent_kind, dbKind);
    let generation = 0;
    const listeners = new Set();
    const session = {
      id, agentKind, remoteHostId: null, agentDeviceId: null, sdkSessionId: `native-${id}`,
      tasks: [], turnRunning: false,
      getStatus: () => 'active', getTurnGeneration: () => generation,
      isTurnRunning: () => session.turnRunning, listBackgroundTasks: () => session.tasks,
      countPendingWakeContinuations: () => 0, manageAsyncUserQuestions: () => ({ questions: [] }),
      canResumeAfterClose: () => true, hasStartedClosing: () => false,
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      closeIfIdle: async () => true, close: async () => {}, hasLiveBackgroundWork: async () => false,
      startTurn() { generation += 1; for (const listener of listeners) listener({ type: 'status', data: { isRunning: true } }); },
    };
    live.set(id, session);
    return session;
  }
  let orcaTeamReady = false;
  async function orcaWorker(id, agentKind, { status = 'done', executionDeviceId = null } = {}) {
    if (!orcaTeamReady) {
      await storage.create({ id: 'lead', title: 'lead', agentKind: 'claude-code', model: 'model', workDir: root });
      opened.db.prepare("INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES ('team-1', 'lead', 'active', ?, ?)")
        .run(clock.wall, clock.wall);
      orcaTeamReady = true;
    }
    const session = await task(id, agentKind);
    opened.db.prepare("UPDATE sessions SET orca_role = 'worker' WHERE id = ?").run(id);
    opened.db.prepare(`INSERT INTO orca_workers (id, team_id, session_id, status, execution_device_id, created_at, updated_at)
      VALUES (?, 'team-1', ?, ?, ?, ?, ?)`).run(`w-${id}`, id, status, executionDeviceId, clock.wall, clock.wall);
    return session;
  }
  const workerRow = id => opened.db.prepare('SELECT status, idle_since AS idleSince, updated_at AS updatedAt FROM orca_workers WHERE session_id = ?').get(id);
  function saveCollaborationSettings(overrides) {
    writeFileSync(path.join(profile, 'collaboration-settings.json'), JSON.stringify(overrides));
  }
  function pass(ms) { clock.monotonic += ms; clock.wall += ms; }
  const released = () => closes.filter(close => !live.has(close.id)).map(close => close.id).sort();
  return { db: opened.db, task, pass, release, closes, released, queued, running, interactions, live, lookups,
    orcaWorker, workerRow, saveCollaborationSettings, pendingReports, orcaBroadcasts, orcaHold,
    now: () => clock.wall,
    setClaudeMinutes(minutes) { claudeMinutes = minutes; } };
}

test('idle release only checks resident runtimes and includes them again after reload', async t => {
  const f = await fixture(t);
  const pi = await f.task('pi', 'pi');
  const worker = await f.orcaWorker('worker', 'codex');
  f.live.clear();
  await f.task('other', 'pi');
  f.pass(31 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['other']);
  assert.ok(!f.lookups.includes('pi') && !f.lookups.includes('worker'));
  f.live.set(pi.id, pi);
  f.live.set(worker.id, worker);
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['other', 'pi', 'worker']);
});

test('idle release: ordinary Claude, Codex and Pi tasks release their runtimes after 30 idle minutes, idle-only and resumable', async t => {
  const f = await fixture(t);
  await f.task('claude', 'claude-code');
  await f.task('plugin', 'claude-code');
  f.db.prepare("UPDATE sessions SET source = 'plugin', hidden_at = 1, status = 'archived' WHERE id = 'plugin'").run();
  await f.task('codex', 'codex');
  await f.task('pi', 'pi');
  await f.release.scanNow();
  f.pass(29 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), [], 'not before 30 minutes');
  f.pass(2 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['claude', 'codex', 'pi', 'plugin']);
  for (const close of f.closes) {
    assert.equal(close.reason, 'runtime-refresh', 'a transient close: task resources and native identity stay');
    assert.deepEqual(close.options, { onlyIfIdle: true });
  }
});

test('idle release: system memory pressure reclaims idle Codex and ACP runtimes only after five minutes', async t => {
  let pressured = true;
  const f = await fixture(t, () => pressured);
  await f.task('codex', 'codex');
  await f.task('acp', 'acp');
  await f.task('claude', 'claude-code');
  await f.task('pi', 'pi');
  await f.release.scanNow();
  f.pass(5 * MINUTE - 1);
  await f.release.scanNow();
  assert.deepEqual(f.released(), []);
  pressured = false;
  f.pass(1);
  await f.release.scanNow();
  assert.deepEqual(f.released(), []);
  pressured = true;
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['acp', 'codex']);
});

test('idle release: an ACP engine that asks for a refresh is released once its interaction settles', async t => {
  const f = await fixture(t, () => false);
  const engine = await f.task('acp-refresh', 'acp');
  await f.task('acp-other', 'acp');
  engine.isRuntimeRefreshRequested = () => true;
  f.interactions.add('acp-refresh');
  await f.release.scanNow();
  assert.deepEqual(f.released(), []);
  f.interactions.delete('acp-refresh');
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['acp-refresh']);
  assert.deepEqual(f.closes, [{ id: 'acp-refresh', reason: 'runtime-refresh', options: { onlyIfIdle: true } }]);
});

test('idle release: the Claude override in the profile root shortens Claude only', async t => {
  const f = await fixture(t);
  f.setClaudeMinutes(5);
  await f.task('claude', 'claude-code');
  await f.task('codex', 'codex');
  await f.release.scanNow();
  f.pass(6 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['claude']);
});

test('idle release: queued input, a settling turn, a pending interaction, a background task or Claude background activity keep the runtime', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-15T00:00:00Z') });
  const f = await fixture(t);
  const queued = await f.task('queued', 'claude-code');
  f.queued.set('queued', [{ clientId: 'next', text: 'next', persistedContent: 'next', model: 'model', effort: 'medium',
    permissionMode: 'default', workingDir: '/repo',
    chatMessage: { clientId: 'next', role: 'user', content: 'next', isStreaming: false, createdAt: '2026-11-15T00:00:00.000Z' },
    createOpts: { agentKind: 'claude-code', workingDir: '/repo', model: 'model', effort: 'medium', permissionMode: 'default' } }]);
  await f.task('settling', 'codex');
  f.running.add('settling');
  await f.task('asking', 'codex');
  f.interactions.add('asking');
  const background = await f.task('background', 'codex');
  background.tasks = [{ taskId: 'build' }];
  await f.task('subagent', 'claude-code');
  noteClaudeSessionTurnState('subagent', true);
  noteClaudeSessionTurnState('subagent', false);
  t.mock.timers.tick(5_000);
  recordClaudeApiActivity('native-subagent', 'subagent');
  await f.release.scanNow();
  f.pass(31 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), [], 'every runtime is kept');
  assert.ok(queued, 'the queued task has a live runtime');
});

test('idle release: a release waits for the task\'s send lock and leaves a runtime whose send started meanwhile', async t => {
  const f = await fixture(t);
  const session = await f.task('sending', 'claude-code');
  await f.release.scanNow();
  f.pass(31 * MINUTE);
  let releaseLock;
  const held = new Promise(resolve => { releaseLock = resolve; });
  const sending = withSendToSessionLock('sending', async () => { await held; session.startTurn(); });
  const scanning = f.release.scanNow();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.closes, [], 'the release waits for the send that holds the lock');
  releaseLock();
  await sending;
  await scanning;
  assert.deepEqual(f.released(), [], 'the send started a new turn: the runtime stays');
});

test('idle release: hidden, remote, other-computer, Orca and goal tasks keep their runtimes', async t => {
  const f = await fixture(t);
  const scoped = {
    hidden: "UPDATE sessions SET hidden_at = 1 WHERE id = ?",
    remote: "UPDATE sessions SET remote_host_id = 'ssh-host' WHERE id = ?",
    device: "UPDATE sessions SET agent_device_id = 'other-computer' WHERE id = ?",
    orca: "UPDATE sessions SET orca_role = 'worker' WHERE id = ?",
    goal: "INSERT INTO session_goals (session_id, objective, status, agent_kind, started_at, updated_at) VALUES (?, 'ship it', 'active', 'cc', 0, 0)",
  };
  const kept = [];
  for (const [scope, sql] of Object.entries(scoped)) {
    for (const agentKind of ['claude-code', 'codex', 'pi']) {
      if (agentKind === 'pi' && scope === 'goal') continue;
      const id = `${scope}-${agentKind}`;
      await f.task(id, agentKind);
      f.db.prepare(sql).run(id);
      kept.push(id);
    }
  }
  await f.task('ordinary', 'claude-code');
  await f.release.scanNow();
  f.pass(31 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['ordinary'], 'only the ordinary task releases its runtime');
  for (const id of kept) assert.ok(f.live.has(id), `${id} keeps its runtime`);
});

test('idle release: ACP release after 30 idle minutes reclaims archived, plugin and scheduler lanes while preserving active PR-follow schedules', async t => {
  const f = await fixture(t);
  await f.task('acp-idle', 'acp');
  await f.task('acp-archived', 'acp');
  f.db.prepare("UPDATE sessions SET status = 'archived' WHERE id = 'acp-archived'").run();
  await f.task('acp-plugin', 'acp');
  f.db.prepare("UPDATE sessions SET source = 'plugin', hidden_at = 1 WHERE id = 'acp-plugin'").run();
  await f.task('acp-plugin-archived', 'acp');
  f.db.prepare("UPDATE sessions SET source = 'plugin', hidden_at = 1, status = 'archived' WHERE id = 'acp-plugin-archived'").run();
  await f.task('acp-hidden-desktop', 'acp');
  f.db.prepare("UPDATE sessions SET hidden_at = 1 WHERE id = 'acp-hidden-desktop'").run();
  await f.task('acp-scheduler', 'acp');
  f.db.prepare("UPDATE sessions SET source = 'scheduler' WHERE id = 'acp-scheduler'").run();
  await f.task('acp-deleted', 'acp');
  f.db.prepare("UPDATE sessions SET status = 'deleted' WHERE id = 'acp-deleted'").run();
  await f.task('acp-pr-follow', 'acp');
  f.db.prepare(`
    INSERT INTO schedules (id, name, prompt, kind, cron_expr, timezone, recurring, manual, interval_ms, agent_kind, target_session_id, pr_trigger, status, created_at, updated_at)
    VALUES ('sched-pr', 'PR #1', 'check PR', 'cron', '*/5 * * * *', 'UTC', 1, 0, 300000, 'acp', 'acp-pr-follow', '{"repo":"o/r","pr":1}', 'active', 0, 0)
  `).run();
  await f.release.scanNow();
  f.pass(29 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), [], 'ACP task is kept below 30 idle minutes');
  f.pass(2 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(
    f.released(),
    ['acp-archived', 'acp-idle', 'acp-plugin', 'acp-plugin-archived', 'acp-pr-follow', 'acp-scheduler'],
  );
  for (const close of f.closes) {
    assert.equal(close.reason, 'runtime-refresh');
    assert.deepEqual(close.options, { onlyIfIdle: true });
  }
  assert.equal(f.db.prepare("SELECT status FROM schedules WHERE id = 'sched-pr'").get().status, 'active');
  assert.ok(f.live.has('acp-hidden-desktop'), 'hidden desktop ACP task stays excluded');
  assert.ok(!f.live.has('acp-scheduler'), 'scheduler-source ACP task releases its runtime');
  assert.ok(f.live.has('acp-deleted'), 'deleted ACP task stays excluded');
});

test('idle release: a bot-bound task with a pending async question keeps its runtime past the ordinary cap', async t => {
  const f = await fixture(t);
  const session = await f.task('bot-pending', 'claude-code');
  f.db.prepare(`INSERT INTO bot_profiles (id, display_name, status, created_at, updated_at)
    VALUES ('bot-1', 'Bot', 'active', 0, 0)`).run();
  f.db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at)
    VALUES ('link-bot-pending', 'bot-1', 'bot-pending', 'canonical', 0)`).run();
  session.manageAsyncUserQuestions = () => ({
    questions: [{ request_id: 'q-pending', question: 'Choose one', status: 'pending' }],
  });
  await f.release.scanNow();
  f.pass(31 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), [], 'kept before the ordinary pending question cap');
  f.pass(120 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), [], 'bot-bound pending question stays protected past the ordinary cap');
  f.pass(240 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), [], 'bot-bound pending question remains protected');
});

test('idle release: a bot-bound task with in-flight IM input keeps its runtime until the input clears', async t => {
  const f = await fixture(t);
  await f.task('bot-input', 'claude-code');
  f.db.prepare(`INSERT INTO bot_profiles (id, display_name, status, created_at, updated_at)
    VALUES ('bot-1', 'Bot', 'active', 0, 0)`).run();
  f.db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at)
    VALUES ('link-bot-input', 'bot-1', 'bot-input', 'canonical', 0)`).run();
  const pendingInput = new Set(['bot-input']);
  const unbind = bindImRuntimePorts({
    sessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} },
  });
  const orchestrator = createImOrchestrator({
    channel: 'slack',
    im: { getStatus: () => ({ kind: 'disconnected' }), onMessage: () => () => {} },
    output: { kind: 'chunked-text' },
    config: { agentKind: 'claude-code', defaultModel: 'model', defaultPermissionMode: 'default' },
    ui: { thread: undefined },
    sessions: {
      source: 'slack',
      sessionIdFor: (botContextId, userId, scopeKey) => `${botContextId}:${userId}:${scopeKey ?? ''}`,
      defaultTitle: () => 'Task',
      ensureWorkingDir: () => '/tmp',
      extraInsertColumns: () => ({}),
    },
    processingEmoji: '',
    buildVendorOptions: () => ({}),
  }, { instanceKey: 'slack#idle-release-test' });
  orchestrator.turnRunner.hasPendingSessionInput = id => pendingInput.has(id);
  t.after(() => {
    orchestrator.unregister();
    unbind();
  });
  await f.release.scanNow();
  f.pass(31 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), [], 'in-flight bot input keeps the runtime past the idle window');
  pendingInput.clear();
  await f.release.scanNow();
  f.pass(29 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), [], 'the idle window restarts after the in-flight input clears');
  f.pass(2 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['bot-input']);
});

test('idle release: finished Orca Workers on all four engines release their runtimes after the default 30 idle minutes', async t => {
  const f = await fixture(t);
  await f.orcaWorker('worker-claude', 'claude-code');
  await f.orcaWorker('worker-codex', 'codex', { status: 'idle' });
  await f.orcaWorker('worker-pi', 'pi');
  await f.orcaWorker('worker-acp', 'acp', { status: 'error' });
  await f.release.scanNow();
  f.pass(29 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), [], 'not before 30 minutes');
  f.pass(2 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['worker-acp', 'worker-claude', 'worker-codex', 'worker-pi']);
  for (const close of f.closes) {
    assert.equal(close.reason, 'runtime-refresh', 'a transient close: the worktree and native identity stay');
    assert.deepEqual(close.options, { onlyIfIdle: true });
  }
  for (const id of ['worker-claude', 'worker-codex', 'worker-pi']) {
    assert.deepEqual(f.workerRow(id), { status: 'idle', idleSince: f.now(), updatedAt: f.now() });
  }
  assert.deepEqual(f.workerRow('worker-acp'), { status: 'error', idleSince: f.now(), updatedAt: f.now() },
    'a failed Worker keeps showing its failure after the runtime is released');
  assert.deepEqual(f.orcaBroadcasts, ['lead', 'lead', 'lead', 'lead']);
});

test('idle release: an explicitly saved zero keeps finished Orca Workers, other saved keys keep the 30-minute default', async t => {
  const f = await fixture(t);
  await f.orcaWorker('worker', 'claude-code');
  f.saveCollaborationSettings({ workerIdleReleaseMinutes: 0 });
  await f.release.scanNow();
  f.pass(121 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.closes, [], 'auto-release is off');
  assert.equal(f.workerRow('worker').idleSince, null);

  f.saveCollaborationSettings({ workerSoftLimit: 3 });
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['worker']);
});

test('idle release: Orca Workers that run on another computer are neither closed nor rewritten', async t => {
  const f = await fixture(t);
  await f.orcaWorker('assigned', 'claude-code', { executionDeviceId: 'other-computer' });
  await f.orcaWorker('device', 'codex');
  f.db.prepare("UPDATE sessions SET agent_device_id = 'other-computer' WHERE id = 'device'").run();
  await f.orcaWorker('remote', 'pi');
  f.db.prepare("UPDATE sessions SET remote_host_id = 'ssh-host' WHERE id = 'remote'").run();
  const before = ['assigned', 'device', 'remote'].map(f.workerRow);
  f.pass(31 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.closes, []);
  assert.deepEqual(['assigned', 'device', 'remote'].map(f.workerRow), before);
  assert.deepEqual(f.orcaBroadcasts, []);
});

test('idle release: a Worker whose report has not reached the Lead keeps its runtime and is deferred', async t => {
  const f = await fixture(t);
  await f.orcaWorker('reporting', 'claude-code');
  f.pendingReports.add('reporting');
  f.pass(31 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.closes, []);
  assert.deepEqual(f.workerRow('reporting'), { status: 'done', idleSince: null, updatedAt: f.now() });

  f.pendingReports.delete('reporting');
  f.pass(29 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.closes, [], 'the deferral restarts the idle period');
  f.pass(2 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['reporting']);
});

test('idle release: while the profile is held for Desktop the Orca watcher neither closes nor writes', async t => {
  const f = await fixture(t);
  const session = await f.orcaWorker('held', 'claude-code');
  session.turnRunning = true;
  await f.orcaWorker('idle', 'codex');
  const before = ['held', 'idle'].map(f.workerRow);
  f.orcaHold.held = true;
  f.pass(31 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.closes, []);
  assert.deepEqual(['held', 'idle'].map(f.workerRow), before);
  assert.ok(f.live.has('idle'));
});

test('idle release: a Worker waiting on an unanswered question gets the longer question window', async t => {
  const f = await fixture(t);
  const session = await f.orcaWorker('asking', 'claude-code');
  session.manageAsyncUserQuestions = () => ({ questions: [{ status: 'pending' }] });
  f.pass(119 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.closes, []);
  f.pass(2 * MINUTE);
  await f.release.scanNow();
  assert.deepEqual(f.released(), ['asking']);
});

test('idle release: a deferral never overwrites a Worker row the user acknowledged meanwhile', async t => {
  const f = await fixture(t);
  const session = await f.orcaWorker('acknowledged', 'claude-code');
  f.pass(31 * MINUTE);
  const acknowledgedAt = f.now() - 1;
  session.hasLiveBackgroundWork = async () => {
    f.db.prepare("UPDATE orca_workers SET status = 'idle', idle_since = ?, updated_at = ? WHERE session_id = 'acknowledged'")
      .run(acknowledgedAt, acknowledgedAt);
    return true;
  };
  await f.release.scanNow();
  assert.deepEqual(f.closes, []);
  assert.deepEqual(f.workerRow('acknowledged'), { status: 'idle', idleSince: acknowledgedAt, updatedAt: acknowledgedAt },
    'the acknowledgement keeps its own receipt');
});

test('idle release: a Worker whose task turned active after the scan listed it keeps its runtime', async t => {
  const f = await fixture(t);
  const session = await f.orcaWorker('resumed', 'codex');
  f.pass(31 * MINUTE);
  session.hasLiveBackgroundWork = async () => {
    f.db.prepare("UPDATE sessions SET last_turn_ended_at = ? WHERE id = 'resumed'").run(f.now());
    return false;
  };
  await f.release.scanNow();
  assert.deepEqual(f.closes, []);
  assert.equal(f.workerRow('resumed').idleSince, null);
});
