import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Schedule, ScheduleRun, ScheduleStorage } from '@cindy/maker-scheduler';

const ownerState = vi.hoisted(() => ({
  file: '',
  ownerId: 'owner-a',
  generation: 1,
}));

vi.mock('electron', () => ({ app: { isPackaged: true } }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));
vi.mock('../../ownerContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ownerContext.js')>();
  return {
    ...actual,
    ownerScopedPath: () => ownerState.file,
    activeDataOwnerId: () => ownerState.ownerId,
    ownerGeneration: () => ownerState.generation,
    isOwnerBoundaryPending: () => false,
  };
});
vi.mock('../../localDb/dialogueWorkspace', () => ({ dialogueWorkspaceRoots: () => [] }));
vi.mock('../../localDb/client/current', () => ({
  getDbClient: vi.fn(),
  getCurrentDbClientSnapshot: () => null,
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: vi.fn(),
  getCurrentDbClientSnapshot: () => null,
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({ broadcastSessionPatched: vi.fn() }));
vi.mock('../../maker-host/bot-model-chain-settings-store.js', () => ({ readEffectiveBotModelChain: vi.fn() }));
vi.mock('../../maker-host/model-route-guard-live.js', () => ({
  resolveDefaultScheduleRoute: vi.fn(),
  resolveRouteCopyCapabilities: vi.fn(),
  resolveScheduledModelSelectionLive: vi.fn(),
  verdictForModelRoute: vi.fn(),
}));
vi.mock('../../agent-island/service.js', () => ({ getAgentIslandService: () => null }));
vi.mock('../../notificationService.js', () => ({ getDesktopNotificationsEnabled: () => false }));
vi.mock('../../maker-ipc/scheduledSessionBootstrap.js', () => ({ captureScheduledOwnerGuard: vi.fn() }));
vi.mock('../../maker-ipc/register.js', () => ({
  bootstrapScheduledSession: vi.fn(),
  resolveScheduledBillingFallback: vi.fn(async () => null),
  ensureSchedulerQueueRestored: vi.fn(),
  hasPendingSchedulerTargetInput: vi.fn(),
  findSchedulerUsageLimitWait: vi.fn(),
  getSessionLastUserActionAt: vi.fn(),
  getSchedulerTargetLiveSession: vi.fn(),
  applyPiImModelSelectionUnderLock: vi.fn(),
  applyScheduledModelSelectionUnderLock: vi.fn(),
  acquirePendingAgentSwitchForDirectSend: vi.fn(),
  readSessionPermanentModelGroupSelection: vi.fn(async () => null),
  recoverScheduledBoundModelGroup: vi.fn(async () => false),
  prepareScheduledModelPreferencesUnderLock: vi.fn(),
  recordDispatchedModel: vi.fn(),
  broadcastSessionCreated: vi.fn(),
  cancelSchedulerAutoResume: vi.fn(),
  enqueueSchedulerPrompt: vi.fn(),
  hasQueuedSchedulerPrompt: vi.fn(),
  isSchedulerAutoResumePending: vi.fn(),
  isSchedulerSharedReconnectPending: vi.fn(),
  isSchedulerPromptTracked: vi.fn(),
  releaseQueuedSchedulerPrompt: vi.fn(),
  isSchedulerTargetSessionBusy: vi.fn(),
  onSchedulerAutoResumeFailed: vi.fn(),
  removeQueuedSchedulerPrompt: vi.fn(),
}));
vi.mock('../project-automation-loader', () => ({ ProjectAutomationLoader: class { async reconcileAll() {} } }));
vi.mock('../runner.desktop', () => ({ MakerScheduleRunner: class { attachScheduler() {} } }));
vi.mock('../script-runner.desktop', () => ({ ScriptScheduleRunner: class { attachScheduler() {} } }));
vi.mock('../script-capability-broker.desktop', () => ({ SchedulerScriptCapabilityBroker: class {} }));
vi.mock('../notifier.desktop', () => ({ DesktopNotifier: class { notify = vi.fn(); } }));
vi.mock('../replyOrigin.desktop', () => ({
  scheduleReplyOrigins: undefined,
  scheduledReplyRequest: vi.fn(),
  shouldSendScheduleOwnerNotification: vi.fn(),
}));
vi.mock('../../im/feishu/notificationOrigin', () => ({ sendFeishuSessionNotification: vi.fn() }));
vi.mock('../../wecomGroupNotification', () => ({ wecomGroupNotificationService: {} }));
vi.mock('../../localDb/ipc/messages.js', () => ({ listMessagesForAgentHandoff: vi.fn() }));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({ drainPersistQueue: vi.fn() }));
vi.mock('../../device-link/pluginAutomationHost.desktop.js', () => ({
  pluginAutomationAccount: () => ({ run: vi.fn() }),
}));
vi.mock('../../model-groups/sessionStart.desktop.js', () => ({
  modelGroupSessionStart: { prepare: async () => null, canRoute: async () => false, exists: async () => false },
  resolveDesktopBoundScheduleModelGroup: vi.fn(async () => ({ kind: 'missing' as const })),
  commitDesktopBoundScheduleModelGroupDecision: vi.fn(),
  findDesktopModelGroupLocationName: vi.fn(() => null),
}));
vi.mock('../feishuDeliveryStore.js', () => ({ inspectScheduleGrant: () => ({ readable: true }) }));
vi.mock('../cindyGroupDeliveryStore.js', () => ({ inspectGroupScheduleGrant: () => ({ readable: true }) }));

import * as schema from '../../localDb/schema';
import { createSchedulerMcpServer } from '../../../../../../packages/lizi-mcps/src/cindy_schedulerMcpServer';
import { hasModelGroup } from '../../model-groups/store.js';
import { createSchedulerHost, type SchedulerHostRuntime, type SchedulerHostStartDeps } from '../index';
import * as indexDesktop from '../index.desktop';
import { DrizzleScheduleStorage, type SchedulerDrizzleDb } from '../storage.desktop';

const routeOf = (id: string) => ({
  id,
  name: id,
  strategy: 'order' as const,
  candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: `model-${id}` }],
});

function memoryStorage() {
  const definitions = new Map<string, Schedule>();
  const runs = new Map<string, ScheduleRun>();
  const storage = {
    list: async () => [...definitions.values()],
    listActive: async () => [...definitions.values()].filter(s => s.status === 'active'),
    get: async (id: string) => definitions.get(id) ?? null,
    insert: async (s: Schedule) => { definitions.set(s.id, s); return s; },
    update: async (id: string, patch: Partial<Schedule>) => {
      const current = definitions.get(id);
      if (!current) return null;
      const updated = { ...current, ...patch };
      definitions.set(id, updated);
      return updated;
    },
    delete: async (id: string) => { definitions.delete(id); },
    insertRun: async (run: ScheduleRun) => { runs.set(run.id, run); return run; },
    updateRun: async (id: string, patch: Partial<ScheduleRun>) => {
      const current = runs.get(id);
      if (!current) return null;
      const updated = { ...current, ...patch };
      runs.set(id, updated);
      return updated;
    },
    listRuns: async (id: string) => [...runs.values()].filter(run => run.scheduleId === id),
    deleteRun: async () => null,
    markRunningAsInterrupted: async () => [],
    touchRunHeartbeats: async () => {},
    hasRunningRuns: async () => false,
    hasFreshRunningRuns: async () => false,
    hasUnfinishedRuns: async () => false,
    claimDueFire: async () => null,
    deleteOrphanRuns: async () => 0,
  } satisfies ScheduleStorage & { deleteOrphanRuns: () => Promise<number> };
  return { storage, definitions, runs };
}

async function createSaveFixture() {
  const memory = memoryStorage();
  const row = {
    source: 'bot',
    agentKind: 'acp' as const,
    status: 'active',
    providerId: 'acp-plugin:fixture:engine',
    agentDeviceId: null,
    remoteHostId: null,
  };
  const runtime = {
    createStorage: () => memory.storage,
    createRunners: () => ({
      notifier: { notify: async () => {} },
      promptRunner: { fire: vi.fn(async () => ({ sessionId: 'companion' })), attachScheduler: () => {}, validateModelSelection: async () => {} },
      scriptRunner: { fire: vi.fn(async () => ({ sessionId: 'companion' })), attachScheduler: () => {} },
    }),
    isPassive: () => true,
    dialogueWorkspaceRoots: () => [],
    onStarted: () => {},
    runInBackground: <T>(work: () => T) => work(),
    projectAutomations: false,
    beforeReset: async () => {},
    modelGroupExists: typeof (indexDesktop as { desktopSchedulerModelGroupExists?: (id: string) => boolean }).desktopSchedulerModelGroupExists === 'function'
      ? (indexDesktop as { desktopSchedulerModelGroupExists: (id: string) => boolean }).desktopSchedulerModelGroupExists
      : (groupId: string) => hasModelGroup(groupId),
  } as unknown as SchedulerHostRuntime<SchedulerHostStartDeps>;
  const host = createSchedulerHost(runtime);
  const getDb = () => ({ select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }) });
  const scheduler = await host.startScheduler({ getDb, maker: {}, logger: {} } as unknown as SchedulerHostStartDeps);
  const server = createSchedulerMcpServer({ getScheduler: () => scheduler }, {
    agentKind: 'codex',
    workingDir: '',
    sessionId: 'companion',
  });
  const client = new Client({ name: 'scheduler-unreadable-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'call_tool', arguments: { name, args } });
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  const close = async () => {
    await client.close();
    await server.close();
    await host.resetScheduler();
  };
  return { ...memory, call, close };
}

const STORAGE_DDL = [
  `
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'desktop',
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      model TEXT,
      provider_id TEXT,
      sdk_session_id TEXT,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      agent_device_id TEXT,
      effort TEXT,
      fast_mode INTEGER,
      scheduled_model_baseline TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      working_dir TEXT,
      user_send_at INTEGER,
      active_turn_started_at INTEGER,
      last_turn_ended_at INTEGER,
      last_turn_inbox_policy TEXT,
      cleared_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL,
      total_cost_usd_is_approximate INTEGER DEFAULT 0,
      total_cost_amount REAL NOT NULL DEFAULT 0,
      total_cost_currency TEXT,
      total_cost_is_approximate INTEGER NOT NULL DEFAULT 0
    )
  `,
  `
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'prompt',
      job_config TEXT,
      execution_mode TEXT NOT NULL DEFAULT 'agent',
      script_config TEXT,
      webhook_trigger TEXT,
      pr_trigger TEXT,
      source TEXT DEFAULT 'user',
      project_config_id TEXT,
      legacy_session_fallback INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'cron',
      cron_expr TEXT NOT NULL,
      timezone TEXT NOT NULL,
      recurring INTEGER NOT NULL DEFAULT 1,
      manual INTEGER NOT NULL DEFAULT 0,
      interval_ms INTEGER,
      agent_kind TEXT NOT NULL,
      model_agent_kind TEXT,
      model_agent_device_id TEXT,
      inherited_project_dir TEXT,
      model TEXT,
      provider_id TEXT,
      agent_device_id TEXT,
      effort TEXT,
      model_group TEXT,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      working_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      use_worktree INTEGER NOT NULL DEFAULT 0,
      target_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      persistent_session INTEGER NOT NULL DEFAULT 0,
      silent_when_idle INTEGER NOT NULL DEFAULT 0,
      pre_run_hook_command TEXT,
      pre_run_hook_timeout_ms INTEGER,
      pre_run_plugin_id TEXT,
      primary_host_key TEXT,
      pre_run_plugin_on_failure TEXT,
      skip_log_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      notify_desktop INTEGER NOT NULL DEFAULT 1,
      notify_feishu INTEGER NOT NULL DEFAULT 0,
      notify_wecom_group INTEGER NOT NULL DEFAULT 0,
      group_delivery TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      schedule_revision INTEGER NOT NULL DEFAULT 0,
      last_fired_at INTEGER,
      last_finished_at INTEGER,
      next_fire_at INTEGER,
      expire_at INTEGER
    )
  `,
];

const baseArgs = {
  name: 'Fixture automation',
  prompt: 'Fixture only',
  cronExpr: '0 9 * * *',
  timezone: 'UTC',
  manual: true,
  recurring: true,
  agentKind: 'codex',
  bindToCurrentSession: true,
};

describe('desktop scheduler model-group adapters under unreadable store', () => {
  let root: string;
  let storeFile: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-mg-adapters-'));
    storeFile = path.join(root, 'owner-a', 'model-groups.json');
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    ownerState.file = storeFile;
    ownerState.generation += 1;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects schedule saves with retryable error on EIO for both legacy-override and group-only schedules, recovers on retry, and preserves missing-group rules', async () => {
    const seededRaw = JSON.stringify({ routes: [routeOf('daily')] });
    fs.writeFileSync(storeFile, seededRaw, 'utf8');
    const h = await createSaveFixture();
    const origReadFileSync = fs.readFileSync.bind(fs);
    let injectEio = false;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (injectEio && target === storeFile) {
        throw Object.assign(new Error('transient eio'), { code: 'EIO' });
      }
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);

    try {
      const created = await h.call('schedule_create', {
        ...baseArgs,
        modelGroup: 'daily',
        modelAgentKind: 'codex',
        model: 'fallback',
        providerId: 'fallback-provider',
        modelAgentDeviceId: 'fallback-device',
        fastMode: 'ultrafast',
      });
      expect(created.ok).toBe(true);
      const id = created.data.id as string;
      const snapshotBeforeEio = structuredClone(h.definitions.get(id));

      injectEio = true;
      ownerState.generation += 1;
      const rejectedUpdate = await h.call('schedule_update', { id, name: 'Renamed during EIO' });
      expect(rejectedUpdate).toMatchObject({
        ok: false,
        code: 'INTERNAL',
        message: expect.stringMatching(/temporarily unavailable.*retry/i),
      });
      expect(h.definitions.get(id)).toEqual(snapshotBeforeEio);
      expect(origReadFileSync(storeFile, 'utf8')).toBe(seededRaw);

      const rejectedGroupOnly = await h.call('schedule_create', {
        ...baseArgs,
        name: 'Group only during EIO',
        modelGroup: 'daily',
      });
      expect(rejectedGroupOnly).toMatchObject({
        ok: false,
        code: 'INTERNAL',
        message: expect.stringMatching(/temporarily unavailable.*retry/i),
      });
      expect(h.definitions.size).toBe(1);
      expect(origReadFileSync(storeFile, 'utf8')).toBe(seededRaw);

      injectEio = false;
      const recoveredUpdate = await h.call('schedule_update', { id, name: 'Renamed after recovery' });
      expect(recoveredUpdate.ok).toBe(true);
      expect(h.definitions.get(id)?.model).toBe('fallback');

      const recoveredGroupOnly = await h.call('schedule_create', {
        ...baseArgs,
        name: 'Group only after recovery',
        modelGroup: 'daily',
      });
      expect(recoveredGroupOnly.ok).toBe(true);
      expect(h.definitions.size).toBe(2);

      fs.rmSync(storeFile, { force: true });
      ownerState.generation += 1;
      const savedBeforeMissing = structuredClone(h.definitions.get(id));
      const missingRejected = await h.call('schedule_update', { id, name: 'Rename when truly missing' });
      expect(missingRejected).toMatchObject({
        ok: false,
        code: 'UNSUPPORTED_CAPABILITY',
        message: expect.stringContaining('Clear the model override'),
      });
      expect(h.definitions.get(id)).toEqual(savedBeforeMissing);

      const missingGroupOnly = await h.call('schedule_create', {
        ...baseArgs,
        name: 'Group only when truly missing',
        modelGroup: 'daily',
      });
      expect(missingGroupOnly.ok).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('lists schedules without error, false warning, or disk mutation during EIO, and preserves warning when group is truly missing', async () => {
    const seededRaw = JSON.stringify({ routes: [routeOf('daily')] });
    fs.writeFileSync(storeFile, seededRaw, 'utf8');
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    for (const stmt of STORAGE_DDL) sqlite.exec(stmt);
    const db = drizzle(sqlite, { schema }) as SchedulerDrizzleDb;
    const storage = new DrizzleScheduleStorage(() => db);
    const origReadFileSync = fs.readFileSync.bind(fs);
    let injectEio = false;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (injectEio && target === storeFile) {
        throw Object.assign(new Error('list eio'), { code: 'EIO' });
      }
      return (origReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);

    try {
      sqlite.prepare(
        "INSERT INTO sessions (id, title, source, agent_kind, status, created_at, updated_at) VALUES ('companion', 'Companion', 'bot', 'acp', 'active', 1, 1)",
      ).run();
      await storage.insert({
        id: 'sched-1',
        name: 'Grouped legacy',
        prompt: 'Check status',
        jobType: 'prompt',
        executionMode: 'agent',
        kind: 'cron',
        cronExpr: '0 9 * * *',
        timezone: 'UTC',
        recurring: true,
        manual: true,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'fallback',
        providerId: 'fallback-provider',
        modelGroup: 'daily',
        targetSessionId: 'companion',
        workspaceKind: 'project',
        useWorktree: false,
        persistentSession: true,
        silentWhenIdle: false,
        notify: { desktop: true, feishu: false },
        status: 'active',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        nextFireAt: 1_700_000_060_000,
      });
      const dbRowBefore = sqlite.prepare('SELECT * FROM schedules WHERE id = ?').get('sched-1');

      storeFile = path.join(root, 'owner-a-cold-list', 'model-groups.json');
      fs.mkdirSync(path.dirname(storeFile), { recursive: true });
      fs.writeFileSync(storeFile, seededRaw, 'utf8');
      ownerState.file = storeFile;
      ownerState.generation += 1;
      injectEio = true;
      const eioList = await storage.list();
      expect(eioList).toHaveLength(1);
      expect(eioList[0]?.modelSelectionWarning).toBeUndefined();
      const eioGet = await storage.get('sched-1');
      expect(eioGet?.modelSelectionWarning).toBeUndefined();
      expect(origReadFileSync(storeFile, 'utf8')).toBe(seededRaw);
      expect(sqlite.prepare('SELECT * FROM schedules WHERE id = ?').get('sched-1')).toEqual(dbRowBefore);

      injectEio = false;
      const recoveredList = await storage.list();
      expect(recoveredList).toHaveLength(1);
      expect(recoveredList[0]?.modelSelectionWarning).toBeUndefined();

      fs.rmSync(storeFile, { force: true });
      ownerState.generation += 1;
      const missingList = await storage.list();
      expect(missingList).toHaveLength(1);
      expect(missingList[0]?.modelSelectionWarning).toContain('Clear the model override');
      expect((await storage.get('sched-1'))?.modelSelectionWarning).toContain('Clear the model override');
    } finally {
      sqlite.close();
    }
  });
});
