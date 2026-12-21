import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { WebSocket } from 'ws';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_INSTANCE_HEADER,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { WORKSPACE_MAINTENANCE_PICKERS_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/workspaceMaintenancePickers.js';
import { WORKSPACE_MAINTENANCE_WRITES_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/workspaceMaintenanceWrites.js';
import { DeviceLinkClient, PROTOCOL_VERSION } from '@cindy/device-link';
import {
  beginAppSessionBoundary,
  commitVolatileAppSession,
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { readDesktopProcessIdentity } from '../../../desktop/src/main/desktopProcessIdentity.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import {
  createMaintenanceWindowPickerRegistry,
  type MaintenanceWindowRole,
} from '../../../desktop/src/main/localDb/maintenanceDirectoryPickerCore.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { cancelWorkspaceMove, workspaceMoveStatus } from '../../../desktop/src/main/workspace-migration/service.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createHostMaintenanceBridge } from '../agent/wave4/hostMaintenanceBootstrapCore.js';
import {
  capturePhysicalDirectoryIdentity,
  createMaintenanceDirectoryGrantStore,
  type MaintenanceDirectoryGrantStore,
} from '../agent/wave4/maintenanceDirectoryGrantCore.js';
import { workspaceJournalFileName, workspaceMaintenanceReceiptKind } from '../agent/wave4/maintenanceReceiptKindsCore.js';
import { createWorkspaceMigrationWriteCoordinator } from '../agent/wave4/workspaceMaintenanceWriteCore.js';
import { createEventHub } from '../events.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createMaintenanceDrain } from '../maintenance-drain.js';
import {
  createMaintenanceEvidenceStore,
  type MaintenanceMachine,
} from '../maintenance-exit-proof.js';
import { createMaintenanceSpawn, type BoundReceipt } from '../maintenance-launch.js';
import {
  prepareTreeObservation,
  publishObservedExit,
  registerObservedReceipt,
} from '../maintenance-observer.js';
import type { MaintenanceTarget } from '../maintenance-restart.js';
import { createPlatformClientBridge } from '../platform/client-bridge.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { createInProcessMaintenanceSupervisor } from '../test-support/in-process-maintenance-supervisor.js';
import { idleMaintenanceSources } from '../test-support/maintenance-activity.js';
import { assembleHostMaintenanceDrain } from './maintenance-drain.js';
import { createMigrationProgress } from './migration-progress.js';
import { canScheduleWorkspaceMaintenance, wireWorkspaceMaintenance } from './wiring/workspace-maintenance.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { esmImportSpecifier } from '../test-support/esm-import-specifier.js';
import {
  bindWorkspaceMaintenancePickers,
  type WorkspaceMaintenancePickersPort,
} from './workspace-maintenance-pickers.js';
import {
  bindWorkspaceMaintenanceWrites,
  type WorkspaceMaintenanceWritesPort,
} from './workspace-maintenance-writes.js';

const layout = hostRuntimeLayout();
const drizzleDir = layout.drizzleDir;
const childScript = fileURLToPath(new URL('../../scripts/maintenance-handover-child.ts', import.meta.url));
const slowFsLoader = fileURLToPath(new URL('../loaders/test-slow-fs.ts', import.meta.url));
function childExecArgv(): string[] {
  return process.env.CINDY_TEST_SLOW_FS === '1'
    ? ['--import', 'tsx', '--import', esmImportSpecifier(slowFsLoader)]
    : ['--import', 'tsx'];
}
function waitChildExit(child: ChildProcess): Promise<[number | null, NodeJS.Signals | null]> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve([child.exitCode, child.signalCode]);
  }
  return once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
}
function assertSlowFsPositiveDelay(t: test.TestContext, label: string): void {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
  const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as
    | { seed: number; first: number[] }
    | undefined;
  assert.ok(sample, `${label}: missing slow-fs trace`);
  if (process.env.CINDY_TEST_SLOW_FS_SEED) {
    assert.equal(sample.seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED));
  }
  assert.ok(sample.first.some((ms) => ms > 0), `${label}: expected positive slow-fs delay`);
  t.diagnostic(`slow-fs ${label} seed=${sample.seed} samples=${sample.first.length} maxMs=${Math.max(...sample.first)}`);
}
const ALL_ENTRIES = [
  ...WORKSPACE_MAINTENANCE_PICKERS_IPC,
  ...WORKSPACE_MAINTENANCE_WRITES_IPC,
];
const entryOf = (channel: string) => {
  const entry = ALL_ENTRIES.find((item) => item.channel === channel);
  assert.ok(entry, `missing IPC entry for ${channel}`);
  return entry;
};

function assertRelaunchingAttempt(result: unknown): void {
  const { restartAttempt, ...rest } = result as { relaunching: boolean; restartAttempt?: unknown };
  assert.deepEqual(rest, { relaunching: true });
  assert.equal(typeof restartAttempt, 'string');
}

async function seedOwnerDb(userDataDir: string, ownerId: string, botIds: readonly string[] = []) {
  const opened = await openOwnerDatabase({
    userDataDir,
    ownerId,
    isPackaged: false,
    drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const now = Date.now();
  for (const botId of botIds) {
    opened.db
      .prepare('INSERT INTO bot_profiles (id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(botId, `Bot ${botId}`, 'active', now, now);
  }
  return opened;
}

async function verifyPortRefused(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/control/maintenance-restart`, {
      method: 'POST',
      body: '{}',
      signal: AbortSignal.timeout(2_000),
    });
    return false;
  } catch {
    return true;
  }
}

async function createPlatformHarness(
  t: test.TestContext,
  options: {
    ownerId?: string;
    hasSupervisor?: boolean;
    activeTurns?: () => number;
    fastDrainClock?: boolean;
    wiring?: 'manual' | 'production';
    beforeSupervisorPrepare?: () => Promise<void>;
    aroundReceiptRegistration?: (register: () => Promise<void>) => Promise<void>;
    afterScheduleEntered?: () => void;
    afterRestartHandled?: () => void;
    beforeSupervisorCancelControl?: () => Promise<void>;
    afterBridgePrepareCalled?: () => void;
    beforeFlushPendingCommit?: () => void;
    beforeCommitControl?: () => Promise<void>;
    afterCommitControl?: (status: number) => void;
    remoteLink?: boolean;
  } = {},
) {
  const clean = lifoCleanup(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'd4-prod-wire-')));
  clean.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    assertSlowFsPositiveDelay(t, 'platform-harness');
  });
  const profileDir = path.join(root, 'CindyHost', resolveHostRegion());
  const evidenceDir = path.join(root, 'evidence');
  const importSource = path.join(root, 'legacy-import');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(importSource, { recursive: true, mode: 0o700 });

  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  configureAppDataDir(root);
  configureUserDataDir(profileDir);
  clean.after(() => {
    if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
  });

  const ownerId = options.ownerId ?? 'owner-prod';
  commitVolatileAppSession('cloud', ownerId, true);
  const stamp = getActiveDataOwnerPushStamp();
  const ownerGeneration = stamp.ownerGeneration;
  clean.after(() => {
    commitVolatileAppSession('signed-out', null, true);
  });

  let held = false;
  let holdGeneration = 0;
  const occupancy = await admitHostProfile(
    profileDir,
    root,
    {
      target: profileDir,
      importSource,
      assertCurrent() {
        assert.equal(process.env.CINDY_HOST_APP_DATA_DIR, root);
      },
      async verifyRetirement(directory) {
        return {
          profile: directory,
          inventory: 'complete',
          writerPids: [],
          telegram: 'unused',
          discord: 'unused',
          feishu: 'unused',
        };
      },
    },
    () => held,
  );
  clean.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);

  const botIds = ['bot-a', 'bot-b'];
  const opened = await seedOwnerDb(profileDir, ownerId, botIds);
  const dbClient = createDbClientForHandle({
    db: opened.db,
    drizzle: drizzle(opened.db, { schema }),
  });
  setCurrentDbClient(dbClient, ownerId);
  clean.after(async () => {
    clearCurrentDbClient(dbClient);
    await dbClient.dispose();
    if (opened.db.open) opened.db.close();
  });

  const ownerRoot = ownerScopedUserDataPath();
  for (const botId of botIds) {
    const ws = path.join(ownerRoot, 'bots', botId, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'note.txt'), `workspace:${botId}\n`, 'utf8');
  }

  let currentTime = Date.now();
  const readNow = () => currentTime;
  const advanceNow = (ms: number) => {
    currentTime += ms;
  };

  const profileHolds = createProfileHoldNotifier();
  const writeAdmission = createHostWriteAdmission(() => (held ? 'PROFILE_HELD' : null), () => false);
  const authority = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
    profileHoldGeneration: () => holdGeneration,
    assertWritable() {
      writeAdmission.assertWritable();
      lease.assertCurrent();
    },
  };

  const token = randomUUID();
  const instanceId = randomUUID();
  const identity = await readDesktopProcessIdentity(process.pid);
  assert.ok(identity);
  const hostProcess = {
    pid: process.pid,
    startedAtMs: identity.startedAtMs,
    executablePath: identity.executablePath,
    instanceId,
  };
  const machine: MaintenanceMachine = { machineId: 'prod-machine', bootId: 'prod-boot' };
  const store = createMaintenanceEvidenceStore(evidenceDir, async () => {}, async () => {});
  const idle = () => 0;
  const assembled = options.remoteLink
    ? assembleHostMaintenanceDrain({
        readScope: () => ({
          ownerStamp: getActiveDataOwnerPushStamp(),
          sessionMode: getActiveAppSession().mode,
          boundaryPending: isAppSessionBoundaryPending(),
          profileHeld: held,
          runtimeReady: true,
          startupSettled: true,
          shuttingDown: false,
        }),
        onSessionInvalidated: onAppSessionInvalidated,
        baseSources: {
          'queue-write': idle, interaction: idle, scheduler: idle, background: idle, pi: idle, collaboration: idle,
          turn: () => options.activeTurns?.() ?? 0,
        },
        confirmations: { orca: idle, files: idle, plugins: idle },
        wakeQueues: () => {},
      })
    : null;
  if (assembled) clean.after(() => assembled.lifecycle.dispose());
  const drain = assembled?.maintenance ?? createMaintenanceDrain(
    { ...idleMaintenanceSources(), turn: () => options.activeTurns?.() ?? 0 },
    () => {},
    options.fastDrainClock
      ? {
          now: () => performance.now() * 1000,
          schedule: (cb) => setTimeout(cb, 0),
          clear: (timer) => clearTimeout(timer),
        }
      : undefined,
  );

  let hostEndpoint: { baseUrl: string; token: string } | undefined;
  const supervisor =
    options.hasSupervisor === false
      ? null
      : (() => {
          const observation = prepareTreeObservation();
          observation.bindSuspended({
            observerId: observation.observerId,
            rootMember: 0,
            host: hostProcess,
            resume() {},
            abandonSuspended() {},
          });
          return createInProcessMaintenanceSupervisor({
            instanceId,
            observerId: observation.observerId,
            evidenceDir,
            machine,
            registrarToken: `reg:${instanceId}`,
            profileDir,
            store,
            host: hostProcess,
            observation,
            hostControl: () => {
              assert.ok(hostEndpoint);
              return hostEndpoint;
            },
            beforePrepare: options.beforeSupervisorPrepare,
            beforeCancelControl: options.beforeSupervisorCancelControl,
            ...(options.beforeCommitControl ? { beforeCommitControl: options.beforeCommitControl } : {}),
            ...(options.afterCommitControl ? { afterCommitControl: options.afterCommitControl } : {}),
          });
        })();

  let stops = 0;
  const firstStop = Promise.withResolvers<void>();
  const bridge = createHostMaintenanceBridge({
    profileDir,
    instanceId,
    supervised: supervisor?.session ?? null,
    drain,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isCurrentOwner: () => !held && !isAppSessionBoundaryPending(),
    stopThisInstance: () => {
      stops += 1;
      firstStop.resolve();
    },
  });
  clean.after(() => bridge.dispose());

  const documentRoles = new Map<string, MaintenanceWindowRole>();
  const confirmations = createHostConfirmations({
    current: () => !isAppSessionBoundaryPending(),
  });
  clean.after(() => confirmations.close());

  const homes = createCompanionHomeRegistry();
  let directoryGrants: MaintenanceDirectoryGrantStore | null = null;
  let pickersPort: WorkspaceMaintenancePickersPort;
  let writesPort: WorkspaceMaintenanceWritesPort;
  if (options.wiring === 'production') {
    const wired = wireWorkspaceMaintenance({
      admission: lease,
      captureDocument: (ctx) => confirmations.captureDocument(ctx, getActiveDataOwnerPushStamp, lease),
      hostWriteRefusal: writeAdmission.reason,
      profileHolds,
      taskWriteAdmission: authority,
      profileDir,
      maintenanceBridge: {
        ...bridge,
        registerWorkspaceReceipt: (owner, generation, receipt) => {
          const register = () => bridge.registerWorkspaceReceipt(owner, generation, receipt);
          return options.aroundReceiptRegistration ? options.aroundReceiptRegistration(register) : register();
        },
        prepareSupervisedRestart: (receiptId, signal) => {
          const preparing = bridge.prepareSupervisedRestart(receiptId, signal);
          options.afterBridgePrepareCalled?.();
          return preparing;
        },
        flushPendingCommit: (attemptId) => {
          options.beforeFlushPendingCommit?.();
          bridge.flushPendingCommit(attemptId);
        },
      },
      targetedConfirmations: confirmations,
      documentRole: (doc) => documentRoles.get(doc),
      canSchedule: () => true,
      homes: () => homes,
    });
    pickersPort = wired.workspaceMaintenancePickers;
    writesPort = {
      ...wired.workspaceMaintenanceWrites,
      scheduleWorkspaceMigration: (input, req) => {
        const scheduled = wired.workspaceMaintenanceWrites.scheduleWorkspaceMigration(input, req);
        options.afterScheduleEntered?.();
        return scheduled;
      },
      restartWorkspaceMigration: async (botId, req) => {
        const restarted = await wired.workspaceMaintenanceWrites.restartWorkspaceMigration(botId, req);
        options.afterRestartHandled?.();
        return restarted;
      },
    };
  } else {
    const grants = createMaintenanceDirectoryGrantStore({
      profileDir,
      ownerId,
      ownerGeneration,
      scopeKey: `account:${ownerId}`,
      now: readNow,
    });
    directoryGrants = grants;
    clean.after(() => grants.clear());
    const wsCoordinator = createWorkspaceMigrationWriteCoordinator({
      profileDir,
      lease: () => lease,
      taskWriteAdmission: authority,
      documentRole: (doc) => documentRoles.get(doc) ?? null,
      homes: () => homes,
      canSchedule: () => true,
      selectTargetParentDirectory: async () => null,
      bindMaintenance: async (receipt, action) => {
        action.assertCurrent();
        await bridge.registerWorkspaceReceipt(ownerId, ownerGeneration, receipt);
      },
      relaunchDesktop: async (_botId, receipt, action) => {
        action.assertCurrent();
        await bridge.prepareSupervisedRestart(receipt.id, action.signal);
      },
      confirmations,
      directoryGrants: grants,
    });
    clean.after(() => wsCoordinator.drain());
    pickersPort = {
      chooseWorkspaceMigrationTarget: (botId, useDefault, req) => wsCoordinator.chooseTarget(botId, useDefault, req),
    };
    writesPort = {
      scheduleWorkspaceMigration: (input, req) => wsCoordinator.schedule(input, req),
      restartWorkspaceMigration: (botId, req) => wsCoordinator.restart(botId, req),
      restartWorkspaceMigrationOutcome: (attempt, req) => wsCoordinator.restartOutcome(attempt, req),
    };
  }

  const platformAttached = Promise.withResolvers<void>();
  const platformBridge = createPlatformClientBridge({
    assertCurrent: () => {
      if (held) throw new Error('PROFILE_HELD');
    },
    ownerId,
    profileDir,
    onExecutorAttach() {
      platformAttached.resolve();
      return () => {};
    },
  });
  clean.after(() => platformBridge.close());

  const route = createHostIpcRoute({
    instanceId,
    entries: ALL_ENTRIES,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => authority.assertWritable(),
    bindings: {
      ...bindWorkspaceMaintenancePickers(() => pickersPort),
      ...bindWorkspaceMaintenanceWrites(() => writesPort),
    },
  });

  const windowConfirmResolvers = new Map<string, (requestId: string, approved: boolean) => boolean>();
  const server = createHostServer({
    token,
    instanceId,
    ipcRoute: route,
    events: createEventHub(),
    platformClient: () => platformBridge,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerReady: () => !held && !!getCurrentDbClientSnapshot(),
    migrationProgress: createMigrationProgress(),
    isStartupSettled: () => false,
    ...(bridge.maintenanceControl ? { maintenanceControl: bridge.maintenanceControl } : {}),
    connectController(
      caller: Parameters<typeof confirmations.connect>[0],
      send: Parameters<typeof confirmations.connect>[1],
    ) {
      const disconnect = confirmations.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(id: string, deliver: typeof send) {
          const handle = disconnect.registerDocument(id, getActiveDataOwnerPushStamp(), deliver);
          if (handle) {
            windowConfirmResolvers.set(id, (requestId, approved) =>
              handle.resolve('confirm', requestId, approved),
            );
          }
          return handle;
        },
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  clean.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  hostEndpoint = { baseUrl, token };

  const pickerRegistry = createMaintenanceWindowPickerRegistry({
    readOwner: () => ({ ownerId, ownerGeneration }),
    isBoundaryPending: () => held,
  });
  clean.after(() => pickerRegistry.clear());

  const platformClientId = `desktop-peer-${randomUUID()}`;
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/control/platform/socket`, {
    headers: {
      authorization: `Bearer ${token}`,
      [HOST_INSTANCE_HEADER]: instanceId,
    },
  });
  const rpc = createHostPlatformRpc(ws, {
    assertCurrent: () => {},
    execute: async (raw: unknown, signal: AbortSignal) => {
      const op = raw as Record<string, unknown>;
      if (op.method === 'identity') {
        return { protocol: 1, id: platformClientId, pid: process.pid, frozen: false };
      }
      if (op.method === 'maintenance.chooseDirectory') {
        return pickerRegistry.handlePlatformRequest(op, { ownerId, ownerGeneration }, signal);
      }
      throw new Error(`Unexpected platform op ${String(op.method)}`);
    },
  });
  await once(ws, 'open');
  await platformAttached.promise;
  assert.equal(platformBridge.status().attached, true);
  clean.after(() => {
    rpc.close();
    ws.terminate();
  });

  const openWindow = async (
    windowId: string,
    role: MaintenanceWindowRole,
    pickDirectory: (purpose: 'workspace-migration', signal: AbortSignal) => Promise<string | null>,
    autoApprove = true,
  ) => {
    const docId = randomUUID();
    const docAbort = new AbortController();
    let live = true;
    documentRoles.set(docId, role);
    const unregPicker = pickerRegistry.registerWindow(docId, docAbort.signal, {
      windowId,
      windowRole: role,
      isCurrent: () => live && !docAbort.signal.aborted,
      pickDirectory,
    });
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': ownerId,
      'x-cindy-host-owner-generation': String(ownerGeneration),
      'x-cindy-ipc-document': docId,
      'x-cindy-ipc-contract': hostIpcFingerprint(ALL_ENTRIES[0]!),
      'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
      onState: (s) => {
        if (s.status === 'connected') ready.resolve();
      },
      onError: ready.reject,
      onEvent: (event) => {
        if (event.type === 'plugin_push' && event.channel === 'ghosts:confirm-request') {
          const payload = event.payload as { requestId?: string } | undefined;
          if (!payload?.requestId) return;
          if (autoApprove) {
            queueMicrotask(() => {
              windowConfirmResolvers.get(docId)?.(payload.requestId!, true);
            });
          }
        }
      },
    });
    clean.after(() => {
      stream.stop();
      unregPicker();
      docAbort.abort();
      documentRoles.delete(docId);
    });
    await ready.promise;

    const post = async (channel: string, body: object, extra: Record<string, string> = {}, signal?: AbortSignal) => {
      const res = await fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: { ...headers, ...extra },
        body: JSON.stringify({ owner: getActiveDataOwnerPushStamp(), ...body }),
        signal,
      });
      return {
        status: res.status,
        body: (await res.json()) as { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } },
      };
    };
    const openRes = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(openRes.status, 200);
    const ticket = openRes.body.result as string;

    const invoke = (channel: string, args: readonly unknown[] = [], signal?: AbortSignal) =>
      post(
        channel,
        { documentTicket: ticket, args },
        { 'x-cindy-ipc-contract': hostIpcFingerprint(entryOf(channel)) },
        signal,
      );

    return {
      docId,
      invoke,
      markStale() {
        live = false;
      },
    };
  };

  return {
    root,
    profileDir,
    ownerRoot,
    evidenceDir,
    ownerId,
    ownerGeneration,
    machine,
    store,
    drain,
    assembled,
    clean,
    bridge,
    supervisor,
    server,
    get stops() {
      return stops;
    },
    firstStop: firstStop.promise,
    activeGrantCount() {
      assert.ok(directoryGrants, 'manual wiring owns the directory grant store');
      return directoryGrants.activeGrantCount;
    },
    platformBridge,
    openWindow,
    advanceNow,
    setWindowRole(docId: string, role: MaintenanceWindowRole) {
      documentRoles.set(docId, role);
    },
    setHeld(next: boolean) {
      held = next;
      if (next) {
        holdGeneration += 1;
        profileHolds.notify();
      }
    },
  };
}

test('original-window native picker binds document, session, window, profile, and physical directory across the workspace flow', { timeout: 30_000 }, async (t) => {
  const h = await createPlatformHarness(t);
  const wsParentA = path.join(h.root, 'ws-parent-a');
  const wsSwapParent = path.join(h.root, 'ws-swap-parent');
  for (const dir of [wsParentA, wsSwapParent]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let nextWsPick: string | null = null;
  let pickerCalls = 0;
  const winA = await h.openWindow('win-a', 'main', async () => {
    pickerCalls += 1;
    return nextWsPick;
  });
  const winB = await h.openWindow('win-b', 'secondary', async () => wsParentA);

  const cancelledWs = await winA.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  assert.equal(cancelledWs.status, 200);
  assert.deepEqual(cancelledWs.body.result, { selected: false });
  assert.equal(h.activeGrantCount(), 0);

  const defaultNotMoved = await winA.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', true]);
  assert.equal(defaultNotMoved.status, 200);
  assert.deepEqual(defaultNotMoved.body.result, { selected: false });
  assert.equal(pickerCalls, 1);
  assert.equal(h.activeGrantCount(), 0);

  nextWsPick = wsParentA;
  const pickedWs = await winA.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  assert.equal(pickedWs.status, 200);
  const wsSelection = pickedWs.body.result as { selected: boolean; preview: { grantId: string; target: string } };
  assert.equal(wsSelection.selected, true);
  assert.equal(path.dirname(wsSelection.preview.target), wsParentA);
  assert.equal(h.activeGrantCount(), 1);

  const arbitraryWsPath = await winA.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-a', grantId: wsSelection.preview.grantId, target: '/tmp/evil', restartNow: false },
  ]);
  assert.notEqual(arbitraryWsPath.status, 200);

  const rawWsGrantPath = await winA.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-a', grantId: wsParentA, restartNow: false },
  ]);
  assert.notEqual(rawWsGrantPath.status, 200);

  const crossBotGrant = await winA.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-b', grantId: wsSelection.preview.grantId, restartNow: false },
  ]);
  assert.notEqual(crossBotGrant.status, 200);

  const crossWindowWs = await winB.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-a', grantId: wsSelection.preview.grantId, restartNow: false },
  ]);
  assert.notEqual(crossWindowWs.status, 200);
  assert.equal((await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase, 'none');

  nextWsPick = wsSwapParent;
  const pickedSwapWs = await winA.invoke('local-db:bots:workspace-migration:choose-target', ['bot-b', false]);
  assert.equal(pickedSwapWs.status, 200);
  const wsSwapGrant = (pickedSwapWs.body.result as { preview: { grantId: string } }).preview.grantId;
  const wsMovedAway = path.join(h.root, 'ws-swap-moved');
  fs.renameSync(wsSwapParent, wsMovedAway);
  fs.mkdirSync(wsSwapParent, { recursive: true });
  const replacedWsSchedule = await winA.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-b', grantId: wsSwapGrant, restartNow: false },
  ]);
  assert.notEqual(replacedWsSchedule.status, 200);
  assert.equal((await workspaceMoveStatus(h.ownerRoot, 'bot-b')).phase, 'none');
  assert.deepEqual(h.supervisor?.registeredReceiptIds(), []);

  const scheduledWs = await winA.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-a', grantId: wsSelection.preview.grantId, restartNow: false },
  ]);
  assert.equal(scheduledWs.status, 200);
  assert.equal((scheduledWs.body.result as { status: { phase: string } }).status.phase, 'pending');
  assert.equal(h.supervisor?.registeredReceiptIds().length, 1);
  assert.equal(h.stops, 0);

  const replayedWs = await winA.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-a', grantId: wsSelection.preview.grantId, restartNow: false },
  ]);
  assert.notEqual(replayedWs.status, 200);
  assert.equal(h.supervisor?.registeredReceiptIds().length, 1);
});

test('original-window picker rejects expired grants, mid-dialog window switch, and supports useDefault return', { timeout: 30_000 }, async (t) => {
  const h = await createPlatformHarness(t);
  const wsParent = path.join(h.root, 'ws-parent-exp');
  fs.mkdirSync(wsParent, { recursive: true });

  const pickerEntered = Promise.withResolvers<void>();
  const midDialog = Promise.withResolvers<string | null>();
  const winMid = await h.openWindow('win-mid', 'main', async () => {
    pickerEntered.resolve();
    return midDialog.promise;
  });
  const pendingPick = winMid.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  await pickerEntered.promise;
  winMid.markStale();
  midDialog.resolve(wsParent);
  const staleRes = await pendingPick;
  assert.notEqual(staleRes.status, 200);
  assert.equal(h.activeGrantCount(), 0);

  const winA = await h.openWindow('win-exp', 'main', async () => wsParent);
  const picked = await winA.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  assert.equal(picked.status, 200);
  const grantId = (picked.body.result as { preview: { grantId: string } }).preview.grantId;

  h.advanceNow(15 * 60 * 1000 + 1);
  const expiredRes = await winA.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-a', grantId, restartNow: false },
  ]);
  assert.notEqual(expiredRes.status, 200);
  assert.equal((await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase, 'none');

  const movedPhysical = path.join(h.root, 'already-moved-bot-b');
  fs.mkdirSync(movedPhysical, { recursive: true });
  const botBSource = path.join(h.ownerRoot, 'bots', 'bot-b', 'workspace');
  fs.rmSync(botBSource, { recursive: true, force: true });
  fs.symlinkSync(movedPhysical, botBSource, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(movedPhysical, 'moved.txt'), 'moved-data\n', 'utf8');
  const targetStat = fs.lstatSync(movedPhysical, { bigint: true });
  const parentStat = fs.lstatSync(path.dirname(movedPhysical), { bigint: true });
  const journalsDir = path.join(h.ownerRoot, 'workspace-migrations');
  fs.mkdirSync(journalsDir, { recursive: true });
  const receiptFile = path.join(journalsDir, `${createHash('sha256').update('bot-b').digest('hex')}.json`);
  const identity = await readDesktopProcessIdentity(process.pid);
  fs.writeFileSync(
    receiptFile,
    JSON.stringify({
      version: 1,
      id: randomUUID(),
      botId: 'bot-b',
      target: movedPhysical,
      parentIdentity: `${parentStat.dev}:${parentStat.ino}:${parentStat.birthtimeNs}`,
      sourceIdentity: `${targetStat.dev}:${targetStat.ino}:${targetStat.birthtimeNs}`,
      targetIdentity: `${targetStat.dev}:${targetStat.ino}:${targetStat.birthtimeNs}`,
      processToken: 'completed-seed',
      processIdentity: identity,
      pid: process.pid,
      phase: 'completed',
      backupRemaining: false,
    }),
  );

  let dialogCalled = false;
  const winDefault = await h.openWindow('win-default', 'main', async () => {
    dialogCalled = true;
    return wsParent;
  });
  const winOther = await h.openWindow('win-other', 'secondary', async () => wsParent);
  const chooseDefault = await winDefault.invoke('local-db:bots:workspace-migration:choose-target', ['bot-b', true]);
  assert.equal(chooseDefault.status, 200);
  assert.equal(dialogCalled, false);
  const defaultGrantId = (chooseDefault.body.result as { selected: true; preview: { grantId: string; target: string } }).preview.grantId;

  const wrongWinDefault = await winOther.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-b', grantId: defaultGrantId, restartNow: false },
  ]);
  assert.notEqual(wrongWinDefault.status, 200);

  const okDefault = await winDefault.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-b', grantId: defaultGrantId, restartNow: false },
  ]);
  assert.equal(okDefault.status, 200);
  assert.equal((okDefault.body.result as { status: { phase: string } }).status.phase, 'pending');
  const restartDefault = await winDefault.invoke('local-db:bots:workspace-migration:restart', ['bot-b']);
  assert.equal(restartDefault.status, 200);
  assert.deepEqual(restartDefault.body.result, { relaunching: true });
  assert.equal(h.bridge.hasPendingCommit(), true);
  assert.equal(h.supervisor?.preparedReceiptId(), h.supervisor?.registeredReceiptIds()[0]);
  assert.equal(h.drain.closed, true);
});

test('refuses workspace schedule and restart cleanly when no Host supervisor is registered or Host activity is busy or unknown, and cancels aborted restart replies', { timeout: 30_000 }, async (t) => {
  await t.test('no registered supervisor refuses before writing disk markers', async (st) => {
    const h = await createPlatformHarness(st, { hasSupervisor: false, wiring: 'production' });
    const dir = path.join(h.root, 'no-sup-dir');
    fs.mkdirSync(dir, { recursive: true });
    const win = await h.openWindow('win-nosup', 'main', async () => dir);
    const wsPick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
    assert.equal(wsPick.status, 200);
    const grantId = (wsPick.body.result as { preview: { grantId: string } }).preview.grantId;
    const wsSched = await win.invoke('local-db:bots:workspace-migration:schedule', [
      { botId: 'bot-a', grantId, restartNow: false },
    ]);
    assert.notEqual(wsSched.status, 200);
    assert.equal((await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase, 'none');
    assert.equal(h.stops, 0);
  });

  await t.test('busy Host drain refuses workspace restart without stopping Host or leaving a pending commit', async (st) => {
    let turns = 1;
    const h = await createPlatformHarness(st, { activeTurns: () => turns, fastDrainClock: true, wiring: 'production' });
    const dir = path.join(h.root, 'busy-dir');
    fs.mkdirSync(dir, { recursive: true });
    const win = await h.openWindow('win-busy', 'main', async () => dir);
    const wsPick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
    const grantId = (wsPick.body.result as { preview: { grantId: string } }).preview.grantId;
    const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [
      { botId: 'bot-a', grantId, restartNow: false },
    ]);
    assert.equal(scheduled.status, 200);
    const restart = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
    assert.notEqual(restart.status, 200);
    assert.equal(h.stops, 0);
    assert.equal(h.bridge.hasPendingCommit(), false);
    assert.equal(h.supervisor?.preparedReceiptId(), null);
    assert.equal(h.drain.closed, false);
    assert.equal((await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase, 'pending');
    turns = 0;
  });

  await t.test('unknown Host activity refuses restart; an idle retry commits one stop only after the reply finishes', async (st) => {
    let turns = Number.NaN;
    const h = await createPlatformHarness(st, { activeTurns: () => turns, wiring: 'production' });
    const dir = path.join(h.root, 'unknown-dir');
    fs.mkdirSync(dir, { recursive: true });
    const win = await h.openWindow('win-unknown', 'main', async () => dir);
    const wsPick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
    const grantId = (wsPick.body.result as { preview: { grantId: string } }).preview.grantId;
    const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [
      { botId: 'bot-a', grantId, restartNow: false },
    ]);
    assert.equal(scheduled.status, 200);
    const [receiptId] = h.supervisor?.registeredReceiptIds() ?? [];
    assert.ok(receiptId);

    const unknown = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
    assert.notEqual(unknown.status, 200);
    assert.equal(h.stops, 0);
    assert.equal(h.bridge.hasPendingCommit(), false);
    assert.equal(h.drain.closed, false);

    turns = 0;
    const restarted = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
    assert.equal(restarted.status, 200);
    assertRelaunchingAttempt(restarted.body.result);
    await h.firstStop;
    await h.supervisor?.commitSettled();
    assert.equal(h.stops, 1);
    assert.deepEqual(h.supervisor?.commits, [receiptId]);
    assert.equal(h.bridge.hasPendingCommit(), false);

    const duplicate = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
    assert.notEqual(duplicate.status, 200);
    assert.equal(h.stops, 1);
    assert.deepEqual(h.supervisor?.commits, [receiptId]);
  });

  await t.test('an aborted restart reply cancels the prepared ticket so a retry takes over exactly once', async (st) => {
    let gate: PromiseWithResolvers<void> | null = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const h = await createPlatformHarness(st, {
      wiring: 'production',
      async beforeSupervisorPrepare() {
        const current = gate;
        if (!current) return;
        gate = null;
        entered.resolve();
        await current.promise;
      },
    });
    const dir = path.join(h.root, 'abort-dir');
    fs.mkdirSync(dir, { recursive: true });
    const win = await h.openWindow('win-abort', 'main', async () => dir);
    const wsPick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
    const grantId = (wsPick.body.result as { preview: { grantId: string } }).preview.grantId;
    const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [
      { botId: 'bot-a', grantId, restartNow: false },
    ]);
    assert.equal(scheduled.status, 200);
    const [receiptId] = h.supervisor?.registeredReceiptIds() ?? [];
    assert.ok(receiptId);

    const abort = new AbortController();
    const blocked = gate;
    const aborted = win.invoke('local-db:bots:workspace-migration:restart', ['bot-a'], abort.signal).then(
      () => 'replied',
      (error: unknown) => (error instanceof Error ? error.name : String(error)),
    );
    await entered.promise;
    abort.abort();
    assert.equal(await aborted, 'AbortError');
    blocked?.resolve();

    const retried = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assertRelaunchingAttempt(retried.body.result);
    await h.firstStop;
    await h.supervisor?.commitSettled();
    assert.deepEqual(h.supervisor?.cancels, [receiptId]);
    assert.deepEqual(h.supervisor?.commits, [receiptId]);
    assert.equal(h.stops, 1);
  });
});

test('same-buddy cancel then reschedule restarts with the new receipt only, and a profile pause during prepare never commits', { timeout: 30_000 }, async (t) => {
  await t.test('cancelled receipt stays refused while the rescheduled receipt commits once after the reply', async (st) => {
    const h = await createPlatformHarness(st, { wiring: 'production' });
    const first = path.join(h.root, 'first-parent');
    const second = path.join(h.root, 'second-parent');
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    let parent = first;
    const win = await h.openWindow('win-resched', 'main', async () => parent);

    const pickFirst = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
    const firstGrant = (pickFirst.body.result as { preview: { grantId: string } }).preview.grantId;
    const scheduledFirst = await win.invoke('local-db:bots:workspace-migration:schedule', [
      { botId: 'bot-a', grantId: firstGrant, restartNow: false },
    ]);
    assert.equal(scheduledFirst.status, 200);
    const [firstReceipt] = h.supervisor?.registeredReceiptIds() ?? [];
    assert.ok(firstReceipt);

    const cancelled = await cancelWorkspaceMove(h.ownerRoot, 'bot-a', () => {});
    assert.equal(cancelled.phase, 'cancelled');

    parent = second;
    const pickSecond = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
    const secondPreview = (pickSecond.body.result as { preview: { grantId: string; target: string } }).preview;
    const scheduledSecond = await win.invoke('local-db:bots:workspace-migration:schedule', [
      { botId: 'bot-a', grantId: secondPreview.grantId, restartNow: false },
    ]);
    assert.equal(scheduledSecond.status, 200, JSON.stringify(scheduledSecond.body));
    const secondReceipt = h.supervisor?.registeredReceiptIds().find((id) => id !== firstReceipt);
    assert.ok(secondReceipt);

    await assert.rejects(h.supervisor!.session.prepareRestart(firstReceipt), /prepare_refused/);
    assert.equal(h.supervisor?.preparedReceiptId(), null);
    assert.equal(h.bridge.hasPendingCommit(), false);
    assert.equal(h.drain.closed, false);
    assert.equal(h.stops, 0);

    const restarted = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
    assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
    assertRelaunchingAttempt(restarted.body.result);
    await h.firstStop;
    await h.supervisor?.commitSettled();
    assert.deepEqual(h.supervisor?.commits, [secondReceipt]);
    assert.equal(h.stops, 1);
    const status = await workspaceMoveStatus(h.ownerRoot, 'bot-a');
    assert.equal(status.phase, 'pending');
    assert.equal(status.target, secondPreview.target);
  });

  await t.test('a superseded receipt is released only by its own terminal archive', async (st) => {
    const h = await createPlatformHarness(st, { wiring: 'production' });
    const first = path.join(h.root, 'archive-first');
    const second = path.join(h.root, 'archive-second');
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    let parent = first;
    const win = await h.openWindow('win-archive', 'main', async () => parent);
    const schedule = async () => {
      const pick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
      const grantId = (pick.body.result as { preview: { grantId: string } }).preview.grantId;
      const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [
        { botId: 'bot-a', grantId, restartNow: false },
      ]);
      assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
    };
    await schedule();
    const [firstReceipt] = h.supervisor?.registeredReceiptIds() ?? [];
    assert.ok(firstReceipt);
    await cancelWorkspaceMove(h.ownerRoot, 'bot-a', () => {});
    parent = second;
    await schedule();

    const migrations = path.join(h.ownerRoot, 'workspace-migrations');
    const current = JSON.parse(fs.readFileSync(path.join(migrations, workspaceJournalFileName('bot-a')), 'utf8')) as {
      id: string;
      processToken: string;
    };
    assert.notEqual(current.id, firstReceipt);
    const archive = path.join(
      migrations,
      'history',
      createHash('sha256').update('bot-a').digest('hex'),
      `${firstReceipt}.json`,
    );
    const archived = fs.readFileSync(archive, 'utf8');
    const identity = await readDesktopProcessIdentity(process.pid);
    assert.ok(identity);
    const registrar = { pid: process.pid, startedAtMs: identity.startedAtMs, executablePath: identity.executablePath, instanceId: 'prior' };
    const target = (pid = process.pid): MaintenanceTarget => ({
      host: registrar,
      ownerGeneration: h.ownerGeneration,
      receipt: {
        profileIdentity: capturePhysicalDirectoryIdentity(h.profileDir).maintenanceIdentity,
        ownerId: h.ownerId,
        botId: 'bot-a',
        receiptId: firstReceipt,
        registrar: { ...registrar, pid },
      },
    });
    const classify = (registrarToken?: string, pid?: number) =>
      workspaceMaintenanceReceiptKind.classifyOnDisk({ profileDir: h.profileDir, target: target(pid), registrarToken });

    assert.deepEqual(await classify(current.processToken), { state: 'terminal', terminal: 'cancelled', backupRemaining: false });
    assert.equal((await classify('maintenance-v1:other-registrar')).state, 'unknown');
    assert.equal((await classify(undefined, process.pid + 1_000_000)).state, 'unknown');

    fs.writeFileSync(archive, JSON.stringify({ ...JSON.parse(archived), phase: 'pending' }));
    assert.deepEqual(await classify(), { state: 'unknown', reason: 'Workspace migration journal superseded while still active' });

    fs.rmSync(archive);
    assert.equal((await classify()).state, 'unknown');
  });

  await t.test('a profile pause while the supervisor prepares refuses the restart without a stop or pending commit', async (st) => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const h = await createPlatformHarness(st, {
      wiring: 'production',
      async beforeSupervisorPrepare() {
        entered.resolve();
        await gate.promise;
      },
    });
    const dir = path.join(h.root, 'pause-dir');
    fs.mkdirSync(dir, { recursive: true });
    const win = await h.openWindow('win-pause', 'main', async () => dir);
    const wsPick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
    const grantId = (wsPick.body.result as { preview: { grantId: string } }).preview.grantId;
    const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [
      { botId: 'bot-a', grantId, restartNow: false },
    ]);
    assert.equal(scheduled.status, 200);

    const restart = win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
    await entered.promise;
    h.setHeld(true);
    gate.resolve();
    const reply = await restart;
    assert.notEqual(reply.status, 200);
    await h.supervisor?.commitSettled();
    assert.deepEqual(h.supervisor?.commits, []);
    assert.equal(h.bridge.hasPendingCommit(), false);
    assert.equal(h.stops, 0);
    assert.equal((await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase, 'pending');
  });
});

test('real temporary child processes prove controlled exit, endpoint revocation, and successor cold-start workspace migration', { timeout: 60_000 }, async (t) => {
  const clean = lifoCleanup(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'd4-child-ws-')));
  clean.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = path.join(root, 'profile');
  const evidenceDir = path.join(root, 'evidence');
  const targetParent = path.join(root, 'moved-parent');
  const targetDir = path.join(targetParent, 'bot-child-workspace');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });

  const ownerId = 'owner-child-ws';
  const ownerRoot = ownerScopedPath(profileDir, ownerId);
  const seeded = await seedOwnerDb(profileDir, ownerId, ['bot-child']);
  seeded.db.close();
  const sourceWorkspace = path.join(ownerRoot, 'bots', 'bot-child', 'workspace');
  fs.mkdirSync(sourceWorkspace, { recursive: true });
  fs.writeFileSync(path.join(sourceWorkspace, 'hello.txt'), 'real-child-workspace-data\n', 'utf8');
  const profileIdentity = capturePhysicalDirectoryIdentity(profileDir).maintenanceIdentity;

  const machine: MaintenanceMachine = { machineId: 'child-ws-machine', bootId: 'child-ws-boot' };
  const store = createMaintenanceEvidenceStore(evidenceDir, async () => {}, async () => {});
  const oldInstanceId = randomUUID();
  const children: ChildProcess[] = [];
  clean.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && !child.signalCode) {
        child.kill('SIGKILL');
        await waitChildExit(child);
      }
    }
    assertSlowFsPositiveDelay(t, 'child-handover');
  });

  const registrar = fork(
    childScript,
    [
      'workspace-registrar',
      profileDir,
      ownerId,
      evidenceDir,
      machine.machineId,
      machine.bootId,
      oldInstanceId,
      '1',
      targetDir,
      'bot-child',
      'busy',
    ],
    { execArgv: childExecArgv(), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  children.push(registrar);
  const [armed] = (await once(registrar, 'message')) as [
    { phase: string; host: MaintenanceTarget['host']; port: number },
  ];
  assert.equal(armed.phase, 'armed');

  const observation = prepareTreeObservation();
  observation.bindSuspended({
    observerId: observation.observerId,
    rootMember: 0,
    host: armed.host,
    resume() {},
    abandonSuspended() {},
  });

  const regPromise = once(registrar, 'message');
  registrar.send({ type: 'register' });
  const [bindReq] = (await regPromise) as [
    { phase: string; receipt: { id: string; botId: string; processToken: string } },
  ];
  assert.equal(bindReq.phase, 'bind-request');
  const oldTarget: MaintenanceTarget = {
    host: armed.host,
    ownerGeneration: 1,
    receipt: {
      profileIdentity,
      ownerId,
      botId: bindReq.receipt.botId,
      receiptId: bindReq.receipt.id,
      registrar: armed.host,
    },
  };
  const oldStamp = await registerObservedReceipt(
    store,
    observation,
    oldTarget,
    machine,
    bindReq.receipt.processToken,
  );
  const doneReg = once(registrar, 'message');
  registrar.send({ type: 'bound', target: oldTarget, stamp: oldStamp });
  const [registered] = (await doneReg) as [{ phase: string; receiptId: string; processToken: string }];
  assert.equal(registered.phase, 'registered');

  const busyPrepare = await fetch(`http://127.0.0.1:${armed.port}/control/maintenance-restart`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'prepare', receiptId: registered.receiptId }),
  });
  assert.equal(busyPrepare.status, 409);

  const rogueResultFile = path.join(root, 'rogue-ws-result.json');
  const rogue = fork(
    childScript,
    [
      'successor-open',
      profileDir,
      ownerId,
      evidenceDir,
      machine.machineId,
      machine.bootId,
      'none',
      'unverified-workspace',
      'none',
      randomUUID(),
      rogueResultFile,
    ],
    { execArgv: childExecArgv(), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  children.push(rogue);
  await waitChildExit(rogue);
  const rogueOutcome = JSON.parse(fs.readFileSync(rogueResultFile, 'utf8')) as { ok: boolean; message?: string };
  assert.equal(rogueOutcome.ok, false);
  assert.match(rogueOutcome.message ?? '', /MIGRATION_REQUIRES_MAINTENANCE_PROOF/);
  assert.equal((await workspaceMoveStatus(ownerRoot, 'bot-child')).phase, 'pending');

  registrar.send({ type: 'set-turns', count: 0 });
  const prepRes = await fetch(`http://127.0.0.1:${armed.port}/control/maintenance-restart`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'prepare', receiptId: registered.receiptId }),
  });
  assert.equal(prepRes.status, 200);
  const { ticket } = (await prepRes.json()) as { ticket: string };

  const registrarExited = once(registrar, 'exit');
  const commitRes = await fetch(`http://127.0.0.1:${armed.port}/control/maintenance-restart`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'commit', receiptId: registered.receiptId, ticket }),
  });
  assert.equal(commitRes.status, 202);
  const [exitCode] = (await registrarExited) as [number | null];
  assert.equal(exitCode, 0);

  observation.receive({ sequence: 1, type: 'exited', member: 0 });
  observation.receive({ sequence: 2, type: 'sealed' });
  assert.equal(await verifyPortRefused(armed.port), true);
  await publishObservedExit(store, oldTarget, machine, oldStamp, observation, {
    verifyEndpointRevoked: () => verifyPortRefused(armed.port),
  });

  const markerBeforeForgery = fs.readFileSync(path.join(ownerRoot, 'workspace-migrations', workspaceJournalFileName('bot-child')));
  for (const [label, receipt] of [
    ['account', { ...oldTarget.receipt, ownerId: 'owner-someone-else' }],
    ['profile', { ...oldTarget.receipt, profileIdentity: `${oldTarget.receipt.profileIdentity}-other` }],
  ] as const) {
    const forgedBoundFile = path.join(root, `forged-${label}-bound.json`);
    const forgedResultFile = path.join(root, `forged-${label}-result.json`);
    const forgedTarget: MaintenanceTarget = { ...oldTarget, receipt };
    fs.writeFileSync(forgedBoundFile, JSON.stringify([{ target: forgedTarget, stamp: oldStamp }]), 'utf8');
    const forged = fork(
      childScript,
      [
        'successor-open',
        profileDir,
        ownerId,
        evidenceDir,
        machine.machineId,
        machine.bootId,
        'none',
        'workspace',
        forgedBoundFile,
        randomUUID(),
        forgedResultFile,
      ],
      { execArgv: childExecArgv(), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    );
    children.push(forged);
    await waitChildExit(forged);
    const forgedOutcome = JSON.parse(fs.readFileSync(forgedResultFile, 'utf8')) as { ok: boolean; message?: string };
    assert.equal(forgedOutcome.ok, false, label);
    assert.match(forgedOutcome.message ?? '', /Wrong writer handover/, label);
    assert.deepEqual(
      fs.readFileSync(path.join(ownerRoot, 'workspace-migrations', workspaceJournalFileName('bot-child'))),
      markerBeforeForgery,
      label,
    );
    assert.equal(fs.existsSync(targetDir), false, label);
  }

  const successorBoundFile = path.join(root, 'successor-ws-bound.json');
  const successorResultFile = path.join(root, 'successor-ws-result.json');
  const boundSuccessors: BoundReceipt[] = [];
  const spawnSuccessor = createMaintenanceSpawn({
    store,
    ownerRoot,
    machine,
    prior: [{ target: oldTarget, stamp: oldStamp }],
    hasExited: async () => true,
    ownerGeneration: () => 2,
    waitForEndpointRevocation: async () => true,
    onObservedHost() {},
    onBound(bound) {
      boundSuccessors.push(bound);
      fs.writeFileSync(successorBoundFile, JSON.stringify(boundSuccessors), 'utf8');
    },
    async armAtCreatorGate(_cmd, _args, _opts, obs) {
      const successorInstanceId = randomUUID();
      const child = fork(
        childScript,
        [
          'successor-open',
          profileDir,
          ownerId,
          evidenceDir,
          machine.machineId,
          machine.bootId,
          obs.observerId,
          'workspace',
          successorBoundFile,
          successorInstanceId,
          successorResultFile,
        ],
        { execArgv: childExecArgv(), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
      );
      children.push(child);
      const childIdentity = await readDesktopProcessIdentity(child.pid!);
      assert.ok(childIdentity);
      return {
        child,
        tree: {
          observerId: obs.observerId,
          rootMember: 0,
          host: {
            pid: child.pid!,
            startedAtMs: childIdentity.startedAtMs,
            executablePath: childIdentity.executablePath,
            instanceId: successorInstanceId,
          },
        },
      };
    },
  });

  const launched = await spawnSuccessor(process.execPath, [], {}, {
    profile: profileDir,
    timeoutMs: 15_000,
    inspect: async () => null,
  });
  assert.ok(launched.child);
  await waitChildExit(launched.child);
  const successorOutcome = JSON.parse(fs.readFileSync(successorResultFile, 'utf8')) as { ok: boolean; message?: string };
  assert.equal(successorOutcome.ok, true, successorOutcome.message);
  assert.equal(boundSuccessors.length, 1);
  assert.equal(boundSuccessors[0]!.target.receipt.receiptId, registered.receiptId);
  assert.equal(fs.lstatSync(sourceWorkspace).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(targetDir, 'hello.txt'), 'utf8'), 'real-child-workspace-data\n');
  const finalStatus = await workspaceMoveStatus(ownerRoot, 'bot-child');
  assert.equal(finalStatus.phase, 'completed');
  assert.equal(finalStatus.backupRemaining, false);
});

test('unlocked receipt cancelled immediately before supervisor preparation cannot stop the Host', { timeout: 30000 }, async t => {
  let cancelled = false;
  const h = await createPlatformHarness(t, {
    wiring: 'production',
    async beforeSupervisorPrepare() {
      if (cancelled) return;
      const result = await cancelWorkspaceMove(h.ownerRoot, 'bot-a', () => {});
      cancelled = result.phase === 'cancelled';
    },
  });
  let dir = path.join(h.root, 'first-move');
  fs.mkdirSync(dir);
  const win = await h.openWindow('win-cancel-race', 'main', async () => dir);
  async function schedule() {
    const pick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
    const grantId = (pick.body.result as { preview: { grantId: string } }).preview.grantId;
    const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId, restartNow: false }]);
    assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  }
  await schedule();
  const [old] = h.supervisor!.registeredReceiptIds();
  const reply = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  await h.supervisor!.commitSettled();
  assert.equal(cancelled, true);
  assert.notEqual(reply.status, 200);
  assert.deepEqual(h.supervisor!.commits, []);
  assert.equal(h.bridge.hasPendingCommit(), false);
  assert.equal(h.supervisor!.preparedReceiptId(), null);
  assert.equal(h.stops, 0);
  assert.equal(h.drain.closed, false);
  assert.equal((await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase, 'cancelled');
  dir = path.join(h.root, 'second-move');
  fs.mkdirSync(dir);
  await schedule();
  const replacement = h.supervisor!.registeredReceiptIds().find(id => id !== old);
  assert.ok(replacement);
  const retry = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  await h.firstStop;
  await h.supervisor!.commitSettled();
  assert.deepEqual(h.supervisor!.commits, [replacement]);
  assert.equal(h.stops, 1);
});

test('a schedule failing after receipt registration discards its own receipt even when another buddy schedule arrives meanwhile', { timeout: 30000 }, async t => {
  const secondEntered = Promise.withResolvers<void>();
  let entered = 0;
  let registrations = 0;
  let secondReply: Promise<{ status: number; body: { result?: unknown } }> | undefined;
  let launchSecond: () => void = () => {};
  const h = await createPlatformHarness(t, {
    wiring: 'production',
    afterScheduleEntered() {
      entered += 1;
      if (entered === 2) secondEntered.resolve();
    },
    async aroundReceiptRegistration(register) {
      registrations += 1;
      await register();
      if (registrations !== 1) return;
      launchSecond();
      await secondEntered.promise;
      throw new Error('injected failure after receipt registration');
    },
  });
  let dir = path.join(h.root, 'first-buddy-move');
  fs.mkdirSync(dir);
  const win = await h.openWindow('win-leak-race', 'main', async () => dir);
  async function grantFor(botId: string): Promise<string> {
    const pick = await win.invoke('local-db:bots:workspace-migration:choose-target', [botId, false]);
    assert.equal(pick.status, 200, JSON.stringify(pick.body));
    return (pick.body.result as { preview: { grantId: string } }).preview.grantId;
  }
  const grantA = await grantFor('bot-a');
  dir = path.join(h.root, 'second-buddy-move');
  fs.mkdirSync(dir);
  const grantB = await grantFor('bot-b');
  launchSecond = () => {
    secondReply = win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-b', grantId: grantB, restartNow: false }]);
  };
  const first = await win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId: grantA, restartNow: false }]);
  assert.ok(secondReply);
  const second = await secondReply;
  assert.deepEqual(
    {
      first: first.status === 200,
      second: second.status,
      registered: h.supervisor!.registeredReceiptIds().length,
      botA: (await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase,
      botB: (await workspaceMoveStatus(h.ownerRoot, 'bot-b')).phase,
      stops: h.stops,
    },
    { first: false, second: 200, registered: 1, botA: 'none', botB: 'pending', stops: 0 },
  );
});

test('a restart reply refused by the final reply check never stops the Host, keeps the accepted move, and a valid retry stops once', { timeout: 30000 }, async t => {
  let invalidateAfterRestart: (() => void) | null = null;
  const h = await createPlatformHarness(t, {
    wiring: 'production',
    afterRestartHandled() {
      const invalidate = invalidateAfterRestart;
      invalidateAfterRestart = null;
      invalidate?.();
    },
  });
  const dir = path.join(h.root, 'final-check-move');
  fs.mkdirSync(dir);
  const win = await h.openWindow('win-final-check', 'main', async () => dir);
  const pick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  const grantId = (pick.body.result as { preview: { grantId: string } }).preview.grantId;
  const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId, restartNow: false }]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const [receipt] = h.supervisor!.registeredReceiptIds();
  assert.ok(receipt);

  invalidateAfterRestart = () => h.setWindowRole(win.docId, 'secondary');
  const refused = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  await h.supervisor!.commitSettled();
  assert.deepEqual(
    {
      status: refused.status,
      commits: h.supervisor!.commits,
      stops: h.stops,
      pending: h.bridge.hasPendingCommit(),
      prepared: h.supervisor!.preparedReceiptId(),
      registered: h.supervisor!.registeredReceiptIds(),
      phase: (await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase,
      drainClosed: h.drain.closed,
    },
    { status: 409, commits: [], stops: 0, pending: false, prepared: null, registered: [receipt], phase: 'pending', drainClosed: false },
  );

  const retryWin = await h.openWindow('win-final-check-retry', 'main', async () => dir);
  const retry = await retryWin.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  await h.firstStop;
  await h.supervisor!.commitSettled();
  assert.deepEqual({ commits: h.supervisor!.commits, stops: h.stops }, { commits: [receipt], stops: 1 });
});

test('a retry prepared while the abandoned ticket cancel is still in flight waits for it, gets a fresh ticket, and commits once', { timeout: 30000 }, async t => {
  let invalidateAfterRestart: (() => void) | null = null;
  const cancelReached = Promise.withResolvers<void>();
  const cancelBarrier = Promise.withResolvers<void>();
  let gateNextCancel = true;
  const retryCalled = Promise.withResolvers<number>();
  let bridgePrepares = 0;
  const h = await createPlatformHarness(t, {
    wiring: 'production',
    afterRestartHandled() {
      const invalidate = invalidateAfterRestart;
      invalidateAfterRestart = null;
      invalidate?.();
    },
    async beforeSupervisorCancelControl() {
      if (!gateNextCancel) return;
      gateNextCancel = false;
      cancelReached.resolve();
      await cancelBarrier.promise;
    },
    afterBridgePrepareCalled() {
      bridgePrepares += 1;
      if (bridgePrepares === 2) retryCalled.resolve(h.supervisor!.prepareCalls());
    },
  });
  const dir = path.join(h.root, 'barrier-move');
  fs.mkdirSync(dir);
  const win = await h.openWindow('win-barrier', 'main', async () => dir);
  const pick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  const grantId = (pick.body.result as { preview: { grantId: string } }).preview.grantId;
  const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId, restartNow: false }]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const [receipt] = h.supervisor!.registeredReceiptIds();

  invalidateAfterRestart = () => h.setWindowRole(win.docId, 'secondary');
  const refused = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  await cancelReached.promise;

  const retryWin = await h.openWindow('win-barrier-retry', 'main', async () => dir);
  const retryReply = retryWin.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  const supervisorPreparesWhileCancelPending = await retryCalled.promise;
  assert.deepEqual(
    { supervisorPreparesWhileCancelPending, tickets: h.supervisor!.tickets.length, stops: h.stops },
    { supervisorPreparesWhileCancelPending: 1, tickets: 1, stops: 0 },
  );
  cancelBarrier.resolve();
  const retry = await retryReply;
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  await h.firstStop;
  await h.supervisor!.commitSettled();
  const [oldTicket, freshTicket] = h.supervisor!.tickets;
  assert.deepEqual(
    {
      tickets: h.supervisor!.tickets.length,
      fresh: freshTicket !== oldTicket,
      cancels: h.supervisor!.cancels,
      commits: h.supervisor!.commits,
      stops: h.stops,
    },
    { tickets: 2, fresh: true, cancels: [receipt], commits: [receipt], stops: 1 },
  );
});

test('immediate restart after a busy schedule remains retriable with exactly the already-persisted receipt', { timeout: 90000 }, async t => {
  let busy = 1;
  const h = await createPlatformHarness(t, { wiring: 'production', activeTurns: () => busy });
  const dir = path.join(h.root, 'busy-now');
  fs.mkdirSync(dir);
  const win = await h.openWindow('win-immediate-busy', 'main', async () => dir);
  const pick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  const grantId = (pick.body.result as { preview: { grantId: string } }).preview.grantId;
  const immediate = await win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId, restartNow: true }]);
  const pending = await workspaceMoveStatus(h.ownerRoot, 'bot-a');
  console.log('immediate busy', JSON.stringify({ status: immediate.status, phase: pending.phase, receipts: h.supervisor!.registeredReceiptIds().length, stops: h.stops, error: immediate.body.error }));
  assert.equal(h.stops, 0);
  assert.equal(h.bridge.hasPendingCommit(), false);
  assert.equal(h.drain.closed, false);
  assert.equal(pending.phase, 'pending');
  const [receipt] = h.supervisor!.registeredReceiptIds();
  assert.ok(receipt);
  busy = 0;
  const retry = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  console.log('idle retry', JSON.stringify({ status: retry.status, result: retry.body.result, error: retry.body.error }));
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  await h.firstStop;
  await h.supervisor!.commitSettled();
  assert.deepEqual(h.supervisor!.commits, [receipt]);
  assert.equal(h.stops, 1);
});

const RESTART_OUTCOME = 'local-db:bots:workspace-migration:restart-outcome';

async function refusedStopHarness(t: test.TestContext) {
  const state = { busy: 0, busyOnFlush: false, gate: null as null | { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }, decided: [] as number[] };
  const h = await createPlatformHarness(t, {
    wiring: 'production',
    activeTurns: () => state.busy,
    beforeFlushPendingCommit() {
      if (!state.busyOnFlush) return;
      state.busyOnFlush = false;
      state.busy = 1;
    },
    async beforeCommitControl() {
      const gate = state.gate;
      if (!gate) return;
      gate.entered.resolve();
      await gate.release.promise;
    },
    afterCommitControl(status) {
      state.decided.push(status);
    },
  });
  const dir = path.join(h.root, 'refused-stop-move');
  fs.mkdirSync(dir);
  const win = await h.openWindow('win-refused-stop', 'main', async () => dir);
  const pick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  const grantId = (pick.body.result as { preview: { grantId: string } }).preview.grantId;
  const outcomeOf = (target: typeof win, attempt: unknown) => target.invoke(RESTART_OUTCOME, [attempt]);
  const snapshot = async () => ({
    stops: h.stops,
    commits: [...h.supervisor!.commits],
    refusedCommits: [...h.supervisor!.refusedCommits],
    pending: h.bridge.hasPendingCommit(),
    registered: h.supervisor!.registeredReceiptIds(),
    phase: (await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase,
    drainClosed: h.drain.closed,
  });
  async function acceptedRetry(receipt: string, refusedAttempt: string) {
    state.busy = 0;
    state.gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const retry = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    const retryResult = retry.body.result as { relaunching: boolean; restartAttempt?: string };
    assert.equal(retryResult.relaunching, true);
    assert.ok(retryResult.restartAttempt && retryResult.restartAttempt !== refusedAttempt);
    const events: string[] = [];
    const waiting = outcomeOf(win, retryResult.restartAttempt).then(reply => {
      events.push('outcome');
      return reply;
    });
    await state.gate.entered.promise;
    events.push('released');
    state.gate.release.resolve();
    const accepted = await waiting;
    await h.firstStop;
    await h.supervisor!.commitSettled();
    assert.deepEqual(accepted.body.result, { outcome: 'accepted' });
    assert.deepEqual(events, ['released', 'outcome']);
    const stale = await outcomeOf(win, refusedAttempt);
    assert.deepEqual(stale.body.result, { outcome: 'refused' });
    const again = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
    assert.notEqual(again.status, 200);
    const final = await snapshot();
    assert.deepEqual(
      { stops: final.stops, commits: final.commits, refusedCommits: final.refusedCommits, decided: state.decided },
      { stops: 1, commits: [receipt], refusedCommits: [receipt], decided: [409, 202] },
    );
  }
  return { h, win, grantId, state, outcomeOf, snapshot, acceptedRetry };
}

test('an explicit workspace restart whose stop is refused after the reply tells the original window, keeps the move, and its explicit retry stops once', { timeout: 60000 }, async t => {
  const { h, win, grantId, state, outcomeOf, snapshot, acceptedRetry } = await refusedStopHarness(t);
  const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId, restartNow: false }]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const [receipt] = h.supervisor!.registeredReceiptIds();
  assert.ok(receipt);

  state.busyOnFlush = true;
  const restarted = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  const result = restarted.body.result as { relaunching: boolean; restartAttempt?: string };
  assert.equal(result.relaunching, true);
  assert.equal(typeof result.restartAttempt, 'string');
  const refused = await outcomeOf(win, result.restartAttempt);
  assert.deepEqual({ status: refused.status, result: refused.body.result }, { status: 200, result: { outcome: 'refused' } });
  await h.supervisor!.commitSettled();
  assert.deepEqual(await snapshot(), {
    stops: 0, commits: [], refusedCommits: [receipt], pending: false, registered: [receipt], phase: 'pending', drainClosed: false,
  });

  const other = await h.openWindow('win-refused-stop-other', 'main', async () => null);
  const foreign = await outcomeOf(other, result.restartAttempt);
  assert.notEqual(foreign.status, 200, JSON.stringify(foreign.body));
  const unknownToken = await outcomeOf(win, 'not-issued');
  assert.notEqual(unknownToken.status, 200, JSON.stringify(unknownToken.body));
  const late = await outcomeOf(win, result.restartAttempt);
  assert.deepEqual(late.body.result, { outcome: 'refused' });

  await acceptedRetry(receipt, result.restartAttempt!);
});

test('a schedule that asks to restart now and whose stop is refused after the reply keeps the move pending, tells the original window, and its explicit retry stops once', { timeout: 60000 }, async t => {
  const { h, win, grantId, state, outcomeOf, snapshot, acceptedRetry } = await refusedStopHarness(t);
  state.busyOnFlush = true;
  const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId, restartNow: true }]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const result = scheduled.body.result as { relaunching: boolean; restartAttempt?: string; status: { phase: string } };
  assert.equal(result.relaunching, true);
  assert.equal(result.status.phase, 'pending');
  assert.equal(typeof result.restartAttempt, 'string');
  const [receipt] = h.supervisor!.registeredReceiptIds();
  assert.ok(receipt);
  const refused = await outcomeOf(win, result.restartAttempt);
  assert.deepEqual(refused.body.result, { outcome: 'refused' });
  await h.supervisor!.commitSettled();
  assert.deepEqual(await snapshot(), {
    stops: 0, commits: [], refusedCommits: [receipt], pending: false, registered: [receipt], phase: 'pending', drainClosed: false,
  });

  await acceptedRetry(receipt, result.restartAttempt!);
});

test('while the stop decision is still unknown, a closed query, a role switch and a repeated click neither refuse nor resend, and the held stop lands once', { timeout: 60000 }, async t => {
  const { h, win, grantId, state, outcomeOf } = await refusedStopHarness(t);
  const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId, restartNow: false }]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const [receipt] = h.supervisor!.registeredReceiptIds();
  state.gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  const restarted = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  const attempt = (restarted.body.result as { restartAttempt?: string }).restartAttempt;
  assert.ok(attempt);
  await state.gate.entered.promise;

  const closing = new AbortController();
  const closed = win.invoke(RESTART_OUTCOME, [attempt], closing.signal).then(
    reply => ({ settled: 'reply' as const, status: reply.status, body: reply.body }),
    () => ({ settled: 'aborted' as const }),
  );
  closing.abort();
  const closedResult = await closed;
  assert.notDeepEqual((closedResult as { body?: { result?: unknown } }).body?.result, { outcome: 'refused' });

  h.setWindowRole(win.docId, 'secondary');
  const switched = await outcomeOf(win, attempt);
  assert.notEqual(switched.status, 200, JSON.stringify(switched.body));
  h.setWindowRole(win.docId, 'main');

  const repeated = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.notEqual(repeated.status, 200, JSON.stringify(repeated.body));
  assert.deepEqual({ stops: h.stops, commits: h.supervisor!.commits, decided: state.decided }, { stops: 0, commits: [], decided: [] });

  const waiting = outcomeOf(win, attempt);
  state.gate.release.resolve();
  const accepted = await waiting;
  await h.firstStop;
  await h.supervisor!.commitSettled();
  assert.deepEqual(accepted.body.result, { outcome: 'accepted' });
  assert.deepEqual(
    { stops: h.stops, commits: h.supervisor!.commits, refusedCommits: h.supervisor!.refusedCommits, decided: state.decided, prepares: h.supervisor!.prepareCalls() },
    { stops: 1, commits: [receipt], refusedCommits: [], decided: [202], prepares: 2 },
  );
});

test('a schedule with restart now whose reply is lost never stops or issues a usable attempt, unlike a delivered attempt whose later queries time out', { timeout: 60000 }, async t => {
  let gate: PromiseWithResolvers<void> | null = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const h = await createPlatformHarness(t, {
    wiring: 'production',
    async beforeSupervisorPrepare() {
      const current = gate;
      if (!current) return;
      gate = null;
      entered.resolve();
      await current.promise;
    },
  });
  const dir = path.join(h.root, 'lost-schedule-reply');
  fs.mkdirSync(dir);
  const win = await h.openWindow('win-lost-reply', 'main', async () => dir);
  const pick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  const grantId = (pick.body.result as { preview: { grantId: string } }).preview.grantId;

  const abort = new AbortController();
  const blocked = gate;
  const lost = win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId, restartNow: true }], abort.signal).then(
    () => 'replied',
    (error: unknown) => (error instanceof Error ? error.name : String(error)),
  );
  await entered.promise;
  abort.abort();
  assert.equal(await lost, 'AbortError');
  blocked?.resolve();
  await h.supervisor!.commitSettled();
  const [receipt] = h.supervisor!.registeredReceiptIds();
  assert.ok(receipt);
  assert.deepEqual(
    { stops: h.stops, commits: h.supervisor!.commits, pending: h.bridge.hasPendingCommit(), phase: (await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase },
    { stops: 0, commits: [], pending: false, phase: 'pending' },
  );

  const restarted = await win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  const attempt = (restarted.body.result as { restartAttempt?: string }).restartAttempt;
  assert.ok(attempt);
  const timedOut = new AbortController();
  const firstQuery = win.invoke(RESTART_OUTCOME, [attempt], timedOut.signal).then(() => 'replied', () => 'timed-out');
  timedOut.abort();
  assert.equal(await firstQuery, 'timed-out');
  const asked = await win.invoke(RESTART_OUTCOME, [attempt]);
  await h.firstStop;
  await h.supervisor!.commitSettled();
  assert.deepEqual(asked.body.result, { outcome: 'accepted' });
  assert.deepEqual({ stops: h.stops, commits: h.supervisor!.commits, cancels: h.supervisor!.cancels }, { stops: 1, commits: [receipt], cancels: [receipt] });
});

async function untilTrue(condition: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    // real-wait: real Device Link sockets and the assembled drain change state off the test clock
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function remoteLinkHarness(t: test.TestContext) {
  const state = { decided: [] as number[], onCommit: null as null | (() => Promise<void>) };
  const h = await createPlatformHarness(t, {
    wiring: 'production',
    remoteLink: true,
    async beforeCommitControl() {
      const run = state.onCommit;
      state.onCommit = null;
      await run?.();
    },
    afterCommitControl(status) {
      state.decided.push(status);
    },
  });
  const lifecycle = h.assembled!.lifecycle;
  const activity = h.assembled!.activity;
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'phone'] } as never);
  h.clean.after(() => relay.close());
  const phone = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-phone',
    getHello: () => ({ deviceName: 'phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }),
  } as never);
  h.clean.after(() => phone.stop());

  const registerIdleRuntime = () => {
    const stamp = getActiveDataOwnerPushStamp();
    const idleTerminal = { maintenanceActiveCount: () => 0 };
    lifecycle.setWindowTerminal(idleTerminal);
    lifecycle.registerHostTerminal(idleTerminal, stamp);
    lifecycle.registerPluginRuntime({ maintenanceActivity: () => ({ ownerStamp: stamp, ghost: 0, slot: 0, settled: true }) }, stamp);
    lifecycle.registerPluginGateway({ maintenanceActiveCount: () => 0 }, stamp);
  };

  async function startLink() {
    registerIdleRuntime();
    let gate: null | { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } = null;
    const link = createHostDeviceLink({
      maintenance: h.drain,
      profileDir: h.profileDir,
      worktree: createHostWorktreeLifecycle(h.profileDir),
      version: '1.0.0-test',
      sessionInTurn: () => false,
      getWsUrl: () => relay.url,
      getToken: async () => 'synthetic-host',
      canRegister: () => true,
      invoke: async (route: string) => {
        if (route !== '/api/usage/model-pricing') return { status: 404, body: { message: `unexpected ${route}` } };
        const current = gate;
        gate = null;
        if (current) {
          current.entered.resolve();
          await current.release.promise;
        }
        return { status: 200, body: { xd: {} } };
      },
      subscribe: () => () => {},
      createRuntimeSession: async () => { throw new Error('unused'); },
      closeRuntimeSession: async () => { throw new Error('unused'); },
      disableShareAvailability: async () => { throw new Error('unused'); },
      profileHold: () => null,
      profileHoldGeneration: () => 1,
      deviceDirectory: async () => ['host', 'phone'],
    } as never);
    h.clean.after(() => link.stop());
    lifecycle.registerDeviceLink(link, link.maintenanceActivity().ownerStamp);
    await link.setEnabled(true);
    await untilTrue(() => link.state().status === 'online');
    if (phone.getStatus() !== 'online') phone.start();
    await untilTrue(() => phone.getStatus() === 'online');
    await phone.openLink('host', { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
    return {
      link,
      async busy() {
        const held = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
        gate = held;
        const reply = phone.invoke('host', { channel: 'maker:usage:model-pricing', args: [] }, undefined, { noResultCache: true })
          .then((value: { ok: boolean }) => (value.ok ? 'ok' : 'failed'), () => 'failed');
        await Promise.race([held.entered.promise, reply.then((value: string) => { throw new Error(`remote call returned early: ${value}`); })]);
        return { release: () => held.release.resolve(), reply };
      },
    };
  }

  const dir = path.join(h.root, 'remote-link-move');
  fs.mkdirSync(dir);
  const win = await h.openWindow('win-remote-link', 'main', async () => dir);
  const pick = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  const grantId = (pick.body.result as { preview: { grantId: string } }).preview.grantId;
  const first = await startLink();
  const outcomeOf = (attempt: unknown) => win.invoke(RESTART_OUTCOME, [attempt]);
  const retire = (link: Awaited<ReturnType<typeof startLink>>['link']) =>
    lifecycle.runDisposal(async (retireKinds) => {
      retireKinds('deviceLink');
      await link.stop();
    });
  const attemptOf = (reply: { body: { result?: unknown } }) => (reply.body.result as { restartAttempt?: string } | undefined)?.restartAttempt;
  const snapshot = async () => ({
    stops: h.stops,
    commits: [...h.supervisor!.commits],
    refused: [...h.supervisor!.refusedCommits],
    decided: [...state.decided],
    phase: (await workspaceMoveStatus(h.ownerRoot, 'bot-a')).phase,
  });
  return { h, win, grantId, state, activity, first, startLink, outcomeOf, retire, attemptOf, snapshot };
}

test('a schedule that asks to restart now while the old Device Link is closed but still settling keeps the move, tells the original window the restart was refused, refuses an explicit restart without stopping, and after a new link takes over one explicit retry stops once', { timeout: 90000 }, async t => {
  const r = await remoteLinkHarness(t);
  const busy = await r.first.busy();
  const settling = r.retire(r.first.link);
  assert.deepEqual({ remote: r.activity.probes.remote(), link: r.first.link.maintenanceActivity().settled }, { remote: null, link: false });

  const scheduled = await r.win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId: r.grantId, restartNow: true }]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const result = scheduled.body.result as { relaunching: boolean; status: { phase: string } };
  assert.deepEqual({ relaunching: result.relaunching, phase: result.status.phase }, { relaunching: true, phase: 'pending' });
  const first = r.attemptOf(scheduled);
  assert.ok(first);
  assert.deepEqual((await r.outcomeOf(first)).body.result, { outcome: 'refused' });
  const [receipt] = r.h.supervisor!.registeredReceiptIds();
  assert.ok(receipt);

  const explicit = await r.win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.deepEqual({ status: explicit.status, code: explicit.body.error?.code }, { status: 409, code: 'PRECONDITION_FAILED' }, JSON.stringify(explicit.body));
  assert.deepEqual(await r.snapshot(), { stops: 0, commits: [], refused: [], decided: [], phase: 'pending' });

  busy.release();
  assert.equal(await busy.reply, 'failed');
  await settling;
  assert.deepEqual(r.first.link.maintenanceActivity().settled, true);
  await r.startLink();
  assert.equal(r.activity.probes.remote(), 0);
  const retry = await r.win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  const second = r.attemptOf(retry);
  assert.ok(second && second !== first);
  assert.deepEqual((await r.outcomeOf(second)).body.result, { outcome: 'accepted' });
  await r.h.firstStop;
  await r.h.supervisor!.commitSettled();
  assert.deepEqual((await r.outcomeOf(first)).body.result, { outcome: 'refused' });
  assert.deepEqual(await r.snapshot(), { stops: 1, commits: [receipt], refused: [], decided: [202], phase: 'pending' });
});

test('a schedule that asks to restart now and waits on a busy Device Link tells the original window the restart was refused when that link is retired before it drains, keeps the move, and one explicit retry on the new link stops once', { timeout: 90000 }, async t => {
  const r = await remoteLinkHarness(t);
  const busy = await r.first.busy();
  const scheduling = r.win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId: r.grantId, restartNow: true }]);
  await untilTrue(() => r.h.drain.closed);
  assert.equal(r.activity.probes.remote(), 2);
  assert.equal(r.h.stops, 0);

  const settling = r.retire(r.first.link);
  const scheduled = await scheduling;
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  assert.equal((scheduled.body.result as { status: { phase: string } }).status.phase, 'pending');
  const first = r.attemptOf(scheduled);
  assert.ok(first);
  assert.deepEqual((await r.outcomeOf(first)).body.result, { outcome: 'refused' });
  const [receipt] = r.h.supervisor!.registeredReceiptIds();
  assert.deepEqual(await r.snapshot(), { stops: 0, commits: [], refused: [], decided: [], phase: 'pending' });

  busy.release();
  await busy.reply;
  await settling;
  await r.startLink();
  const retry = await r.win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  const second = r.attemptOf(retry);
  assert.ok(second);
  assert.deepEqual((await r.outcomeOf(second)).body.result, { outcome: 'accepted' });
  await r.h.firstStop;
  await r.h.supervisor!.commitSettled();
  assert.deepEqual(await r.snapshot(), { stops: 1, commits: [receipt], refused: [], decided: [202], phase: 'pending' });
});

for (const entry of ['restart', 'schedule'] as const) test(`a drained ${entry} whose Device Link closes before the stop commit and has not settled is refused to the original window, and one explicit retry on the new link stops once`, { timeout: 90000 }, async t => {
  const r = await remoteLinkHarness(t);
  if (entry === 'restart') {
    const scheduled = await r.win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId: r.grantId, restartNow: false }]);
    assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  }
  const closing: string[] = [];
  let settling: Promise<void> | undefined;
  r.state.onCommit = async () => {
    settling = r.retire(r.first.link);
    closing.push(`remote=${r.activity.probes.remote()}:settled=${r.first.link.maintenanceActivity().settled}`);
  };
  const reply = entry === 'restart'
    ? await r.win.invoke('local-db:bots:workspace-migration:restart', ['bot-a'])
    : await r.win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId: r.grantId, restartNow: true }]);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const first = r.attemptOf(reply);
  assert.ok(first);
  assert.deepEqual((await r.outcomeOf(first)).body.result, { outcome: 'refused' });
  await r.h.supervisor!.commitSettled();
  const [receipt] = r.h.supervisor!.registeredReceiptIds();
  assert.deepEqual(closing, ['remote=null:settled=false']);
  assert.deepEqual(await r.snapshot(), { stops: 0, commits: [], refused: [receipt], decided: [409], phase: 'pending' });

  await settling;
  await r.startLink();
  const retry = await r.win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  const second = r.attemptOf(retry);
  assert.ok(second);
  assert.deepEqual((await r.outcomeOf(second)).body.result, { outcome: 'accepted' });
  await r.h.firstStop;
  await r.h.supervisor!.commitSettled();
  assert.deepEqual((await r.outcomeOf(first)).body.result, { outcome: 'refused' });
  assert.deepEqual(await r.snapshot(), { stops: 1, commits: [receipt], refused: [receipt], decided: [409, 202], phase: 'pending' });
});

for (const handover of [
  { name: 'a same-account generation change', nextOwner: 'owner-prod' },
  { name: 'an account switch', nextOwner: 'owner-next' },
] as const) test(`${handover.name} while the stop decision is unknown and the old Device Link is closed but still settling never stops the Host for the old receipt, ends the in-flight original-window query without an outcome, and refuses later queries and restarts from that window`, { timeout: 90000 }, async t => {
  const r = await remoteLinkHarness(t);
  const scheduled = await r.win.invoke('local-db:bots:workspace-migration:schedule', [{ botId: 'bot-a', grantId: r.grantId, restartNow: false }]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const [receipt] = r.h.supervisor!.registeredReceiptIds();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.state.onCommit = async () => {
    entered.resolve();
    await release.promise;
  };
  const restarted = await r.win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  const attempt = r.attemptOf(restarted);
  assert.ok(attempt);
  await entered.promise;
  const inFlight = r.outcomeOf(attempt);
  const before = getActiveDataOwnerPushStamp();

  const boundary = beginAppSessionBoundary();
  const settling = r.retire(r.first.link);
  assert.deepEqual(r.first.link.maintenanceActivity().settled, false);
  commitVolatileAppSession('cloud', handover.nextOwner, true);
  boundary();
  const after = getActiveDataOwnerPushStamp();
  assert.deepEqual(after, { dataOwnerId: handover.nextOwner, ownerGeneration: before.ownerGeneration + 1 });
  const ended = await inFlight;
  assert.deepEqual({ status: ended.status, code: ended.body.error?.code }, { status: 409, code: 'owner_scope_changed' });

  release.resolve();
  await r.h.supervisor!.commitSettled();
  const late = await r.outcomeOf(attempt);
  assert.notEqual(late.status, 200, JSON.stringify(late.body));
  const again = await r.win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  assert.notEqual(again.status, 200, JSON.stringify(again.body));
  await settling;
  await r.startLink();
  await r.h.supervisor!.commitSettled();
  assert.deepEqual(await r.snapshot(), { stops: 0, commits: [], refused: [receipt], decided: [409], phase: 'pending' });
});

test('canScheduleWorkspaceMaintenance requires a supervised writable Host without passive shared user data', () => {
  let supervised = true;
  let refusal: string | null = null;
  let boundaryPending = false;
  const previousPassive = process.env.XDT_PASSIVE_SHARED_USER_DATA;
  delete process.env.XDT_PASSIVE_SHARED_USER_DATA;
  const ports = {
    maintenanceBridge: { isSupervised: () => supervised } as Parameters<typeof canScheduleWorkspaceMaintenance>[0]['maintenanceBridge'],
    hostWriteRefusal: () => refusal,
    taskWriteAdmission: { isOwnerBoundaryPending: () => boundaryPending } as Parameters<typeof canScheduleWorkspaceMaintenance>[0]['taskWriteAdmission'],
  };
  try {
    assert.equal(canScheduleWorkspaceMaintenance(ports), true);
    supervised = false;
    assert.equal(canScheduleWorkspaceMaintenance(ports), false);
    supervised = true;
    refusal = 'profile held';
    assert.equal(canScheduleWorkspaceMaintenance(ports), false);
    refusal = null;
    boundaryPending = true;
    assert.equal(canScheduleWorkspaceMaintenance(ports), false);
    boundaryPending = false;
    process.env.XDT_PASSIVE_SHARED_USER_DATA = '1';
    assert.equal(canScheduleWorkspaceMaintenance(ports), false);
    delete process.env.XDT_PASSIVE_SHARED_USER_DATA;
    assert.equal(canScheduleWorkspaceMaintenance({ ...ports, maintenanceBridge: undefined }), false);
  } finally {
    if (previousPassive === undefined) delete process.env.XDT_PASSIVE_SHARED_USER_DATA;
    else process.env.XDT_PASSIVE_SHARED_USER_DATA = previousPassive;
  }
});

test('server waits for HTTP reply finish before flushing a Host restart commit and cancels commit if the socket closes mid-flush', { timeout: 30_000 }, async (t) => {
  const h = await createPlatformHarness(t, { wiring: 'production' });
  let mode: 'idle' | 'hold' = 'idle';
  const writeGate: {
    current: {
      socket: import('node:net').Socket;
      finishWrite: () => void;
      failWrite: (error: Error) => void;
    } | null;
  } = { current: null };
  let writeCaptured = Promise.withResolvers<void>();
  const wrapSocket = (socket: import('node:net').Socket) => {
    const rawWrite = socket._write.bind(socket);
    const rawWritev = socket._writev?.bind(socket);
    socket._write = function wrappedWrite(chunk, encoding, callback) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (mode === 'hold' && text.includes('"relaunching":true')) {
        mode = 'idle';
        let released = false;
        writeGate.current = {
          socket,
          finishWrite: () => {
            if (released) return;
            released = true;
            rawWrite(chunk, encoding, callback);
          },
          failWrite: (error: Error) => {
            if (released) return;
            released = true;
            callback(error);
          },
        };
        writeCaptured.resolve();
        return;
      }
      rawWrite(chunk, encoding, callback);
    };
    if (rawWritev) {
      socket._writev = function wrappedWritev(chunks, callback) {
        const text = chunks
          .map(entry => (Buffer.isBuffer(entry.chunk) ? entry.chunk.toString('utf8') : String(entry.chunk)))
          .join('');
        if (mode === 'hold' && text.includes('"relaunching":true')) {
          mode = 'idle';
          let released = false;
          writeGate.current = {
            socket,
            finishWrite: () => {
              if (released) return;
              released = true;
              rawWritev(chunks, callback);
            },
            failWrite: (error: Error) => {
              if (released) return;
              released = true;
              callback(error);
            },
          };
          writeCaptured.resolve();
          return;
        }
        rawWritev(chunks, callback);
      };
    }
  };
  h.server.on('connection', wrapSocket);
  t.after(() => {
    h.server.off('connection', wrapSocket);
    writeGate.current?.finishWrite();
  });

  const wsParent = path.join(h.root, 'ws-flush-parent');
  fs.mkdirSync(wsParent, { recursive: true });
  const win = await h.openWindow('win-flush', 'main', async () => wsParent);
  const picked = await win.invoke('local-db:bots:workspace-migration:choose-target', ['bot-a', false]);
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  const grantId = (picked.body.result as { preview: { grantId: string } }).preview.grantId;
  const scheduled = await win.invoke('local-db:bots:workspace-migration:schedule', [
    { botId: 'bot-a', grantId, restartNow: false },
  ]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));

  const readGate = () => writeGate.current;
  mode = 'hold';
  const abortedCall = win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']).catch(() => null);
  await writeCaptured.promise;
  const abortedGate = readGate();
  assert.ok(abortedGate);
  assert.equal(h.bridge.hasPendingCommit(), true);
  assert.deepEqual(h.supervisor!.commits, []);
  assert.equal(h.stops, 0);

  abortedGate.socket.destroy();
  await abortedCall;
  await untilTrue(() => !h.bridge.hasPendingCommit());
  await untilTrue(() => !h.drain.closed);
  await h.supervisor!.commitSettled();
  assert.deepEqual(h.supervisor!.commits, []);
  assert.equal(h.stops, 0);

  writeGate.current = null;
  writeCaptured = Promise.withResolvers<void>();
  mode = 'hold';
  const erroredCall = win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']).catch(() => null);
  await writeCaptured.promise;
  const erroredGate = readGate();
  assert.ok(erroredGate);
  assert.equal(h.bridge.hasPendingCommit(), true);
  assert.deepEqual(h.supervisor!.commits, []);
  assert.equal(h.stops, 0);

  erroredGate.failWrite(new Error('broken pipe'));
  await erroredCall;
  await untilTrue(() => !h.bridge.hasPendingCommit());
  await untilTrue(() => !h.drain.closed);
  await h.supervisor!.commitSettled();
  assert.deepEqual(h.supervisor!.commits, []);
  assert.equal(h.stops, 0);

  writeGate.current = null;
  writeCaptured = Promise.withResolvers<void>();
  mode = 'hold';
  const flushedCall = win.invoke('local-db:bots:workspace-migration:restart', ['bot-a']);
  await writeCaptured.promise;
  const flushedGate = readGate();
  assert.ok(flushedGate);
  assert.equal(h.bridge.hasPendingCommit(), true);
  assert.deepEqual(h.supervisor!.commits, []);
  assert.equal(h.stops, 0);

  flushedGate.finishWrite();
  const reply = await flushedCall;
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal((reply.body.result as { relaunching: boolean }).relaunching, true);
  await h.firstStop;
  await h.supervisor!.commitSettled();
  assert.equal(h.stops, 1);
  assert.equal(h.supervisor!.commits.length, 1);
});
