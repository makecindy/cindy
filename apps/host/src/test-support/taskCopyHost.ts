import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { acpProviderIdForHarness } from '@cindy/maker-core';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getPluginHarnessRegistry } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { memorySource } from '../../../desktop/src/main/task-migration/resources.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { batchTwoSources } from '../assembly/wiring/services.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { lifoCleanup } from './cleanup.mjs';
import { createTestBindingOwners } from './taskBindingOwners.js';

export interface TaskCopyHostOptions {
  deviceId?: string;
  remote?: string;
  taskLink?: () => unknown;
  queue?: (raw: Database.Database, admission: NonNullable<Awaited<ReturnType<typeof admitHostProfile>>['admission']>) => object;
  bindings?: boolean;
}

export async function taskCopyHost(context: TestContext, peer: object = {}, options: TaskCopyHostOptions = {}) {
  const { deviceId = 'self', remote = 'peer' } = options;
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'task-copy-host-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'previous');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource);
  const state = { held: false, generation: 0, pending: false };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() {},
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  switchOwner('synthetic-a');
  t.after(() => switchOwner(null));
  const owner = getActiveDataOwnerPushStamp();
  const account = ownerScopedUserDataPath();
  await fs.mkdir(account, { recursive: true });
  const raw = new Database(path.join(account, 'fixture.sqlite'));
  t.after(() => raw.close());
  raw.exec(`
    CREATE TABLE orca_teams(id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE TABLE orca_workers(id TEXT PRIMARY KEY, session_id TEXT, team_id TEXT);
  `);
  for (const table of [schema.mediaRefs, schema.mediaBlobs, schema.sessions, schema.messages, schema.sessionPrRefs, schema.ghostCards,
    schema.schedules, schema.sessionGoals, schema.imBindings, schema.sharedTaskEvents, schema.agentInputQueueSnapshots, schema.recentWorkdirs] as SQLiteTable[]) {
    const { name, columns, indexes } = getTableConfig(table);
    raw.exec('CREATE TABLE "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() +
      (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
    for (const index of indexes) {
      const indexColumns = index.config.columns.map(column => '"' + (column as { name: string }).name + '"').join(', ');
      raw.exec('CREATE ' + (index.config.unique ? 'UNIQUE ' : '') + 'INDEX "' + index.config.name + '" ON "' + name + '" (' + indexColumns + ')');
    }
  }
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }) });
  setCurrentDbClient(client, owner.dataOwnerId!);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const profileHoldGeneration = () => state.generation;
  const isOwnerBoundaryPending = () => state.pending;
  const assertWritable = () => { lease.assertCurrent(); };
  const authority = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending, assertWritable, profileHoldGeneration };
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration && !state.pending;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: 'task-copy-host', admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, original) => confirmations.captureDocument(req, getActiveDataOwnerPushStamp, original),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current }));
  t.after(() => confirmations.close());
  const session = { epoch: 1 };
  const bindingLog: string[] = [];
  const bindings = options.bindings ? createTestBindingOwners(raw, bindingLog) : null;
  const ownersAway = { on: false };
  if (bindings) t.after(() => bindings.dispose());
  const services = {
    ...(bindings && {
      hostGoal: { taskMoveBindings: bindings.goals },
      captureMaintenance: () => ownersAway.on ? null : { taskMoveBindings: bindings.schedules },
    }),
    eventHub: createEventHub(), account: { realm: 'global' }, layout: { configDir: root, version: '1.0.0' },
    agentGraph: { maker: { getSession: () => undefined } }, currentGateway: () => null, busy: new Set<string>(),
    captureWave4: owners.capture, currentDeviceId: deviceId,
    runtime: { state: 'ready', owner: owner.dataOwnerId }, profileDir: profile, admission: lease,
    taskWriteAdmission: authority, assertHostIpcWritable: assertWritable, inputQueue: options.queue?.(raw, lease) ?? {
      profileHoldGeneration, isTurnRunning: (id: string) => services.busy.has(id), hasPendingQueuedWork: () => false,
      drainHistories: async () => {},
    },
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, hostLog: { warn() {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {},
    captureDeviceAuthority(peer: string, access: string, authorize: () => void) {
      if (peer !== remote || access !== 'write') return null;
      const epoch = session.epoch;
      const check = () => { authorize(); assert.equal(session.epoch, epoch); };
      return { check, assertDeliveryCurrent: check, catalogCurrent: () => true };
    },
  };
  const link = { getSelfDeviceId: () => deviceId, ...peer };
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current, appPath: root, taskLink: options.taskLink ?? (() => link),
  } as unknown as Parameters<typeof batchTwoSources>[1]);
  (await owners.beginStartup())({ current, batch: {}, second, rotate: async () => assert.fail(), im: { official: () => null } } as never);
  t.after(owners.retire);
  owners.registerOwnerPorts(owner, lease, { binding: { assertCurrent() {}, close: async () => {} } });
  const providerId = acpProviderIdForHarness('example:agent');
  const harness = { key: 'example:agent', availability: { state: 'available' } };
  context.mock.method(getPluginHarnessRegistry(), 'list', () => [harness]);
  const hold = () => { state.held = true; ++state.generation; };
  const memory = { budget: 1024 ** 3 };
  context.mock.method(memorySource, 'read', () => ({ pinned: memory.budget * 4 }));
  const pinMemory = (bytes: number) => { memory.budget = bytes; };
  return { bindings, bindingLog, ownersAway, pinMemory, root, profile, account, raw, client, state, session, owner, link, providerId, harness, hold, switchOwner, confirmations, owners, busy: services.busy,
    maker: services.agentGraph.maker as { getSession(id: string): unknown } };
}
