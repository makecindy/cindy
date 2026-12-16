import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfileVersions, botProfiles, messages, scheduleRuns, scheduleSessionLatestRuns, schedules, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { recordProjectRoot } from '../../../desktop/src/main/projectDirectoryStore.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from './claude-auth.mjs';
import { admitHostProfile } from './handover-admission.js';
import { createHostScheduler } from './scheduler.ts';
import { createHostWorkingDirectory, hostSchedulerWorkingDirectoryPorts } from './working-directory.ts';
import { createWave4RuntimeOwners } from './wave4/runtimeOwners.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { batchThreeSources } from '../assembly/wiring/services.js';

const OWNER = 'owner-project-operation';

function createTableFromSchema(sqlite: Database.Database, table: Parameters<typeof getTableName>[0]) {
  const columns = Object.values(getTableColumns(table))
    .map(column => '"' + column.name + '" ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : ''))
    .join(', ');
  sqlite.exec('CREATE TABLE IF NOT EXISTS "' + getTableName(table) + '" (' + columns + ')');
}

test('Host MCP model-route updates and pre-run readbacks share the project operation lock', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-project-op-')));
  const profile = path.join(root, 'profile');
  const importSource = path.join(root, 'imports');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource, { recursive: true });
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const held = { reason: null as string | null, generation: 0 };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() {},
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held.reason !== null);
  t.after(() => occupancy.release());
  const admission = occupancy.admission;
  assert.ok(admission);

  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const sqlite = new Database(path.join(profile, 'scheduler.db'));
  for (const table of [sessions, messages, schedules, scheduleRuns, scheduleSessionLatestRuns, botProfiles, botProfileVersions]) {
    createTableFromSchema(sqlite, table);
  }
  const db = drizzle(sqlite);
  setCurrentDbClient({ sqlite, drizzle: db } as never, OWNER);
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
  });

  const now = Date.now();
  sqlite.prepare(
    "INSERT INTO bot_profiles (id, display_name, status, current_version, hidden_at) VALUES (?, 'buddy', 'active', 1, NULL)",
  ).run('buddy-1');
  sqlite.prepare(
    "INSERT INTO bot_profile_versions (id, bot_id, version, identity_source, capabilities_json, created_at) VALUES (?, 'buddy-1', 1, '', '{\"projectMode\": true}', ?)",
  ).run('buddy-1-v1', now);

  const projectDir = path.join(ownerScopedUserDataPath(), 'bots', 'buddy-1', 'workspace');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(path.join(projectDir, '.cindy', 'automations'), { recursive: true });
  await fs.writeFile(path.join(projectDir, '.cindy', 'automations', 'schedules.json'), JSON.stringify({
    version: 1,
    schedules: [
      { id: 'first', name: 'First', prompt: 'run checks', cronExpr: '0 9 * * *', followTeammateModel: true },
      { id: 'second', name: 'Second', prompt: 'run checks', cronExpr: '0 10 * * *' },
    ],
  }, null, 2) + '\n');
  const projectIdentity = await captureProjectRoot(projectDir);
  await recordProjectRoot(projectIdentity, () => {});

  const owners = createWave4RuntimeOwners({
    profileDir: profile,
    instanceId: 'instance-project-operation',
    admission: () => admission,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => {},
    heldReason: () => held.reason,
    profileHoldGeneration: () => held.generation,
    orca: () => null,
    maker: () => null,
    captureDocument: () => null,
  });

  const unused = (): never => assert.fail('unexpected fixture call');
  const services = {
    profileDir: profile,
    taskWriteAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: () => {},
      profileHoldGeneration: () => held.generation,
    },
    hostLog: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return services.hostLog; } },
    hostWriteRefusal: () => held.reason,
    inputQueue: { profileHoldGeneration: () => held.generation, profileHoldReason: () => held.reason },
    agentGraph: { maker: null },
    account: { realm: 'global' },
    accountUser: null,
    currentSessionToken: null,
    runtime: { owner: OWNER },
    eventHub: { publish: unused },
    serverApi: unused,
    listProviders: unused,
    currentGateway: () => null,
    companionAssembly: () => null,
    captureMaintenance: () => null,
  };
  const third = batchThreeSources(services as never, {
    current: () => getActiveDataOwnerPushStamp()?.dataOwnerId === OWNER,
    layout: { ...hostRuntimeLayout(), configDir: root },
    plugins: unused,
    groupEntry: () => null,
    market: unused,
    refresh: unused,
    invalidate: unused,
    sessionCreated: unused,
    background: unused,
    getScheduler: () => hostScheduler.getSchedulerIfInitialized(),
    codexAuthInjection: unused,
    idleMaintenance: () => null,
  } as never);
  (await owners.beginStartup())({ current: () => true, im: { official: unused }, rotate: unused, third, batch: { realm: 'global', ssh: null } as never });
  t.after(owners.retire);

  const hostScheduler = createHostScheduler({
    profileHold: () => held.reason,
    profileHoldGeneration: () => held.generation,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => createHostWorkingDirectory({
      stat: async () => ({ isDirectory: () => true }),
      readBoundWorkingDir: async () => [],
      listActiveSessions: () => [],
      isProfileHeld: () => held.reason !== null,
      restoreManagedWorktree: async () => assert.fail('unexpected'),
      ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
      log: { debug() {}, info() {}, warn() {} },
    })),
    listProviders: async () => [{
      id: 'pinned-provider', name: 'Pinned', connected: true, source: 'user' as const, agents: ['codex'], routing: { codex: {} as never },
      models: { codex: [{ id: 'pinned-model', mode: 'chat', efforts: ['low', 'medium', 'high'], supportsFastMode: false }] },
    } as never],
    agents: () => ['codex'],
    bootstrapSession: async (opts) => ({
      id: opts.id ?? '',
      agentKind: 'codex',
      model: 'buddy-model',
      workDir: opts.workingDir,
      remoteHostId: null,
      isTurnRunning: () => false,
      onEvent: () => () => {},
      abort: async () => {},
      close: async () => {},
    } as never),
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: {},
    quietArchive: {
      lastUserActionAt: () => null,
      isBusy: () => false,
      hasPendingInput: () => false,
      publish: () => {},
    },
    schedulerQueue: () => ({
      isSessionBusy: () => false,
      hasQueuedPrompt: () => false,
      isPromptTracked: () => false,
      removeQueuedPrompt: () => {},
      enqueuePrompt: async () => ({ clientId: 'queued-1' }),
    }),
    modelGroupStart: { prepare: async () => null, canRoute: async () => false, exists: async () => false },
    resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
    commitBoundModelGroupDecision: () => {},
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
    readAutoReviewHistory: async () => [],
    scriptBroker: { call: async () => ({}) },
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
    createMessage: async () => ({} as never),
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: () => {},
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => () => {},
    agentHandoffPending: { peek: async () => null, consume: () => {} },
    teammateProjects: {
      readModelChain: async () => [{ harness: 'codex', model: 'buddy-model', providerId: 'buddy-provider', effort: '', fastMode: false }],
      captureHome: async () => ({
        assertCurrent() {},
        canDispatch: () => true,
        confirmDispatch: async () => true,
      } as never),
    },
    projectMutation: <T>(directory: string, mutation: () => Promise<T>): Promise<T> =>
      owners.runProjectMutation(directory, mutation),
  });

  const maker = {
    getSession: () => undefined,
    getSessionMeta: async () => ({ workDir: projectDir, agentKind: 'codex', model: 'buddy-model' }),
    isSessionAlive: () => false,
    closeSession: async () => {},
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };
  await hostScheduler.start({ maker: maker as never, getDb: () => db as never });
  t.after(async () => {
    await hostScheduler.stop();
  });

  const engine = hostScheduler.mcp.getScheduler();
  const created = await engine.create({
    name: 'first', prompt: 'run checks', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    source: 'project', projectConfigId: 'first', workingDir: projectDir,
    agentKind: 'codex', workspaceKind: 'project', useWorktree: false,
    notify: { desktop: false, feishu: false },
  } as never);

  await hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, created.id,
    async () => ({ modelGroup: 'daily' }), undefined);
  const fileContent = await fs.readFile(path.join(projectDir, '.cindy', 'automations', 'schedules.json'), 'utf8');
  assert.ok(fileContent.includes('"modelGroup": "daily"'), 'group written through the real Host lock');

  const second = await engine.create({
    name: 'second', prompt: 'run checks', kind: 'cron', cronExpr: '0 10 * * *', timezone: 'UTC',
    source: 'project', projectConfigId: 'second', workingDir: projectDir,
    agentKind: 'codex', workspaceKind: 'project', useWorktree: false,
    notify: { desktop: false, feishu: false },
  } as never);

  const [modelUpdate, timeSave] = await Promise.all([
    hostScheduler.mcp.updateProjectScheduleModelRoute!(engine, created.id,
      async () => ({ model: 'pinned-model', modelAgentKind: 'codex' as const, providerId: 'pinned-provider' }), undefined),
    hostScheduler.companionAutomationLoader().upsertSchedule(projectDir, {
      id: 'second', name: 'Second', prompt: 'run checks', cronExpr: '0 11 * * *',
    }),
  ]);
  assert.ok(modelUpdate);
  assert.ok(timeSave.updated > 0 || timeSave.inserted > 0);
  const afterContent = await fs.readFile(path.join(projectDir, '.cindy', 'automations', 'schedules.json'), 'utf8');
  assert.ok(afterContent.includes('"model": "pinned-model"'), 'model update survived');
  assert.ok(afterContent.includes('"cronExpr": "0 11 * * *"'), 'time save survived');

  const fire = await engine.runNow(created.id);
  const run = (await engine.listRuns(created.id)).find(entry => entry.id === fire.runId);
  assert.ok(!String(run?.errorMsg ?? '').includes('Project operation unavailable'), String(run?.errorMsg));
});
