/**
 * 测试价值
 * - 生产入口与可观察结果：经真实 createHostDeviceLink + loopback relay + DeviceLinkClient 驱动 Node Host 的
 *   Maker 可观测性、上下文压缩/预算与侧栏分支（side-chat）通道，验证返回结构、SQLite 持久化、push 广播、参数校验与错误码、
 *   以及 coexistence plan A（profileHold）期间只读放行、写入拒绝。
 * - Bug／规则依据：architecture-invariants.md §5（共用主体与双启动器）、engineering-conventions.md §2 / §3.2 / §3.3、
 *   remote-and-mobile-adaptation.md（device-link 通道与 profileHold 边界）。
 * - 现有覆盖缺口：device-link.test.mjs 尚未覆盖 PR C 新接线的 12 条 Maker observability / compaction / budget / side-chat 通道
 *   及 linked side-chat archive 完整回滚/清理链路。
 * - 最小失败输入：未注册对应 channel 时 DeviceLinkClient.invoke 返回 NOT_FOUND / UNSUPPORTED_CAPABILITY；
 *   写通道漏检 profileHold 时在桌面持锁期间仍写入 DB/触发压缩。
 * - tier：unit（@cindy/host 默认单测，单文件独立 loopback + 临时 SQLite DB，全部进程内隔离）。
 * - 实测耗时：node --test src/device-link-maker-observability.test.mjs 约 5.6s（含 tsx 加载，2 条用例共 238ms）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import {
  DeviceLinkClient,
  DL_HISTORY_QUERY_CHANNEL,
  PROTOCOL_VERSION,
} from '@cindy/device-link';
import { createHostDeviceLink } from './device-link.ts';
import { createHostService } from './service.mjs';
import { createEventHub } from './events.mjs';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { createHostSessionUpdate } from './agent/session-update.ts';
import { createHostTaskRestore } from './agent/task-restore.ts';
import { createInputQueue } from './agent/input-queue.mjs';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../desktop/src/main/localDb/client/current.ts';
import { reconcileStrandedOrcaLeads } from '../../desktop/src/main/localDb/orcaStrandedLeadReconcile.ts';
import { getSessionRowSnapshotStrict } from '../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import { setSessionRouteLockImplementation, withSessionRouteLock } from '../../desktop/src/main/localDb/sessionRouteLock.ts';
import { evaluateOrcaDeliveryScope } from '../../desktop/src/main/maker-ipc/orcaTeamService.ts';
import { createOrcaTeamEnd } from '../../desktop/src/main/maker-ipc/orcaTeamEnd.ts';
import { clearSessionProvider, getSessionProvider } from '../../desktop/src/main/maker-host/session-provider-store.ts';
import { withSendToSessionLock } from '../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import {
  agentInputQueueSnapshots,
  botProfiles,
  botSessionLinks,
  messages,
  orcaTeams,
  orcaWorkers,
  recentWorkdirs,
  sessions,
} from '../../desktop/src/main/localDb/schema.ts';
import {
  clearClaudeSessionBackgroundActivity,
  noteClaudeSessionTurnState,
  recordClaudeApiActivity,
  resetClaudeBackgroundActivityForTests,
} from '../../desktop/src/main/maker-host/claude-session-background-activity.ts';
import {
  readSessionContextWindowBudget,
  writeSessionContextWindowBudget,
} from '../../desktop/src/main/maker-host/session-context-budget-store.ts';
import { createSessionContextBudget } from '../../desktop/src/main/maker-host/sessionContextBudgetCore.ts';
import { getActiveCatalog, setActiveCatalog } from '../../desktop/src/main/maker-host/active-catalog.ts';
import { writeMemorySetting } from '../../desktop/src/main/maker-host/memory-settings-store.ts';
import { createForkOrchestration } from '../../desktop/src/main/maker-orchestration/forkCore.ts';
import { getDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.ts';
import { MAKER_INVOKE } from '../../desktop/src/main/maker-ipc/channels.ts';

async function createObservabilityFixture(t) {
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => {
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-observability-'));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  const ownerId = `owner-obs-${randomUUID().slice(0, 8)}`;
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(root, 'app-data'));
  setSessionRouteLockImplementation(withSendToSessionLock);

  const sqlite = new Database(':memory:');
  for (const table of [
    sessions,
    messages,
    orcaTeams,
    orcaWorkers,
    botProfiles,
    botSessionLinks,
    recentWorkdirs,
    agentInputQueueSnapshots,
  ]) {
    const columns = Object.values(getTableColumns(table)).map(
      (column) => `"${column.name}" ${column.getSQLType()}`,
    );
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  sqlite.exec(`CREATE TABLE shared_task_events (
    shared_task_id TEXT, session_id TEXT, revision INTEGER,
    kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER,
    PRIMARY KEY (shared_task_id, kind, revision)
  )`);
  const database = createDbClientForHandle({
    db: sqlite,
    drizzle: drizzle(sqlite),
    dispose: async () => sqlite.close(),
  });
  setCurrentDbClient(database, ownerId);
  t.after(async () => {
    clearClaudeSessionBackgroundActivity('sess-cc');
    clearCurrentDbClient();
    await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const outputFile = path.join(root, 'bg-task.output');
  fs.writeFileSync(outputFile, 'line-1\nline-2\nfinal-output\n', 'utf8');

  const now = Date.now();
  await database.drizzle.insert(sessions).values([
    {
      id: 'sess-cc',
      title: 'Claude Task',
      workingDir: root,
      model: 'claude-sonnet',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      sdkSessionId: 'sdk-cc-1',
      agentKind: 'cc',
      workspaceKind: 'project',
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
      lastTurnEndedAt: now - 1_000,
    },
    {
      id: 'sess-pi',
      title: 'Pi Task',
      workingDir: root,
      model: 'claude-sonnet',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      sdkSessionId: 'sdk-pi-1',
      agentKind: 'pi',
      workspaceKind: 'project',
      createdAt: now - 4_000,
      updatedAt: now - 4_000,
      lastTurnEndedAt: now - 500,
    },
    {
      id: 'sess-codex',
      title: 'Codex Task',
      workingDir: root,
      model: 'codex-model',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      sdkSessionId: 'sdk-codex-1',
      agentKind: 'codex',
      workspaceKind: 'project',
      createdAt: now - 3_000,
      updatedAt: now - 3_000,
    },
    {
      id: 'side-promoted',
      title: 'Promoted Side Chat',
      workingDir: root,
      model: 'claude-sonnet',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      source: 'side-chat',
      parentSessionId: 'sess-cc',
      sideChatPromoted: true,
      sideChatClosePending: false,
      sdkSessionId: 'sdk-side-1',
      agentKind: 'cc',
      workspaceKind: 'project',
      createdAt: now - 2_000,
      updatedAt: now - 2_000,
    },
    {
      id: 'side-attached',
      title: 'Attached Side Chat',
      workingDir: root,
      model: 'claude-sonnet',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      source: 'side-chat',
      parentSessionId: 'sess-cc',
      sideChatPromoted: false,
      sideChatClosePending: false,
      sdkSessionId: 'sdk-side-2',
      agentKind: 'cc',
      workspaceKind: 'project',
      createdAt: now - 1_500,
      updatedAt: now - 1_500,
    },
    {
      id: 'sess-review',
      title: 'Review Task',
      workingDir: root,
      model: 'claude-sonnet',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      source: 'review',
      sdkSessionId: 'sdk-review-1',
      agentKind: 'cc',
      workspaceKind: 'project',
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
    },
    {
      id: 'sess-acp',
      title: 'ACP Session',
      workingDir: root,
      model: 'acp-model',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      sdkSessionId: 'sdk-acp-1',
      agentKind: 'acp',
      workspaceKind: 'project',
      createdAt: now - 900,
      updatedAt: now - 900,
    },
    {
      id: 'sess-cc-cold',
      title: 'Cold Claude Session',
      workingDir: root,
      model: 'claude-sonnet',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      sdkSessionId: 'sdk-cc-cold-1',
      agentKind: 'cc',
      workspaceKind: 'project',
      createdAt: now - 800,
      updatedAt: now - 800,
    },
  ]);

  await database.drizzle.insert(messages).values([
    {
      id: 'msg-u1',
      sessionId: 'sess-cc',
      clientId: 'client-u1',
      role: 'user',
      content: 'Check deployment history',
      createdAt: now - 4_000,
    },
    {
      id: 'msg-a1',
      sessionId: 'sess-cc',
      clientId: 'client-a1',
      role: 'assistant',
      content: 'Deployment succeeded cleanly.',
      agentMeta: JSON.stringify({ uuid: 'claude-uuid-1' }),
      createdAt: now - 3_000,
    },
  ]);

  const baseCatalog = getActiveCatalog();
  const sampleProvider = baseCatalog.providers[0];
  setActiveCatalog({
    ...baseCatalog,
    providers: [
      {
        ...sampleProvider,
        id: 'prov-main',
        name: 'Main Provider',
        source: 'user',
        connected: true,
        agents: ['claude-code', 'pi', 'codex'],
        routing: { 'claude-code': {}, pi: {}, codex: {} },
        models: {
          'claude-code': [
            {
              id: 'claude-sonnet',
              name: 'Claude Sonnet',
              contextWindow: 200_000,
              contextWindowMax: 1_000_000,
              contextWindowVerified: true,
            },
          ],
          pi: [
            {
              id: 'claude-sonnet',
              name: 'Claude Sonnet',
              contextWindow: 200_000,
              contextWindowMax: 1_000_000,
              contextWindowVerified: true,
            },
          ],
          codex: [
            {
              id: 'codex-model',
              name: 'Codex Model',
              contextWindow: 128_000,
              contextWindowMax: 256_000,
              contextWindowVerified: true,
            },
          ],
        },
      },
    ],
  });
  t.after(() => setActiveCatalog(baseCatalog));

  const compactCalls = [];
  const sentTurns = [];
  const archiveCleanups = [];
  const createdSessions = [];
  const closedSessionInstances = [];
  let onFinishSideChatArchive = null;
  let onRestoreClaudeForContextUsage = null;
  let onCreateSession = null;
  let onProfileHoldCheck = null;
  let ccTurnRunning = false;
  let held = null;

  const liveSessions = new Map([
    [
      'sess-cc',
      {
        id: 'sess-cc',
        agentKind: 'claude-code',
        remoteHostId: null,
        capabilities: { manualCompact: { supported: false } },
        listBackgroundTasks: () => [
          { taskId: 'bg-1', title: 'Build app', outputFile, taskType: 'local_bash' },
        ],
        countPendingWakeContinuations: () => 2,
        isTurnRunning: () => ccTurnRunning,
        getContextUsage: async () => ({
          categories: [{ name: 'System prompt', tokens: 1200, color: '#888' }],
          totalTokens: 4200,
          maxTokens: 200_000,
          rawMaxTokens: 200_000,
          percentage: 2.1,
          model: 'claude-sonnet',
          isAutoCompactEnabled: true,
          memoryFiles: [],
          mcpTools: [],
          agents: [],
        }),
        send: async (msg) => {
          sentTurns.push({ sessionId: 'sess-cc', msg });
        },
      },
    ],
    [
      'sess-pi',
      {
        id: 'sess-pi',
        agentKind: 'pi',
        remoteHostId: null,
        capabilities: { manualCompact: { supported: true } },
        listBackgroundTasks: () => [],
        countPendingWakeContinuations: () => 0,
        isTurnRunning: () => false,
        compactSession: async (instructions, beforeDelivery) => {
          await beforeDelivery?.();
          compactCalls.push({ sessionId: 'sess-pi', instructions });
          return { tokensBefore: 80_000, summary: 'Compacted summary' };
        },
      },
    ],
    [
      'sess-codex',
      {
        id: 'sess-codex',
        agentKind: 'codex',
        remoteHostId: null,
        capabilities: { manualCompact: { supported: false } },
        listBackgroundTasks: () => [],
        countPendingWakeContinuations: () => 0,
        isTurnRunning: () => false,
      },
    ],
    [
      'sess-acp',
      {
        id: 'sess-acp',
        agentKind: 'acp',
        remoteHostId: null,
        // Stale pre-restore snapshot: available_commands_update has not arrived yet.
        capabilities: { manualCompact: { supported: false } },
        listBackgroundTasks: () => [],
        countPendingWakeContinuations: () => 0,
        isTurnRunning: () => false,
        compactSession: async (instructions, beforeDelivery) => {
          await beforeDelivery?.();
          if (instructions) {
            throw Object.assign(new Error('Focus instructions are not supported by ACP compact'), {
              name: 'NotSupportedError',
              capability: 'manualCompact',
            });
          }
          compactCalls.push({ sessionId: 'sess-acp', instructions });
          return { tokensBefore: 9_000, tokensAfter: 2_500, noop: false };
        },
      },
    ],
  ]);

  const maker = {
    getSession: (id) => liveSessions.get(id),
    listActiveSessions: () => [...liveSessions.values()],
    createSession: async (opts) => {
      if (onCreateSession) await onCreateSession(opts);
      const created = {
        id: opts.id,
        agentKind: opts.agentKind,
        remoteHostId: null,
        capabilities: { manualCompact: { supported: false } },
        listBackgroundTasks: () => [],
        countPendingWakeContinuations: () => 0,
        isTurnRunning: () => false,
        onEvent: () => () => {},
        getContextUsage: async () => ({ totalTokens: 777, maxTokens: 200_000 }),
      };
      liveSessions.set(opts.id, created);
      createdSessions.push(created);
      return created;
    },
    closeSession: async (id) => {
      liveSessions.delete(id);
    },
    closeSessionIfCurrent: async (session) => {
      closedSessionInstances.push(session);
      if (liveSessions.get(session.id) === session) {
        liveSessions.delete(session.id);
        return true;
      }
      return false;
    },
    getAgentMemoryStatus: async (agentKind) => ({
      agentKind,
      enabled: true,
      supported: true,
      effective: 'immediate',
    }),
    forkSdkSession: async (agentKind, opts) => ({
      newSdkSessionId: `forked-${agentKind}-${opts.sourceSdkSessionId}`,
      uuidMap: new Map([['claude-uuid-1', 'claude-uuid-forked-1']]),
    }),
  };

  const hub = createEventHub();
  const readRow = async (id) => {
    const [row] = await database.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    return row ?? null;
  };
  const inputQueue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    readSession: readRow,
    admitLocalRoute: async () => {},
    hub,
    persistMessage: async () => {},
  });

  const taskRestore = createHostTaskRestore({
    getOwner: () => database,
    publish: (event) => hub.publish(event),
  });
  const updateSession = createHostSessionUpdate({
    isBusyForArchive: () => false,
    restoreTaskToActive: (id, opts) => taskRestore.restoreTaskToActive(id, opts),
    persistSessionFields: async (id, patch) => {
      if ('contextWindowBudget' in patch) {
        writeSessionContextWindowBudget(id, patch.contextWindowBudget ?? null);
      }
      hub.publish({ type: 'session_changed', action: 'update', sessionId: id, patch });
    },
    publish: (event) => hub.publish(event),
    setModel: async () => ({}),
    move: {
      lookupSessionWorktreeBinding: () => null,
      closeIdleSessionForMove: async () => true,
      broadcastRecentWorkdirsChanged: () => {},
    },
  });

  const service = createHostService({
    profileHold: () => held,
    updateSession,
    getSession: readRow,
  });

  const budgetCore = createSessionContextBudget({
    resolveContextProviderId: (_catalog, _agent, providerId) => providerId ?? 'prov-main',
    readSessionContextWindowBudget,
    logger: { warn() {} },
  });

  const hostFork = createForkOrchestration({
    forkLocalSdkSession: (agentKind, opts) => maker.forkSdkSession(agentKind, opts),
    resolveHandoffWindow: async () => 200_000,
  });

  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop'] });
  t.after(() => relay.close());
  const hostOnlineWaiters = [];
  const createWebSocket = (address, headers) => {
    const ws = new WebSocket(address, { headers });
    if (headers?.authorization === 'Bearer synthetic-host') {
      ws.on('message', () => {
        queueMicrotask(() => {
          if (host.state().status === 'online') {
            while (hostOnlineWaiters.length) hostOnlineWaiters.shift()();
          }
        });
      });
    }
    return ws;
  };

  const host = createHostDeviceLink({
    profileDir: profile,
    version: 'test',
    worktree: createHostWorktreeLifecycle(profile),
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: service,
    subscribe: hub.subscribe,
    publish: hub.publish,
    sessionInTurn: () => false,
    isBusyForProjectArchive: () => false,
    onProjectTaskStatus: () => {},
    preparePiSkillRuntime: async () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    send: async () => ({}),
    assertRemoteInputControlBoundary: async () => ({}),
    setExtraDirs: async () => [],
    isSessionClaimed: async () => false,
    disableShareAvailability: async () => {},
    profileHold: () => {
      onProfileHoldCheck?.();
      return held;
    },
    createWebSocket,
    makerObservability: {
      getLiveSession: (id) => maker.getSession(id),
      listActiveSessions: () => maker.listActiveSessions(),
      getAgentMemoryStatus: (agentKind) => maker.getAgentMemoryStatus(agentKind),
      resolveSessionContextWindowBounds: (input) => budgetCore.resolveSessionContextWindowBounds(input),
      compactSession: (id, instructions, beforeMutation, beforeDelivery) =>
        inputQueue.compactControl(id, instructions, beforeMutation, beforeDelivery),
      compactInput: (id, createOpts, opts, beforeMutation) =>
        inputQueue.compact(id, createOpts, opts, beforeMutation),
      restoreClaudeSessionForContextUsage: async (sessionId, check) => {
        if (onRestoreClaudeForContextUsage) {
          return onRestoreClaudeForContextUsage(sessionId, check);
        }
        return inputQueue.restoreSession(sessionId, check);
      },
      createSideChat: (sourceSessionId, childId, options) =>
        hostFork.createSideChat(sourceSessionId, childId, options),
      finishSideChatArchive: async (sessionId, assertCurrent) => {
        await assertCurrent();
        if (onFinishSideChatArchive) await onFinishSideChatArchive(sessionId, assertCurrent);
        archiveCleanups.push(sessionId);
      },
    },
  });

  const desktop = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'darwin', appVersion: 'test' }),
    createWebSocket,
  });

  const pushes = [];
  const pushWaiters = new Set();
  const waitForPush = (predicate) => {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve) => {
      const notify = () => {
        if (!predicate()) return;
        pushWaiters.delete(notify);
        resolve();
      };
      pushWaiters.add(notify);
    });
  };
  const waitForHub = (predicate) => {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve) => {
      const off = hub.subscribe(() => {
        if (predicate()) {
          off();
          resolve();
        }
      });
    });
  };
  desktop.onFrame((frame) => {
    if (frame.kind === 'push' && frame.payload && typeof frame.payload === 'object') {
      pushes.push(frame.payload);
      for (const notify of [...pushWaiters]) notify();
    }
  });

  t.after(async () => {
    desktop.stop();
    await host.stop();
  });

  const hostOnline = new Promise((resolve) => {
    hostOnlineWaiters.push(resolve);
  });
  await host.setEnabled(true);
  if (host.state().status !== 'online') await hostOnline;
  const desktopOnline = new Promise((resolve) => {
    const off = desktop.onStatusChange((status) => {
      if (status === 'online') {
        off();
        resolve();
      }
    });
  });
  desktop.start();
  if (desktop.getStatus() !== 'online') await desktopOnline;
  await desktop.openLink('host', {
    controllerName: 'desktop',
    protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test',
  });
  await desktop.invoke('host', { channel: 'device-link:subscribe', args: ['sessions'] });

  const invoke = (channel, args = []) =>
    desktop.invoke('host', { channel, args }, 5000);

  return {
    sqlite,
    database,
    host,
    inputQueue,
    invoke,
    pushes,
    waitForPush,
    waitForHub,
    compactCalls,
    sentTurns,
    archiveCleanups,
    createdSessions,
    closedSessionInstances,
    setCcTurnRunning(running) {
      ccTurnRunning = running;
    },
    setFinishSideChatArchiveHook(hook) {
      onFinishSideChatArchive = hook;
    },
    setRestoreClaudeForContextUsageHook(hook) {
      onRestoreClaudeForContextUsage = hook;
    },
    setCreateSessionHook(hook) {
      onCreateSession = hook;
    },
    setProfileHoldCheckHook(hook) {
      onProfileHoldCheck = hook;
    },
    setHeld(reason) {
      held = reason;
      if (reason) inputQueue.holdForDesktop(reason);
      else void inputQueue.releaseDesktopHold();
    },
  };
}

test('read-only Maker observability channels work and stay allowed while profile is held', async (t) => {
  const f = await createObservabilityFixture(t);

  // Simulate post-turn background model activity for sess-cc (turn ended past grace window, then proxy request arrived).
  const realDateNow = Date.now;
  noteClaudeSessionTurnState('sess-cc', true);
  Date.now = () => realDateNow() - 10_000;
  try {
    noteClaudeSessionTurnState('sess-cc', false);
  } finally {
    Date.now = realDateNow;
  }
  recordClaudeApiActivity('sdk-cc-1', 'sess-cc');
  t.after(() => resetClaudeBackgroundActivityForTests());

  writeMemorySetting('codex', false);

  // Verify every read-only channel both unheld and while held (coexistence plan A).
  for (const holdReason of [null, 'Profile is open in Desktop']) {
    f.setHeld(holdReason);

    const bgActivity = await f.invoke(MAKER_INVOKE.SESSION_BACKGROUND_ACTIVITY, ['sess-cc']);
    assert.equal(bgActivity.ok, true);
    assert.deepEqual(bgActivity.result, { active: true });

    const bgTasks = await f.invoke(MAKER_INVOKE.LIST_SESSION_BACKGROUND_TASKS, ['sess-cc']);
    assert.equal(bgTasks.ok, true, JSON.stringify(bgTasks.error));
    assert.equal(bgTasks.result.pendingContinuations, 2);
    assert.equal(bgTasks.result.tasks.length, 1);
    assert.equal(bgTasks.result.tasks[0].taskId, 'bg-1');

    const outputTail = await f.invoke(MAKER_INVOKE.READ_BACKGROUND_TASK_OUTPUT_TAIL, ['sess-cc', 'bg-1']);
    assert.equal(outputTail.ok, true);
    assert.equal(outputTail.result.ok, true);
    assert.match(outputTail.result.text, /final-output/);

    const historyQuery = await f.invoke(DL_HISTORY_QUERY_CHANNEL, [
      { tool: 'list_sessions', args: { limit: 10 } },
    ]);
    assert.equal(historyQuery.ok, true);
    assert.equal(historyQuery.result.ok, true);
    assert.ok(historyQuery.result.sessions.some((s) => s.id === 'sess-cc'));

    const memoryStatus = await f.invoke(MAKER_INVOKE.MEMORY_GET, ['claude-code']);
    assert.equal(memoryStatus.ok, true);
    assert.equal(memoryStatus.result.agentKind, 'claude-code');
    assert.equal(memoryStatus.result.enabled, true);

    const memorySettings = await f.invoke(MAKER_INVOKE.MEMORY_GET_SETTINGS);
    assert.equal(memorySettings.ok, true);
    assert.equal(memorySettings.result.codex, false);
    assert.equal(memorySettings.result.claudeCode, true);

    const contextUsage = await f.invoke(MAKER_INVOKE.GET_CONTEXT_USAGE, ['sess-cc']);
    assert.equal(contextUsage.ok, true);
    assert.equal(contextUsage.result.totalTokens, 4200);
    assert.equal(contextUsage.result.maxTokens, 200_000);

    const bounds = await f.invoke(MAKER_INVOKE.GET_CONTEXT_WINDOW_BOUNDS, ['sess-cc']);
    assert.equal(bounds.ok, true);
    assert.equal(bounds.result.defaultWindow, 200_000);
    assert.equal(bounds.result.maxWindow, 1_000_000);
    assert.equal(bounds.result.effectiveWindowsReported, true);

    const sideChats = await f.invoke(MAKER_INVOKE.SIDE_CHAT_LIST, ['sess-cc']);
    assert.equal(sideChats.ok, true);
    assert.deepEqual(sideChats.result.map((row) => row.id), ['side-attached']);
  }

  // Validation and error paths on read-only channels.
  f.setHeld(null);
  const badBgActivity = await f.invoke(MAKER_INVOKE.SESSION_BACKGROUND_ACTIVITY, [123]);
  assert.equal(badBgActivity.ok, false);
  assert.match(badBgActivity.error.message, /\[INVALID_PARAMS\]/);

  const badTailSession = await f.invoke(MAKER_INVOKE.READ_BACKGROUND_TASK_OUTPUT_TAIL, ['', 'bg-1']);
  assert.equal(badTailSession.ok, true);
  assert.deepEqual(badTailSession.result, { ok: false, reason: 'forbidden' });

  const missingTaskTail = await f.invoke(MAKER_INVOKE.READ_BACKGROUND_TASK_OUTPUT_TAIL, ['sess-cc', 'unknown']);
  assert.equal(missingTaskTail.ok, true);
  assert.deepEqual(missingTaskTail.result, { ok: false, reason: 'unavailable' });

  const badHistoryTool = await f.invoke(DL_HISTORY_QUERY_CHANNEL, [{ tool: 'drop_table', args: {} }]);
  assert.equal(badHistoryTool.ok, false);
  assert.match(badHistoryTool.error.message, /\[INVALID_PARAMS\]/);

  const badMemoryAgent = await f.invoke(MAKER_INVOKE.MEMORY_GET, ['unknown-agent']);
  assert.equal(badMemoryAgent.ok, false);
  assert.match(badMemoryAgent.error.message, /\[INVALID_PARAMS\]/);

  const codexContextUsage = await f.invoke(MAKER_INVOKE.GET_CONTEXT_USAGE, ['sess-codex']);
  assert.equal(codexContextUsage.ok, false);
  assert.match(codexContextUsage.error.message, /\[UNSUPPORTED_CAPABILITY\]/);

  const coldContextUsage = await f.invoke(MAKER_INVOKE.GET_CONTEXT_USAGE, ['missing-session']);
  assert.equal(coldContextUsage.ok, false);
  assert.match(coldContextUsage.error.message, /\[NOT_FOUND\]/);
});

test('compaction, budget, side-chat create, and linked side-chat archive handle happy, error, and profile-hold paths', async (t) => {
  const f = await createObservabilityFixture(t);

  // 1. maker:compact-session (Pi happy path + unsupported engine + invalid instructions).
  const piCompact = await f.invoke(MAKER_INVOKE.COMPACT_SESSION, ['sess-pi', 'Keep API notes']);
  assert.equal(piCompact.ok, true);
  assert.equal(piCompact.result.tokensBefore, 80_000);
  assert.deepEqual(f.compactCalls, [{ sessionId: 'sess-pi', instructions: 'Keep API notes' }]);

  const ccCompact = await f.invoke(MAKER_INVOKE.COMPACT_SESSION, ['sess-cc']);
  assert.equal(ccCompact.ok, false);
  assert.match(ccCompact.error.message, /\[UNSUPPORTED_CAPABILITY\]/);

  const badCompactInstructions = await f.invoke(MAKER_INVOKE.COMPACT_SESSION, ['sess-pi', 42]);
  assert.equal(badCompactInstructions.ok, false);
  assert.match(badCompactInstructions.error.message, /\[INVALID_PARAMS\]/);

  // 2. maker:input:compact (Claude Code happy path + non-claude-code rejection).
  const inputCompact = await f.invoke(MAKER_INVOKE.INPUT_COMPACT, [
    'sess-cc',
    { agentKind: 'claude-code', model: 'claude-sonnet', workingDir: '/' },
  ]);
  assert.equal(inputCompact.ok, true);
  assert.equal(inputCompact.result.sessionId, 'sess-cc');

  const badInputCompact = await f.invoke(MAKER_INVOKE.INPUT_COMPACT, [
    'sess-pi',
    { agentKind: 'pi' },
  ]);
  assert.equal(badInputCompact.ok, false);
  assert.match(badInputCompact.error.message, /\[INVALID_PARAMS\]/);

  // 3. maker:set-context-window-budget (persists + reflected in get-context-window-bounds + range check).
  const setBudget = await f.invoke(MAKER_INVOKE.SET_CONTEXT_WINDOW_BUDGET, ['sess-cc', 500_000]);
  assert.equal(setBudget.ok, true);
  assert.equal(readSessionContextWindowBudget('sess-cc'), 500_000);

  const boundsAfterBudget = await f.invoke(MAKER_INVOKE.GET_CONTEXT_WINDOW_BOUNDS, ['sess-cc']);
  assert.equal(boundsAfterBudget.ok, true, JSON.stringify(boundsAfterBudget.error));
  assert.equal(boundsAfterBudget.result.budget, 500_000);
  assert.equal(boundsAfterBudget.result.budgetCustomized, true);

  const badBudget = await f.invoke(MAKER_INVOKE.SET_CONTEXT_WINDOW_BUDGET, ['sess-cc', 10]);
  assert.equal(badBudget.ok, false);
  assert.match(badBudget.error.message, /\[INVALID_PARAMS\]/);

  // 4. maker:side-chat:v1 (creates side-chat, pushes sessions:created, rejects bad UUID / missing source).
  const childId = randomUUID();
  const createdSideChat = await f.invoke(MAKER_INVOKE.SIDE_CHAT, [
    { parentSessionId: 'sess-cc', childId },
  ]);
  assert.equal(createdSideChat.ok, true);
  assert.equal(createdSideChat.result.id, childId);
  assert.equal(createdSideChat.result.source, 'side-chat');
  assert.equal(createdSideChat.result.parentSessionId, 'sess-cc');
  await f.waitForPush(
    () => f.pushes.some((p) => p.channel === 'local-db:sessions:created' && p.payload?.id === childId),
  );

  const badChildId = await f.invoke(MAKER_INVOKE.SIDE_CHAT, [
    { parentSessionId: 'sess-cc', childId: 'not-a-uuid' },
  ]);
  assert.equal(badChildId.ok, false);
  assert.match(badChildId.error.message, /\[INVALID_PARAMS\]/);

  const missingSource = await f.invoke(MAKER_INVOKE.SIDE_CHAT, ['no-such-session']);
  assert.equal(missingSource.ok, false);
  assert.match(missingSource.error.message, /\[NOT_FOUND\]/);

  // 5. Linked side-chat archive via local-db:sessions:patch-meta (happy path, idempotent replay, mismatch rejection).
  const wrongParent = await f.invoke('local-db:sessions:patch-meta', [
    'side-promoted',
    { status: 'archived', archiveSideChatParentId: 'wrong-parent' },
  ]);
  assert.equal(wrongParent.ok, false);
  assert.match(wrongParent.error.message, /\[PRECONDITION_FAILED\]/);

  const archived = await f.invoke('local-db:sessions:patch-meta', [
    'side-promoted',
    { status: 'archived', archiveSideChatParentId: 'sess-cc' },
  ]);
  assert.equal(archived.ok, true);
  assert.equal(archived.result.id, 'side-promoted');
  assert.equal(archived.result.status, 'archived');
  assert.deepEqual(f.archiveCleanups, ['side-promoted']);

  const [archivedRow] = await f.database.drizzle
    .select()
    .from(sessions)
    .where(eq(sessions.id, 'side-promoted'))
    .limit(1);
  assert.equal(archivedRow.status, 'archived');
  assert.equal(archivedRow.sideChatClosePending, false);
  await f.waitForPush(
    () =>
      f.pushes.some(
        (p) =>
          p.channel === 'local-db:sessions:patched' &&
          p.payload?.sessionId === 'side-promoted' &&
          p.payload?.patch?.status === 'archived',
      ),
  );

  // Idempotent second call returns the archived session without running cleanup again.
  const archivedAgain = await f.invoke('local-db:sessions:patch-meta', [
    'side-promoted',
    { status: 'archived', archiveSideChatParentId: 'sess-cc' },
  ]);
  assert.equal(archivedAgain.ok, true);
  assert.equal(archivedAgain.result.status, 'archived');
  assert.deepEqual(f.archiveCleanups, ['side-promoted']);

  // 6. Profile hold (coexistence plan A): every write channel is refused cleanly.
  f.setHeld('Profile is open in Desktop');
  const writeInvokes = [
    [MAKER_INVOKE.COMPACT_SESSION, ['sess-pi']],
    [MAKER_INVOKE.INPUT_COMPACT, ['sess-cc', { agentKind: 'claude-code' }]],
    [MAKER_INVOKE.SET_CONTEXT_WINDOW_BUDGET, ['sess-cc', 250_000]],
    [MAKER_INVOKE.SIDE_CHAT, [{ parentSessionId: 'sess-cc', childId: randomUUID() }]],
    ['local-db:sessions:patch-meta', ['side-promoted', { status: 'archived', archiveSideChatParentId: 'sess-cc' }]],
  ];
  for (const [channel, args] of writeInvokes) {
    const res = await f.invoke(channel, args);
    assert.equal(res.ok, false, `${channel} must be refused while profile is held`);
    assert.match(res.error.message, /\[PRECONDITION_FAILED\].*Profile is open in Desktop/, `${channel} error mismatch: ${res.error?.message}`);
  }
  assert.equal(readSessionContextWindowBudget('sess-cc'), 500_000);
});

test('review fixes: review budget lock, revoked queued /compact, revoked lock-waiting budget, concurrent endTeam deadlock freedom, and startup reconcile', async (t) => {
  const f = await createObservabilityFixture(t);

  // Fix 5 (P2): review tasks refuse context window budget mutations before writing.
  const reviewBudget = await f.invoke(MAKER_INVOKE.SET_CONTEXT_WINDOW_BUDGET, ['sess-review', 250_000]);
  assert.equal(reviewBudget.ok, false);
  assert.match(reviewBudget.error.message, /\[UNSUPPORTED_CAPABILITY\]/);
  assert.equal(readSessionContextWindowBudget('sess-review'), null);

  // Fix 2 (P1) + Round-2 Fix 2 (P2): linked side-chat archive releases the Lead route lock before awaiting
  // runtime/Orca cleanup, AND `getSessionRowSnapshotStrict` surfaces `sideChatClosePending: true` so
  // Orca delivery authority immediately aborts (`task-gone`) while Phase 2 cleanup is in flight.
  let endTeamFinished = false;
  let concurrentEndTeamPromise = null;
  let phase2DeliveryVerdict = null;
  f.setFinishSideChatArchiveHook(async (sessionId) => {
    const snap = await getSessionRowSnapshotStrict(sessionId);
    assert.equal(snap?.sideChatClosePending, true);
    phase2DeliveryVerdict = evaluateOrcaDeliveryScope({
      clearedAtAtCapture: null,
      persistedAtCapture: { mode: 'ask', planEnabled: false },
      liveAtCapture: null,
      row: snap && {
        ...snap,
        clearedAt: snap.clearedAt ?? null,
        permissionMode: snap.permissionMode ?? '',
        planModeEnabled: snap.planModeEnabled === true,
      },
      live: null,
    });
    // Simulate a concurrent `orca.endTeam` that needs to acquire and release the Lead route lock
    // (exactly like `apps/host/src/agent/orca.ts:766`). If Phase 1 still held the lock, this would deadlock.
    concurrentEndTeamPromise = withSessionRouteLock(sessionId, async () => {
      endTeamFinished = true;
    });
    await concurrentEndTeamPromise;
  });
  const archived = await f.invoke('local-db:sessions:patch-meta', [
    'side-promoted',
    { status: 'archived', archiveSideChatParentId: 'sess-cc' },
  ]);
  assert.equal(archived.ok, true, JSON.stringify(archived.error));
  assert.equal(phase2DeliveryVerdict, 'task-gone');
  assert.equal(endTeamFinished, true);
  assert.deepEqual(f.archiveCleanups, ['side-promoted']);

  // Round-2 Fix 3 (P2): ACP sessions go through `compactSession` without premature capability rejection
  // even when the pre-restore capability snapshot reports `manualCompact.supported === false`.
  const acpCompactOk = await f.invoke(MAKER_INVOKE.COMPACT_SESSION, ['sess-acp']);
  assert.equal(acpCompactOk.ok, true, JSON.stringify(acpCompactOk.error));
  assert.deepEqual(acpCompactOk.result, { tokensBefore: 9_000, tokensAfter: 2_500, noop: false });
  const acpCompactUnsupported = await f.invoke(MAKER_INVOKE.COMPACT_SESSION, ['sess-acp', 'focus']);
  assert.equal(acpCompactUnsupported.ok, false);
  assert.match(acpCompactUnsupported.error.message, /\[UNSUPPORTED_CAPABILITY\]/);

  // Fix 3 (P2): writable Host startup reconciles stranded sideChatClosePending + active Orca team/workers.
  const now = Date.now();
  await f.database.drizzle.insert(sessions).values([
    {
      id: 'side-stranded',
      title: 'Stranded Side Chat',
      workingDir: '/',
      model: 'claude-sonnet',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'archived',
      source: 'side-chat',
      parentSessionId: 'sess-cc',
      sideChatPromoted: true,
      sideChatClosePending: true,
      orcaRole: 'lead',
      agentKind: 'cc',
      workspaceKind: 'project',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'worker-stranded',
      title: 'Stranded Worker',
      workingDir: '/',
      model: 'claude-sonnet',
      providerId: 'prov-main',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      orcaRole: 'worker',
      agentKind: 'cc',
      workspaceKind: 'project',
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await f.database.drizzle.insert(orcaTeams).values({
    id: 'team-stranded',
    leadSessionId: 'side-stranded',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });
  await f.database.drizzle.insert(orcaWorkers).values({
    id: 'w-stranded',
    teamId: 'team-stranded',
    sessionId: 'worker-stranded',
    label: 'Worker 1',
    status: 'running',
    createdAt: now,
    updatedAt: now,
  });
  reconcileStrandedOrcaLeads(f.sqlite);
  const [reconciledLead] = await f.database.drizzle.select().from(sessions).where(eq(sessions.id, 'side-stranded')).limit(1);
  const [reconciledWorkerSession] = await f.database.drizzle.select().from(sessions).where(eq(sessions.id, 'worker-stranded')).limit(1);
  const [reconciledTeam] = await f.database.drizzle.select().from(orcaTeams).where(eq(orcaTeams.id, 'team-stranded')).limit(1);
  const [reconciledWorker] = await f.database.drizzle.select().from(orcaWorkers).where(eq(orcaWorkers.id, 'w-stranded')).limit(1);
  assert.equal(reconciledLead.sideChatClosePending, false);
  assert.equal(reconciledLead.orcaRole, null);
  assert.equal(reconciledWorkerSession.status, 'archived');
  assert.equal(reconciledTeam.status, 'completed');
  assert.equal(reconciledWorker.status, 'done');

  // Fix 1 (P1): queued Claude `/compact` rechecks controller authorization at dispatch time.
  // Queue a compact while sess-cc is busy/locked, then hold the session lock to also test Fix 4 (P2)
  // before revoking the controller.
  f.setCcTurnRunning(true);
  f.inputQueue.orcaCoordinator().setInteractionLock('sess-cc', 'active-turn', true);
  const queuedCompact = await f.invoke(MAKER_INVOKE.INPUT_COMPACT, [
    'sess-cc',
    { agentKind: 'claude-code', model: 'claude-sonnet', workingDir: '/' },
  ]);
  assert.equal(queuedCompact.ok, true, JSON.stringify(queuedCompact.error));
  assert.equal(f.inputQueue.hasPendingQueuedWork('sess-cc'), true);

  // Fix 4 (P2): a budget write waiting behind the session route lock is rejected when the controller is revoked
  // before `persistSessionFields` can run inside `createHostSessionUpdate`.
  let releaseLock;
  const lockGate = new Promise((resolve) => { releaseLock = resolve; });
  let lockAcquired;
  const lockReady = new Promise((resolve) => { lockAcquired = resolve; });
  const lockHolder = withSessionRouteLock('sess-cc', async () => {
    lockAcquired();
    await lockGate;
  });
  await lockReady;

  // Round-2 Fix 1 (P1): cold Claude restore in `maker:get-context-usage` rechecks controller authorization
  // inside its `check()` callback before spawning Claude.
  let coldRestoreEntered;
  const coldRestoreReady = new Promise((resolve) => { coldRestoreEntered = resolve; });
  let releaseColdRestore;
  const coldRestoreGate = new Promise((resolve) => { releaseColdRestore = resolve; });
  let coldRestoreSpawns = 0;
  f.setRestoreClaudeForContextUsageHook(async (_sessionId, check) => {
    coldRestoreEntered();
    await coldRestoreGate;
    await check();
    coldRestoreSpawns += 1;
    return {
      agentKind: 'claude-code',
      getContextUsage: async () => ({ totalTokens: 100, maxTokens: 200_000 }),
    };
  });
  const pendingColdUsage = f.invoke(MAKER_INVOKE.GET_CONTEXT_USAGE, ['sess-cc-cold', { agentKind: 'claude-code' }]);
  await coldRestoreReady;

  let budgetInvokeEntered;
  const budgetInvokeReady = new Promise((resolve) => { budgetInvokeEntered = resolve; });
  f.setProfileHoldCheckHook(() => {
    if (getDeviceLinkInvokeContext()?.channel === MAKER_INVOKE.SET_CONTEXT_WINDOW_BUDGET) {
      budgetInvokeEntered();
    }
  });
  const pendingBudgetInvoke = f.invoke(MAKER_INVOKE.SET_CONTEXT_WINDOW_BUDGET, ['sess-cc', 333_333]);
  // Wait deterministically until the invoke reaches the Host handler and queues behind the route lock.
  await budgetInvokeReady;
  await Promise.resolve();
  f.setProfileHoldCheckHook(null);
  await f.host.revoke('desktop');
  releaseLock();
  releaseColdRestore();
  await lockHolder;

  const revokedColdUsage = await pendingColdUsage.catch((err) => ({ ok: false, error: { message: err.message } }));
  assert.equal(revokedColdUsage.ok, false);
  assert.equal(coldRestoreSpawns, 0, 'revoked controller must not spawn a cold Claude process');

  const revokedBudget = await pendingBudgetInvoke.catch((err) => ({ ok: false, error: { message: err.message } }));
  assert.equal(revokedBudget.ok, false);
  assert.equal(readSessionContextWindowBudget('sess-cc'), null);

  // Now let the busy turn end so the coordinator drains the queued /compact; revocation must block dispatch.
  f.setCcTurnRunning(false);
  f.inputQueue.orcaCoordinator().setInteractionLock('sess-cc', 'active-turn', false);
  await f.waitForHub(
    () => !f.inputQueue.hasPendingQueuedWork('sess-cc')
      && Boolean(f.inputQueue.orcaCoordinator().getProjection('sess-cc')?.error),
  );
  const afterDrainProjection = f.inputQueue.orcaCoordinator().getProjection('sess-cc');
  assert.match(afterDrainProjection.error ?? '', /AUTHORIZATION_EXPIRED|PERMISSION_DENIED/);
  assert.equal(
    f.sentTurns.filter((entry) => entry.msg?.content === '/compact').length,
    0,
    'revoked controller must not dispatch queued /compact',
  );
});

test('round-3 fixes: mid-startup cold restore cleanup, endTeam persistRole:false, engine switch blocks queued /compact, and overlapping side-chat archive idempotency', async (t) => {
  const f = await createObservabilityFixture(t);

  // Round-3 Fix 2 (P1) + Round-3 Fix 4 (P2):
  // 1) `endTeam` with `persistRole: false` archives workers & completes team while keeping `orcaRole = 'lead'`
  //    intact until Phase 3 clears both `sideChatClosePending = false` and `orcaRole = null` atomically.
  // 2) Two overlapping linked side-chat archive requests both succeed idempotently without PRECONDITION_FAILED
  //    and broadcast `session_changed` only once.
  const now = Date.now();
  await f.database.drizzle.update(sessions).set({ orcaRole: 'lead' }).where(eq(sessions.id, 'side-promoted'));
  await f.database.drizzle.insert(orcaTeams).values({
    id: 'team-r3',
    leadSessionId: 'side-promoted',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });

  const endTeamWithDeferredRole = createOrcaTeamEnd({
    getActiveTeamByLead: async (leadId) => {
      const [team] = await f.database.drizzle.select().from(orcaTeams).where(eq(orcaTeams.leadSessionId, leadId)).limit(1);
      return team && team.status === 'active' ? team : null;
    },
    getSessionOrcaRole: async (leadId) => {
      const [row] = await f.database.drizzle.select({ orcaRole: sessions.orcaRole }).from(sessions).where(eq(sessions.id, leadId)).limit(1);
      return row?.orcaRole ?? null;
    },
    listWorkersByLead: async () => [],
    clearAutoBridgeState: () => {},
    cancelWorkerResume: () => {},
    getSession: () => null,
    closeSession: async () => {},
    reconcileInactiveTeamWorkersForLead: async () => [],
    captureSessionRecycleScope: () => ({}),
    recycleSessionWorktreeForStatusChange: async () => {},
    cleanupPendingInteractionsForSession: () => {},
    forgetKnownOrcaWorkerSession: () => {},
    markTeamEnded: async (teamId, status) => {
      await f.database.drizzle.update(orcaTeams).set({ status, updatedAt: Date.now() }).where(eq(orcaTeams.id, teamId));
    },
    markWorkersStatusByTeam: async () => {},
    archiveWorkersByTeam: async (_teamId, beforeWrite) => {
      await beforeWrite?.();
      return [];
    },
    clearLeadOrcaRoleState: async (leadId, assertCurrent, persistRole = true) => {
      await assertCurrent?.();
      if (persistRole) {
        await f.database.drizzle.update(sessions).set({ orcaRole: null }).where(eq(sessions.id, leadId));
      }
    },
    log: { info() {}, warn() {} },
  });

  let phase2Count = 0;
  let firstArchiveInPhase2;
  const firstArchiveReachedPhase2 = new Promise((resolve) => { firstArchiveInPhase2 = resolve; });
  let bothInPhase2;
  const phase2Barrier = new Promise((resolve) => { bothInPhase2 = resolve; });
  let roleRightAfterEndTeam = null;
  f.setFinishSideChatArchiveHook(async (sessionId, assertCurrent) => {
    phase2Count += 1;
    if (phase2Count === 1) {
      await endTeamWithDeferredRole(sessionId, assertCurrent, true, false);
      const [midRow] = await f.database.drizzle.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
      roleRightAfterEndTeam = midRow.orcaRole;
      firstArchiveInPhase2();
      await phase2Barrier;
    } else {
      bothInPhase2();
    }
  });

  const pushesBeforeOverlap = f.pushes.length;
  const archiveReq1 = f.invoke('local-db:sessions:patch-meta', [
    'side-promoted',
    { status: 'archived', archiveSideChatParentId: 'sess-cc' },
  ]);
  await firstArchiveReachedPhase2;
  const archiveReq2 = f.invoke('local-db:sessions:patch-meta', [
    'side-promoted',
    { status: 'archived', archiveSideChatParentId: 'sess-cc' },
  ]);
  const [res1, res2] = await Promise.all([archiveReq1, archiveReq2]);
  assert.equal(res1.ok, true, JSON.stringify(res1.error));
  assert.equal(res2.ok, true, JSON.stringify(res2.error));
  assert.equal(res1.result.status, 'archived');
  assert.equal(res2.result.status, 'archived');
  assert.equal(roleRightAfterEndTeam, 'lead', 'persistRole: false must keep orcaRole intact until Phase 3');

  const [finalSideChat] = await f.database.drizzle.select().from(sessions).where(eq(sessions.id, 'side-promoted')).limit(1);
  assert.equal(finalSideChat.status, 'archived');
  assert.equal(finalSideChat.sideChatClosePending, false);
  assert.equal(finalSideChat.orcaRole, null);
  await f.waitForPush(
    () => f.pushes
      .slice(pushesBeforeOverlap)
      .some((p) => p.channel === 'local-db:sessions:patched' && p.payload?.sessionId === 'side-promoted'),
  );
  const archiveBroadcasts = f.pushes
    .slice(pushesBeforeOverlap)
    .filter((p) => p.channel === 'local-db:sessions:patched' && p.payload?.sessionId === 'side-promoted');
  assert.equal(archiveBroadcasts.length, 1, 'overlapping archives should broadcast finalization only once');

  // Round-3 Fix 3 (P2): switching a task's engine away from Claude while `/compact` is queued
  // must reject dispatch cleanly instead of sending literal `/compact` to the new engine.
  f.setCcTurnRunning(true);
  f.inputQueue.orcaCoordinator().setInteractionLock('sess-cc', 'engine-switch-test', true);
  const queuedBeforeSwitch = await f.invoke(MAKER_INVOKE.INPUT_COMPACT, [
    'sess-cc',
    { agentKind: 'claude-code', model: 'claude-sonnet', workingDir: '/' },
  ]);
  assert.equal(queuedBeforeSwitch.ok, true, JSON.stringify(queuedBeforeSwitch.error));
  assert.equal(f.inputQueue.hasPendingQueuedWork('sess-cc'), true);

  await f.database.drizzle.update(sessions).set({ agentKind: 'pi' }).where(eq(sessions.id, 'sess-cc'));
  f.setCcTurnRunning(false);
  f.inputQueue.orcaCoordinator().setInteractionLock('sess-cc', 'engine-switch-test', false);
  await f.waitForHub(
    () => !f.inputQueue.hasPendingQueuedWork('sess-cc')
      && Boolean(f.inputQueue.orcaCoordinator().getProjection('sess-cc')?.error),
  );
  const switchedProjection = f.inputQueue.orcaCoordinator().getProjection('sess-cc');
  assert.match(switchedProjection.error ?? '', /compact only supports claude-code sessions/);
  assert.equal(
    f.sentTurns.filter((entry) => entry.msg?.content === '/compact').length,
    0,
    'queued /compact must not be sent after task switched away from claude-code',
  );

  // Round-3 Fix 1 (P1): revoking controller / acquiring profileHold DURING cold Claude startup
  // inside `maker:get-context-usage` closes the exact newly spawned runtime and skips provider persistence.
  clearSessionProvider('sess-cc-cold');
  let startupEntered;
  const startupReady = new Promise((resolve) => { startupEntered = resolve; });
  let releaseStartup;
  const startupGate = new Promise((resolve) => { releaseStartup = resolve; });
  f.setCreateSessionHook(async (opts) => {
    if (opts.id === 'sess-cc-cold') {
      startupEntered();
      await startupGate;
    }
  });
  const pendingColdRestore = f.invoke(MAKER_INVOKE.GET_CONTEXT_USAGE, [
    'sess-cc-cold',
    { agentKind: 'claude-code' },
  ]);
  await startupReady;
  await f.host.revoke('desktop');
  releaseStartup();

  const failedColdRestore = await pendingColdRestore.catch((err) => ({ ok: false, error: { message: err.message } }));
  assert.equal(failedColdRestore.ok, false);
  assert.equal(f.createdSessions.length, 1);
  assert.equal(f.closedSessionInstances.length, 1);
  assert.equal(
    f.closedSessionInstances[0],
    f.createdSessions[0],
    'must close the exact runtime created by the expired restore',
  );
  assert.equal(
    getSessionProvider('sess-cc-cold'),
    null,
    'must not persist/hydrate provider after access expired during startup',
  );
});
