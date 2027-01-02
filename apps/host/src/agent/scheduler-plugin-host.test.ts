import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import {
  botSessionLinks,
  messages,
  scheduleRuns,
  scheduleSessionLatestRuns,
  schedules,
  sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import type { PluginAutomationAccountFactory } from '../../../desktop/src/main/device-link/pluginAutomationHostCore.ts';
import type { ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  createHostPluginAutomationAccounts,
  type HostPluginAutomationAccountPorts,
} from '../assembly/plugin-automation-account.ts';
import { useDeviceLinkEndpoint } from '../test-support/device-link-endpoint.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostScheduler } from './scheduler.ts';
import { createHostWorkingDirectory, hostSchedulerWorkingDirectoryPorts } from './working-directory.ts';

const OWNER = 'owner-host-plugin-primary';
const SESSION = 'host-plugin-primary-session';
const KEY = 'local/notes';

function createTableFromSchema(sqlite: Database.Database, table: Parameters<typeof getTableName>[0]) {
  const columns = Object.values(getTableColumns(table))
    .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`)
    .join(', ');
  sqlite.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${columns})`);
}

function createLeaseServer() {
  const state = { lease: 'granted' as 'granted' | 'denied' | 'failing', primary: 'host-device' as string | null, ready: true };
  const dispatched: Array<{ method: string; path: string; body?: unknown }> = [];
  const request = (async (apiPath: string, init: ApiFetchOptions) => {
    const baseUrl = typeof init.baseUrl === 'function' ? init.baseUrl() : init.baseUrl;
    init.beforeHop?.(baseUrl);
    init.beforeDispatch?.();
    dispatched.push({ method: init.method ?? 'GET', path: apiPath, ...(init.body === undefined ? {} : { body: init.body }) });
    if (apiPath.endsWith('/run')) {
      if ((init.body as { action: string }).action === 'release') return {};
      if (state.lease === 'failing') throw Object.assign(new Error('synthetic lease failure'), { statusCode: 503 });
      return state.lease === 'granted' ? { granted: true, validForMs: 60_000 } : { granted: false };
    }
    return {
      revision: 1, selected: state.primary !== null, isPrimary: state.primary === 'host-device',
      deviceName: state.primary === 'studio' ? 'Studio' : null, deviceId: state.primary,
    };
  }) as unknown as HostPluginAutomationAccountPorts['request'];
  const account = () => createHostPluginAutomationAccounts({
    request,
    state: () => ({ realm: null, authenticated: state.ready, closed: false, identityReady: true, deviceId: 'host-device' }),
  });
  return { state, dispatched, account };
}

async function setupHost(t: test.TestContext) {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-plugin-primary-'));
  const workingDir = path.join(profileDir, 'workspace');
  await fs.mkdir(workingDir);
  const sqlite = new Database(path.join(profileDir, 'scheduler.db'));
  for (const table of [sessions, botSessionLinks, messages, schedules, scheduleRuns, scheduleSessionLatestRuns]) {
    createTableFromSchema(sqlite, table);
  }
  const db = drizzle(sqlite);
  const now = Date.now();
  sqlite.prepare(
    `INSERT INTO sessions (id, title, agent_kind, model, working_dir, workspace_kind, status, source, permission_mode, plan_mode_enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(SESSION, 'Notes upkeep', 'codex', 'gpt-6-astra', workingDir, 'project', 'active', 'desktop', 'ask', 0, now, now);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  setCurrentDbClient({ sqlite, drizzle: db } as never, OWNER);
  t.after(async () => {
    clearCurrentDbClient();
    sqlite.close();
    await fs.rm(profileDir, { recursive: true, force: true });
  });

  async function start(automationAccount: PluginAutomationAccountFactory | undefined) {
    const workingDirectory = createHostWorkingDirectory({
      readBoundWorkingDir: async () => [workingDir],
      listActiveSessions: () => [],
      isProfileHeld: () => false,
      restoreManagedWorktree: async () => assert.fail('unexpected managed worktree restoration'),
      ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
      log: { debug() {}, info() {}, warn() {} },
    });
    const queuedPrompts: string[] = [];
    const listeners: Array<(event: { type: string; data: Record<string, unknown>; turnOrigin?: unknown }) => void> = [];
    let liveSession: Record<string, unknown> | undefined;
    const maker = {
      getSession: () => liveSession,
      getSessionMeta: async () => ({ workDir: workingDir, agentKind: 'codex', model: 'gpt-6-astra' }),
      isSessionAlive: () => liveSession !== undefined,
      closeSession: async () => { liveSession = undefined; },
      recyclePiRuntimeIfResourcesDrifted: async () => false,
    };
    const scheduler = createHostScheduler({
      automationAccount,
      profileHold: () => null,
      profileHoldGeneration: () => 0,
      readSessionRuntimeProfile: async () => null,
      workingDirectory: hostSchedulerWorkingDirectoryPorts(() => workingDirectory),
      listProviders: async () => [],
      agents: () => ['codex'],
      bootstrapSession: async opts => {
        liveSession = {
          id: SESSION, agentKind: 'codex', model: 'gpt-6-astra', workDir: opts.workingDir,
          permissionMode: 'ask', planMode: false,
          stablePermissionModeState: { mode: 'ask' as const }, stablePlanModeState: { enabled: false },
          remoteHostId: null, isTurnRunning: () => false,
          onEvent(listener: (event: { type: string; data: Record<string, unknown>; turnOrigin?: unknown }) => void) {
            listeners.push(listener);
            return () => { listeners.splice(listeners.indexOf(listener), 1); };
          },
          abort: async () => {}, close: async () => {},
        };
        return liveSession as never;
      },
      onSessionCreated: () => {},
      broadcastSessionPatched: () => {},
      publish: () => {},
      logger: {},
      quietArchive: {
        getLiveSession: () => undefined, lastUserActionAt: () => null, isBusy: () => false,
        hasPendingInput: () => false, publish: () => {},
      },
      schedulerQueue: () => ({
        isSessionBusy: () => false,
        hasQueuedPrompt: () => false,
        isPromptTracked: () => false,
        removeQueuedPrompt: () => {},
        enqueuePrompt: async req => {
          queuedPrompts.push(req.text);
          await req.onAccepted?.({ permissionMode: 'ask', planMode: false });
          queueMicrotask(() => {
            for (const listener of [...listeners]) listener({ type: 'done', data: {}, turnOrigin: req.origin });
          });
          return { clientId: `queued-${queuedPrompts.length}` };
        },
      }),
      modelGroupStart: { prepare: async () => null, canRoute: async () => false, exists: async () => false },
      resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
      commitBoundModelGroupDecision: () => {},
      remoteSourceName: () => null,
      applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
      readAutoReviewHistory: async () => [],
      scriptBroker: { call: async () => ({}) },
      restoreArchivedSessionForSend: async () => {},
      getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected managed worktree readiness check'),
      ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
      createMessage: async () => ({} as never),
      rewindPersistedUserMessageAfterClear: async () => {},
      touchUserSendInDb: async () => {},
      wireSessionToIpc: () => {},
      isSessionInTurn: () => false,
      noteSilentStopUserSend: () => {},
      onSilentStopSettled: () => () => {},
      agentHandoffPending: { peek: async () => null, consume: () => {} },
    });
    await scheduler.start({ maker: maker as never, getDb: () => db as never });
    t.after(() => scheduler.stop());
    return { engine: scheduler.mcp.getScheduler(), queuedPrompts };
  }

  return { start };
}

function scheduleInput(extra: Record<string, unknown> = {}) {
  return {
    name: 'notes-upkeep',
    prompt: 'tidy the notes',
    kind: 'cron',
    cronExpr: '*/15 * * * *',
    timezone: 'UTC',
    recurring: true,
    agentKind: 'codex',
    workspaceKind: 'project',
    useWorktree: false,
    targetSessionId: SESSION,
    persistentSession: true,
    notify: { desktop: false, feishu: false },
    ...extra,
  };
}

test('Host runs a plugin primary-computer task only while this Host holds the automation lease', async t => {
  const server = createLeaseServer();
  useDeviceLinkEndpoint(t, 'https://device-link.example.test');
  const { engine, queuedPrompts } = await (await setupHost(t)).start(server.account());
  type CreateInput = Parameters<typeof engine.create>[0];
  await assert.rejects(
    engine.create(scheduleInput({ primaryHostKey: KEY, preRunPlugin: { pluginId: 'notes', onFailure: 'allow' } }) as CreateInput),
    /Plugin pre-run checks are not available/,
  );
  const created = await engine.create(scheduleInput({ primaryHostKey: KEY }) as CreateInput);
  assert.equal(created.primaryHostKey, KEY);
  const fire = async () => {
    const { runId } = await engine.runNow(created.id);
    const run = (await engine.listRuns(created.id)).find(entry => entry.id === runId);
    assert.ok(run);
    return run;
  };
  const leaseCalls = () => server.dispatched.filter(entry => entry.path.endsWith('/run'))
    .map(entry => (entry.body as { action: string; key: string }));

  const granted = await fire();
  assert.equal(granted.status, 'success', granted.errorMsg);
  assert.deepEqual(granted.preRunHookResult?.automationHost, { reason: 'HOST_VERIFIED', attemptedDeviceId: 'host-device', hostOnly: true });
  assert.deepEqual(queuedPrompts.length, 1);
  assert.deepEqual(leaseCalls().map(call => [call.action, call.key]), [['acquire', KEY], ['release', KEY]]);

  server.state.lease = 'denied';
  server.state.primary = 'studio';
  const denied = await fire();
  assert.equal(denied.status, 'skipped', denied.errorMsg);
  assert.deepEqual(denied.preRunHookResult?.automationHost, {
    reason: 'HOST_MISMATCH', attemptedDeviceId: 'host-device', selectedDeviceName: 'Studio', hostOnly: true,
  });

  server.state.lease = 'failing';
  const failing = await fire();
  assert.equal(failing.status, 'skipped', failing.errorMsg);
  assert.deepEqual(failing.preRunHookResult?.automationHost, { reason: 'HOST_UNAVAILABLE', attemptedDeviceId: 'host-device', hostOnly: true });

  server.state.lease = 'granted';
  server.state.ready = false;
  const before = server.dispatched.length;
  const signedOut = await fire();
  assert.equal(signedOut.status, 'skipped', signedOut.errorMsg);
  assert.equal(signedOut.preRunHookResult?.automationHost?.reason, 'HOST_UNAVAILABLE');
  assert.equal(server.dispatched.length, before);
  assert.equal(queuedPrompts.length, 1);
});

test('Host keeps plugin primary-computer tasks closed while the remote daemon owns the device link', async t => {
  const prior = process.env.CINDY_REMOTE_DAEMON_MODE;
  process.env.CINDY_REMOTE_DAEMON_MODE = '1';
  let account: PluginAutomationAccountFactory | undefined;
  try {
    account = createLeaseServer().account();
  } finally {
    if (prior === undefined) delete process.env.CINDY_REMOTE_DAEMON_MODE;
    else process.env.CINDY_REMOTE_DAEMON_MODE = prior;
  }
  assert.equal(account, undefined);
  const { engine } = await (await setupHost(t)).start(account);
  await assert.rejects(
    engine.create(scheduleInput({ primaryHostKey: KEY }) as Parameters<typeof engine.create>[0]),
    /SCHEDULE_UNSUPPORTED:plugin-account/,
  );
});
