import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { WORKSPACE_MAINTENANCE_WRITES_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/workspaceMaintenanceWrites.js';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.js';
import { readDesktopProcessIdentity } from '../../../desktop/src/main/desktopProcessIdentity.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { workspaceMoveStatus } from '../../../desktop/src/main/workspace-migration/service.js';
import { workspaceEntryIdentity } from '../../../desktop/src/main/workspace-migration/tree.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import {
  createWorkspaceMaintenanceHandoverBridge,
  createWorkspaceMigrationWriteCoordinator,
} from '../agent/wave4/workspaceMaintenanceWriteCore.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import {
  createMaintenanceEvidenceStore,
  type MaintenanceMachine,
} from '../maintenance-exit-proof.js';
import type { BoundReceipt } from '../maintenance-launch.js';
import { prepareTreeObservation } from '../maintenance-observer.js';
import type { MaintenanceTarget } from '../maintenance-restart.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  bindWorkspaceMaintenanceWrites,
  type WorkspaceMaintenanceWritesPort,
} from './workspace-maintenance-writes.js';

const layout = hostRuntimeLayout();
const WS_SCHEDULE = 'local-db:bots:workspace-migration:schedule';
const WS_RESTART = 'local-db:bots:workspace-migration:restart';
const TEST_PREPARE_WS_CHOOSE = 'test-maintenance:choose-target';
const TEST_PREPARE_WS_CANCEL = 'test-maintenance:cancel-workspace';

const helperEntries: readonly HostIpcEntry[] = [
  {
    channel: TEST_PREPARE_WS_CHOOSE,
    contractVersion: 1,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    access: 'write',
    nativeOnly: true,
    documentScope: 'connection',
    params: [{ type: 'json' }],
    result: { type: 'json' },
  },
  {
    channel: TEST_PREPARE_WS_CANCEL,
    contractVersion: 1,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    access: 'write',
    nativeOnly: true,
    documentScope: 'connection',
    params: [{ type: 'json' }],
    result: { type: 'json' },
  },
];

const allEntries: readonly HostIpcEntry[] = [...WORKSPACE_MAINTENANCE_WRITES_IPC, ...helperEntries];

async function createWriteFixture(
  context: TestContext,
  options: { ownerId?: string; teardownLog?: string[] } = {},
) {
  const t = lifoCleanup(context);
  const logStep = (step: string) => {
    options.teardownLog?.push(step);
  };
  const ownerId = options.ownerId ?? 'owner-d4-writes';
  const botId = 'local-buddy';
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'd4-writes-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  const proofDir = path.join(root, 'proof');
  const targetParent = path.join(root, 'target-parent');
  for (const dir of [profile, importSource, proofDir, targetParent]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const openHandles = new Set<{ open: boolean }>();
  t.after(async () => {
    for (const handle of openHandles) assert.equal(handle.open, false);
    assert.equal(getCurrentDbClientSnapshot(), null);
    if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
    await fs.promises.rm(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
    logStep('rm-root');
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as
        | { seed: string; first: number[] }
        | undefined;
      assert.ok(sample && sample.first.some((ms) => ms > 0));
    }
  });

  const state = {
    held: false,
    holdGeneration: 0,
    afterEnqueue: undefined as (() => void) | undefined,
    boundary: false,
    wsStops: [] as Array<{ receiptId: string; bound: BoundReceipt }>,
    controlActivity: 'drained' as 'drained' | 'busy',
    admissionClosed: true,
    writableControl: true,
    beforeWsBind: undefined as (() => Promise<void> | void) | undefined,
    afterWsBind: undefined as (() => Promise<void> | void) | undefined,
    afterWsRestart: undefined as (() => Promise<void> | void) | undefined,
    canScheduleWs: true,
    onCanScheduleWs: undefined as (() => void) | undefined,
  };

  const occupancy = await admitHostProfile(
    profile,
    root,
    {
      target: profile,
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
    () => state.held,
  );
  t.after(async () => {
    await occupancy.release();
    logStep('occupancy-release');
  });
  const lease = occupancy.admission;
  assert.ok(lease);

  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', ownerId, true);
  const owner = getActiveDataOwnerPushStamp();
  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });

  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    admission: lease,
  });
  openHandles.add(opened.db);
  const now = Date.now();
  opened.db.prepare(
    `INSERT INTO bot_profiles (id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(botId, 'Local Buddy', 'active', now, now);
  opened.db.prepare(
    `INSERT INTO bot_profiles (id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run('deleting-buddy', 'Deleting Buddy', 'deleting', now, now);

  const client = createDbClientForHandle({
    db: opened.db,
    drizzle: drizzle(opened.db, { schema }),
  });
  setCurrentDbClient(client, ownerId);
  let activeDbClosed = false;
  async function closeActiveDb() {
    if (activeDbClosed) return;
    activeDbClosed = true;
    clearCurrentDbClient(client);
    await client.dispose();
    if (opened.db.open) opened.db.close();
  }
  t.after(async () => {
    await closeActiveDb();
    logStep('db-close');
  });

  const sourceWorkspace = path.join(ownerRoot, 'bots', botId, 'workspace');
  fs.mkdirSync(sourceWorkspace, { recursive: true });
  fs.writeFileSync(path.join(sourceWorkspace, 'notes.txt'), 'buddy-workspace-payload-v1');
  fs.mkdirSync(path.join(sourceWorkspace, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(sourceWorkspace, 'nested', 'data.json'), '{"ok":true}');

  const homes = createCompanionHomeRegistry();
  const authority = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => state.boundary || isAppSessionBoundaryPending(),
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable: () => lease.assertCurrent(),
  };
  const confirmations = createHostConfirmations({
    current: () => !state.boundary && !isAppSessionBoundaryPending(),
  });
  t.after(() => {
    confirmations.close();
    logStep('confirmations-close');
  });

  const processIdentity = await readDesktopProcessIdentity(process.pid);
  assert.ok(processIdentity);
  const instanceId = randomUUID();
  const hostIdentity: MaintenanceTarget['host'] = {
    instanceId,
    pid: process.pid,
    startedAtMs: processIdentity.startedAtMs,
    executablePath: processIdentity.executablePath,
  };
  const machine: MaintenanceMachine = { machineId: 'test-machine', bootId: 'test-boot-1' };
  const store = createMaintenanceEvidenceStore(proofDir, async () => {});
  const observation = prepareTreeObservation();
  observation.bindSuspended({
    observerId: observation.observerId,
    rootMember: 0,
    host: hostIdentity,
    resume() {},
    abandonSuspended() {},
  });
  let endpointRevoked = false;
  const profileIdentity = workspaceEntryIdentity(fs.lstatSync(profile, { bigint: true }));
  const handover = createWorkspaceMaintenanceHandoverBridge({
    store,
    observation,
    machine,
    owner: { profileIdentity, ownerId },
    currentHost: () => ({ host: hostIdentity, ownerGeneration: owner.ownerGeneration }),
    assertCompatibleWriters: () => {
      lease.assertCurrent();
    },
    waitForEndpointRevocation: async () => endpointRevoked,
    readControlCheck: () => ({
      phase: 'pending',
      activity: state.controlActivity,
      admissionClosed: state.admissionClosed,
      writableControl: state.writableControl,
    }),
    isCurrentOwner: () => !state.held && !state.boundary && !isAppSessionBoundaryPending(),
    onStopThisInstance: (receiptId, bound) => {
      state.wsStops.push({ receiptId, bound });
    },
  });

  let firstDocument = '';
  const wsCoordinator = createWorkspaceMigrationWriteCoordinator({
    profileDir: profile,
    lease: () => lease,
    taskWriteAdmission: authority,
    documentRole: (id) => (id === firstDocument ? 'main' : 'secondary'),
    homes: () => homes,
    canSchedule: () => {
      state.onCanScheduleWs?.();
      return state.canScheduleWs;
    },
    confirmations,
    async selectTargetParentDirectory({ registration, assertCurrent }) {
      assertCurrent();
      return { registration, parent: targetParent };
    },
    async bindMaintenance(receipt, action) {
      await state.beforeWsBind?.();
      action.assertCurrent();
      await handover.bindMaintenance(receipt);
      await state.afterWsBind?.();
    },
    async relaunchDesktop(_botId, receipt, action) {
      action.assertCurrent();
      await handover.requestControlledRestart(receipt.id);
      await state.afterWsRestart?.();
    },
  });
  t.after(async () => {
    await wsCoordinator.drain();
    logStep('ws-drain');
  });

  const portImpl: WorkspaceMaintenanceWritesPort = {
    scheduleWorkspaceMigration: (input, req) => {
      const call = wsCoordinator.schedule(input, req);
      state.afterEnqueue?.();
      return call;
    },
    restartWorkspaceMigration: (id, req) => {
      const call = wsCoordinator.restart(id, req);
      state.afterEnqueue?.();
      return call;
    },
    restartWorkspaceMigrationOutcome: (attempt, req) => wsCoordinator.restartOutcome(attempt, req),
  };

  const assembled = bindWorkspaceMaintenanceWrites(() => portImpl);

  const token = randomUUID();
  const route = createHostIpcRoute({
    instanceId,
    entries: allEntries,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: lease.assertCurrent,
    bindings: {
      ...assembled,
      [TEST_PREPARE_WS_CHOOSE]: ([input], ctx) => {
        const { botId: id, useDefault = false } = input as { botId: string; useDefault?: boolean };
        return wsCoordinator.chooseTarget(id, useDefault, ctx);
      },
      [TEST_PREPARE_WS_CANCEL]: ([id], ctx) => {
        const call = wsCoordinator.cancel(id as string, ctx);
        state.afterEnqueue?.();
        return call;
      },
    },
  });

  const windowConfirmResolvers = new Map<string, (requestId: string, approved: boolean) => boolean>();
  const server = createHostServer({
    instanceId,
    token,
    ipcRoute: route,
    events: createEventHub(),
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerReady: () => !state.boundary && !!getCurrentDbClientSnapshot(),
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
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    logStep('server-close');
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function openWindow(onConfirmation?: (prompt: { id: string; title: string; body: string }) => boolean | Promise<boolean>) {
    const documentId = randomUUID();
    if (!firstDocument) firstDocument = documentId;
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': ownerId,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': documentId,
      'x-cindy-ipc-contract': hostIpcFingerprint(allEntries[0]!),
      'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const prompts: Array<{ id: string; title: string; body: string }> = [];
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
      onState: (s) => {
        if (s.status === 'connected') ready.resolve();
      },
      onError: ready.reject,
      onEvent: (event) => {
        if (event.type === 'plugin_push' && event.channel === 'ghosts:confirm-request') {
          const payload = event.payload as { requestId?: string; title?: string; body?: string } | undefined;
          if (!payload?.requestId) return;
          const prompt = {
            id: payload.requestId,
            title: payload.title ?? '',
            body: payload.body ?? '',
          };
          prompts.push(prompt);
          Promise.resolve(onConfirmation ? onConfirmation(prompt) : true).then((approved) => {
            windowConfirmResolvers.get(documentId)?.(payload.requestId!, approved);
          });
        }
      },
    });
    t.after(async () => {
      await stream.stop();
      logStep('stream-stop');
    });
    await ready.promise;

    const post = async (channel: string, body: object, extra: Record<string, string> = {}) => {
      const res = await fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: { ...headers, ...extra },
        body: JSON.stringify({ owner: getActiveDataOwnerPushStamp(), ...body }),
      });
      return {
        status: res.status,
        ...(await res.json()) as { ok: boolean; result: unknown; error?: { code: string; message: string } },
      };
    };
    const openedDoc = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(openedDoc.status, 200);
    return {
      documentId,
      prompts,
      stop: stream.stop,
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: openedDoc.result }),
      call: (channel: string, args: readonly unknown[] = []) =>
        post(
          channel,
          { documentTicket: openedDoc.result, args },
          {
            'x-cindy-ipc-contract': hostIpcFingerprint(
              allEntries.find((e) => e.channel === channel)!,
            ),
          },
        ),
    };
  }

  return {
    root,
    profile,
    ownerId,
    ownerRoot,
    botId,
    opened,
    client,
    sourceWorkspace,
    targetParent,
    homes,
    lease,
    state,
    wsCoordinator,
    store,
    machine,
    observation,
    handover,
    openWindow,
    trackCleanup(step: () => unknown) {
      t.after(step);
    },
    trackDb(db: { open: boolean; close(): unknown }) {
      openHandles.add(db);
      t.after(() => {
        if (db.open) db.close();
        logStep('reopened-db-close');
      });
    },
    closeActiveDb,
    async sealObservedExit() {
      endpointRevoked = true;
      assert.equal(observation.receive({ sequence: 1, type: 'exited', member: 0 }), true);
      assert.equal(observation.receive({ sequence: 2, type: 'sealed' }), true);
      const sealed = await Promise.all(handover.getAllRetirements());
      assert.ok(sealed.length > 0 && sealed.every(Boolean));
    },
    async bindSyntheticSuccessor(priorBounds: readonly BoundReceipt[]): Promise<Map<string, BoundReceipt>> {
      const successorHost: MaintenanceTarget['host'] = {
        instanceId: randomUUID(),
        pid: process.pid + 10_000,
        startedAtMs: processIdentity.startedAtMs + 5_000,
        executablePath: processIdentity.executablePath,
      };
      const successorObserver = randomUUID();
      const boundSuccessors = new Map<string, BoundReceipt>();
      await store.launchSuccessors(priorBounds, machine, async (bind) => {
        const stamps = await bind(
          successorHost,
          priorBounds[0]!.target.ownerGeneration,
          successorObserver,
          () => {},
        );
        for (let i = 0; i < priorBounds.length; i += 1) {
          const prior = priorBounds[i]!;
          boundSuccessors.set(prior.target.receipt.receiptId, {
            target: { ...prior.target, host: successorHost },
            stamp: stamps[i]!,
          });
        }
      });
      return boundSuccessors;
    },
    async registerFromExitedRegistrar(targetDir: string) {
      const exitedProofDir = path.join(root, `exited-proof-${randomUUID()}`);
      fs.mkdirSync(exitedProofDir, { recursive: true, mode: 0o700 });
      const loaderArgs: string[] = [];
      for (let i = 0; i < process.execArgv.length; i += 1) {
        const arg = process.execArgv[i]!;
        if (arg === '--import' || arg === '--loader' || arg === '--require' || arg === '-r') {
          if (process.execArgv[i + 1]) {
            loaderArgs.push(arg, process.execArgv[i + 1]!);
            i += 1;
          }
        } else if (arg.startsWith('--import=') || arg.startsWith('--loader=')) {
          loaderArgs.push(arg);
        }
      }
      const script = `
        import { randomUUID } from 'node:crypto';
        import { readDesktopProcessIdentity } from '../desktop/src/main/desktopProcessIdentity.js';
        import { requestWorkspaceMove } from '../desktop/src/main/workspace-migration/service.js';
        import { createMaintenanceEvidenceStore } from './src/maintenance-exit-proof.js';
        import { createObservedRegistration, prepareTreeObservation } from './src/maintenance-observer.js';
        const cfg = JSON.parse(process.env.CINDY_REGISTRAR_CFG);
        const proc = await readDesktopProcessIdentity(process.pid);
        const host = { instanceId: randomUUID(), pid: process.pid, startedAtMs: proc.startedAtMs, executablePath: proc.executablePath };
        const store = createMaintenanceEvidenceStore(cfg.proofDir, async () => {});
        const obs = prepareTreeObservation();
        obs.bindSuspended({ observerId: obs.observerId, rootMember: 0, host, resume() {}, abandonSuspended() {} });
        let saved;
        let retirement;
        const reg = createObservedRegistration({
          store, observation: obs, machine: cfg.machine,
          owner: { profileIdentity: cfg.profileIdentity, ownerId: cfg.ownerId },
          currentHost: () => ({ host, ownerGeneration: cfg.ownerGeneration }),
          assertCompatibleWriters() {},
          waitForEndpointRevocation: async () => true,
          trackRetirement(stamp, done) { saved = stamp; retirement = done; },
        });
        let receiptId = '';
        await requestWorkspaceMove(cfg.ownerRoot, cfg.botId, cfg.targetDir, () => {}, undefined, async (receipt) => {
          receiptId = receipt.id;
          await reg(receipt);
        });
        const target = {
          host, ownerGeneration: cfg.ownerGeneration,
          receipt: { profileIdentity: cfg.profileIdentity, ownerId: cfg.ownerId, botId: cfg.botId, receiptId, registrar: host },
        };
        obs.receive({ sequence: 1, type: 'exited', member: 0 });
        obs.receive({ sequence: 2, type: 'sealed' });
        const sealed = await retirement;
        if (!sealed) throw new Error('Failed to seal registrar exit');
        process.stdout.write(JSON.stringify({ target, stamp: saved }));
      `;
      const run = spawnSync(
        process.execPath,
        [...loaderArgs, '--input-type=module', '-e', script],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: {
            ...process.env,
            CINDY_REGISTRAR_CFG: JSON.stringify({
              proofDir: exitedProofDir,
              machine,
              profileIdentity,
              ownerId,
              ownerGeneration: owner.ownerGeneration,
              ownerRoot,
              botId,
              targetDir,
            }),
          },
        },
      );
      assert.equal(run.status, 0, `registrar child failed: ${run.stderr}`);
      const priorBound = JSON.parse(run.stdout) as BoundReceipt;
      const exitedStore = createMaintenanceEvidenceStore(exitedProofDir, async () => {});
      const successorHost: MaintenanceTarget['host'] = {
        instanceId: randomUUID(),
        pid: process.pid,
        startedAtMs: processIdentity.startedAtMs,
        executablePath: processIdentity.executablePath,
      };
      let successorBound: BoundReceipt | undefined;
      await exitedStore.launchSuccessors([priorBound], machine, async (bind) => {
        const stamps = await bind(successorHost, owner.ownerGeneration, randomUUID(), () => {});
        successorBound = {
          target: { ...priorBound.target, host: successorHost },
          stamp: stamps[0]!,
        };
      });
      assert.ok(successorBound);
      const bound = successorBound;
      return {
        receiptId: bound.target.receipt.receiptId,
        writerCheck: createWorkspaceMaintenanceHandoverBridge({
          store: exitedStore,
          observation,
          machine,
          owner: { profileIdentity, ownerId },
          currentHost: () => ({ host: hostIdentity, ownerGeneration: owner.ownerGeneration }),
          assertCompatibleWriters() {},
          waitForEndpointRevocation: async () => true,
          readControlCheck: () => ({ phase: 'pending', activity: 'drained', admissionClosed: true, writableControl: true }),
          isCurrentOwner: () => true,
          onStopThisInstance() {},
        }).createSuccessorWriterCheck((id) => (id === bound.target.receipt.receiptId ? bound : undefined)),
      };
    },
    hold() {
      state.held = true;
      state.holdGeneration += 1;
    },
  };
}

test('workspace migration schedule + controlled restart handover + cold-start openOwnerDatabase executes move and verifies proof', async (t) => {
  const f = await createWriteFixture(t);
  const winA = await f.openWindow();
  const winB = await f.openWindow();

  const chosen = await winA.call(TEST_PREPARE_WS_CHOOSE, [{ botId: f.botId }]);
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  const preview = (chosen.result as { selected: true; preview: { grantId: string; target: string } }).preview;
  assert.equal(path.dirname(preview.target), f.targetParent);

  const crossWindow = await winB.call(WS_SCHEDULE, [
    { botId: f.botId, grantId: preview.grantId, restartNow: false },
  ]);
  assert.equal(crossWindow.ok, false);
  assert.equal((await workspaceMoveStatus(f.ownerRoot, f.botId)).phase, 'none');

  const scheduled = await winA.call(WS_SCHEDULE, [
    { botId: f.botId, grantId: preview.grantId, restartNow: false },
  ]);
  assert.equal(scheduled.ok, true, JSON.stringify(scheduled));
  const schedPayload = scheduled.result as { status: { phase: string; target: string }; relaunching: boolean };
  assert.equal(schedPayload.status.phase, 'pending');
  assert.equal(schedPayload.relaunching, false);
  assert.equal(f.state.wsStops.length, 0);

  f.state.controlActivity = 'busy';
  const busyRestart = await winA.call(WS_RESTART, [f.botId]);
  assert.equal(busyRestart.ok, false);
  assert.equal(f.state.wsStops.length, 0);

  f.state.controlActivity = 'drained';
  const restarted = await winA.call(WS_RESTART, [f.botId]);
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  assert.deepEqual(restarted.result, { relaunching: true });
  assert.equal(f.state.wsStops.length, 1);

  const priorBounds = f.handover.getAllBound();
  await f.closeActiveDb();
  await f.sealObservedExit();
  const successors = await f.bindSyntheticSuccessor(priorBounds);

  const reopenedByRegistrar = await openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    admission: f.lease,
  });
  reopenedByRegistrar.db.close();
  assert.equal((await workspaceMoveStatus(f.ownerRoot, f.botId)).phase, 'pending');
  assert.equal(fs.lstatSync(f.sourceWorkspace).isSymbolicLink(), false);

  const sameProcessWriterCheck = f.handover.createSuccessorWriterCheck((id) => successors.get(id));
  const reopenedSamePid = await openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    admission: f.lease,
    checkMaintenance: sameProcessWriterCheck,
  });
  reopenedSamePid.db.close();
  assert.equal((await workspaceMoveStatus(f.ownerRoot, f.botId)).phase, 'pending');

  const journalDir = path.join(f.ownerRoot, 'workspace-migrations');
  for (const name of fs.readdirSync(journalDir)) {
    if (name.endsWith('.json')) fs.rmSync(path.join(journalDir, name), { force: true });
  }
  const exitedTarget = path.join(f.targetParent, 'exited-registrar-workspace');
  const exited = await f.registerFromExitedRegistrar(exitedTarget);
  const reopened = await openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    admission: f.lease,
    checkMaintenance: exited.writerCheck,
  });
  f.trackDb(reopened.db);

  const finalStatus = await workspaceMoveStatus(f.ownerRoot, f.botId);
  assert.equal(finalStatus.phase, 'completed');
  assert.equal(finalStatus.backupRemaining, false);
  assert.equal(fs.lstatSync(f.sourceWorkspace).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(f.sourceWorkspace, 'notes.txt'), 'utf8'), 'buddy-workspace-payload-v1');
  assert.equal(fs.readFileSync(path.join(exitedTarget, 'nested', 'data.json'), 'utf8'), '{"ok":true}');
});

test('workspace migration rolls back on interrupted switching phase and serializes concurrent schedule/cancel/restart', async (t) => {
  const f = await createWriteFixture(t, { ownerId: 'owner-ws-rollback' });
  const winA = await f.openWindow();

  const chosen = await winA.call(TEST_PREPARE_WS_CHOOSE, [{ botId: f.botId }]);
  assert.equal(chosen.ok, true);
  const preview = (chosen.result as { selected: true; preview: { grantId: string; target: string } }).preview;

  const bindEntered = Promise.withResolvers<void>();
  const releaseBind = Promise.withResolvers<void>();
  f.state.beforeWsBind = async () => {
    bindEntered.resolve();
    await releaseBind.promise;
  };

  const pendingSchedule = winA.call(WS_SCHEDULE, [
    { botId: f.botId, grantId: preview.grantId, restartNow: false },
  ]);
  await bindEntered.promise;
  const cancelEnqueued = Promise.withResolvers<void>();
  f.state.afterEnqueue = () => {
    f.state.afterEnqueue = undefined;
    cancelEnqueued.resolve();
  };
  let cancelSettled = false;
  const queuedCancel = winA.call(TEST_PREPARE_WS_CANCEL, [f.botId]);
  const settle = () => { cancelSettled = true; };
  queuedCancel.then(settle, settle);
  await cancelEnqueued.promise;
  const queuedRestart = winA.call(WS_RESTART, [f.botId]);
  assert.equal(cancelSettled, false);
  releaseBind.resolve();

  const [schedRes, cancelRes, restartRes] = await Promise.all([
    pendingSchedule,
    queuedCancel,
    queuedRestart,
  ]);
  assert.equal(schedRes.ok, true, JSON.stringify(schedRes));
  assert.equal(cancelRes.ok, true, JSON.stringify(cancelRes));
  assert.equal((cancelRes.result as { phase: string }).phase, 'cancelled');
  assert.equal(restartRes.ok, true, JSON.stringify(restartRes));
  assert.deepEqual(restartRes.result, { relaunching: false });
  assert.equal(f.state.wsStops.length, 0);

  f.state.beforeWsBind = undefined;
  const chosen2 = await winA.call(TEST_PREPARE_WS_CHOOSE, [{ botId: f.botId }]);
  assert.equal(chosen2.ok, true);
  const preview2 = (chosen2.result as { selected: true; preview: { grantId: string; target: string } }).preview;
  const scheduled2 = await winA.call(WS_SCHEDULE, [
    { botId: f.botId, grantId: preview2.grantId, restartNow: true },
  ]);
  assert.equal(scheduled2.ok, true, JSON.stringify(scheduled2));
  assert.equal((scheduled2.result as { relaunching: boolean }).relaunching, true);
  assert.equal(f.state.wsStops.length, 1);

  const priorBounds = f.handover.getAllBound();
  await f.closeActiveDb();
  await f.sealObservedExit();
  await f.bindSyntheticSuccessor(priorBounds);

  const journalDir = path.join(f.ownerRoot, 'workspace-migrations');
  for (const name of fs.readdirSync(journalDir)) {
    if (name.endsWith('.json')) fs.rmSync(path.join(journalDir, name), { force: true });
  }
  const exitedTarget = path.join(f.targetParent, 'rollback-workspace-target');
  const exited = await f.registerFromExitedRegistrar(exitedTarget);
  const journalName = fs.readdirSync(journalDir).find((name) => name.endsWith('.json'));
  assert.ok(journalName);
  const journalPath = path.join(journalDir, journalName);
  const receipt = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
    id: string;
    phase: string;
    target: string;
    targetIdentity?: string;
  };
  const backupPath = path.join(path.dirname(f.sourceWorkspace), `.workspace-before-move-${receipt.id}`);
  fs.renameSync(f.sourceWorkspace, backupPath);
  receipt.phase = 'switching';
  receipt.targetIdentity = '0:0:0';
  fs.writeFileSync(journalPath, JSON.stringify(receipt));

  const reopened = await openOwnerDatabase({
    userDataDir: f.profile,
    ownerId: f.ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
    admission: f.lease,
    checkMaintenance: exited.writerCheck,
  });
  f.trackDb(reopened.db);

  const recoveredStatus = await workspaceMoveStatus(f.ownerRoot, f.botId);
  assert.equal(recoveredStatus.phase, 'failed');
  assert.equal(recoveredStatus.error, 'CUTOVER_INTERRUPTED_OR_TARGET_UNAVAILABLE');
  assert.equal(fs.lstatSync(f.sourceWorkspace).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(f.sourceWorkspace, 'notes.txt'), 'utf8'), 'buddy-workspace-payload-v1');
  assert.equal(fs.existsSync(backupPath), false);
});

test('workspace migration refuses shadowed buddy, deleting buddy, retired document, and hold with zero side effects', async (t) => {
  const f = await createWriteFixture(t, { ownerId: 'owner-ws-guards' });
  const winA = await f.openWindow();

  const deletingChoice = await winA.call(TEST_PREPARE_WS_CHOOSE, [{ botId: 'deleting-buddy' }]);
  assert.equal(deletingChoice.ok, false);

  const chosen = await winA.call(TEST_PREPARE_WS_CHOOSE, [{ botId: f.botId }]);
  assert.equal(chosen.ok, true);
  const grantId = (chosen.result as { selected: true; preview: { grantId: string } }).preview.grantId;

  f.homes.update({
    enabled: true,
    selfDeviceId: 'dev-a',
    humanActorId: null,
    actors: [
      { id: 'actor-1', externalId: f.botId, name: 'Local Buddy', avatar: null, homeDeviceId: 'dev-b' },
    ],
    demotedBotIds: [],
  });
  const remoteHome = await winA.call(WS_SCHEDULE, [{ botId: f.botId, grantId, restartNow: false }]);
  assert.equal(remoteHome.ok, false);
  assert.equal((await workspaceMoveStatus(f.ownerRoot, f.botId)).phase, 'none');

  f.homes.update({
    enabled: true,
    selfDeviceId: 'dev-a',
    humanActorId: null,
    actors: [
      { id: 'actor-1', externalId: f.botId, name: 'Local Buddy', avatar: null, homeDeviceId: 'dev-a' },
    ],
    demotedBotIds: [],
  });
  const chosen2 = await winA.call(TEST_PREPARE_WS_CHOOSE, [{ botId: f.botId }]);
  assert.equal(chosen2.ok, true);
  const grantId2 = (chosen2.result as { selected: true; preview: { grantId: string } }).preview.grantId;

  await winA.retire();
  const retired = await winA.call(WS_SCHEDULE, [{ botId: f.botId, grantId: grantId2, restartNow: false }]);
  assert.equal(retired.ok, false);
  assert.equal((await workspaceMoveStatus(f.ownerRoot, f.botId)).phase, 'none');

  const winC = await f.openWindow();
  const chosen3 = await winC.call(TEST_PREPARE_WS_CHOOSE, [{ botId: f.botId }]);
  assert.equal(chosen3.ok, true);
  const grantId3 = (chosen3.result as { selected: true; preview: { grantId: string } }).preview.grantId;
  f.hold();
  const held = await winC.call(WS_SCHEDULE, [{ botId: f.botId, grantId: grantId3, restartNow: false }]);
  assert.equal(held.ok, false);
  assert.equal((await workspaceMoveStatus(f.ownerRoot, f.botId)).phase, 'none');
});

for (const mode of ['normal', 'turnover'] as const) {
  test(`queued workspace write rejects hold turnover captured before enqueue (${mode})`, async (t) => {
    const f = await createWriteFixture(t, { ownerId: `owner-queued-workspace-${mode}` });
    const w = await f.openWindow(() => true);
    const answer = await w.call(TEST_PREPARE_WS_CHOOSE, [{ botId: f.botId }]);
    assert.equal(answer.ok, true);
    const grantId = (answer.result as { preview: { grantId: string } }).preview.grantId;
    f.state.afterEnqueue = () => {
      if (mode === 'turnover') {
        f.hold();
        f.state.held = false;
      }
    };
    const result = await w.call(WS_SCHEDULE, [{ botId: f.botId, grantId, restartNow: false }]);
    const phase = (await workspaceMoveStatus(f.ownerRoot, f.botId)).phase;
    assert.equal(result.ok, mode === 'normal');
    assert.equal(phase, mode === 'normal' ? 'pending' : 'none');
    assert.equal(f.state.holdGeneration, mode === 'normal' ? 0 : 1);
  });
}

test('queued workspace restart and workspace cancel reject hold turnover before dequeue', async (t) => {
  const f = await createWriteFixture(t, { ownerId: 'owner-queued-siblings' });
  const w = await f.openWindow(() => true);

  const chosen = await w.call(TEST_PREPARE_WS_CHOOSE, [{ botId: f.botId }]);
  assert.equal(chosen.ok, true);
  const grantId = (chosen.result as { preview: { grantId: string } }).preview.grantId;
  const scheduled = await w.call(WS_SCHEDULE, [{ botId: f.botId, grantId, restartNow: false }]);
  assert.equal(scheduled.ok, true);
  assert.equal((await workspaceMoveStatus(f.ownerRoot, f.botId)).phase, 'pending');

  f.state.afterEnqueue = () => {
    f.hold();
    f.state.held = false;
  };
  const turnedRestart = await w.call(WS_RESTART, [f.botId]);
  assert.equal(turnedRestart.ok, false);
  assert.equal(f.state.wsStops.length, 0);

  const turnedCancel = await w.call(TEST_PREPARE_WS_CANCEL, [f.botId]);
  assert.equal(turnedCancel.ok, false);
  assert.equal((await workspaceMoveStatus(f.ownerRoot, f.botId)).phase, 'pending');
});

test('pure post-commit hold still delivers committed workspace schedule results without rollback', async (context) => {
  await context.test('workspace schedule post-commit hold', async (t) => {
    const fWs = await createWriteFixture(t, { ownerId: 'owner-post-commit-ws' });
    const winWs = await fWs.openWindow(() => true);
    const chosen = await winWs.call(TEST_PREPARE_WS_CHOOSE, [{ botId: fWs.botId }]);
    assert.equal(chosen.ok, true);
    const grantId = (chosen.result as { preview: { grantId: string } }).preview.grantId;
    fWs.state.afterWsRestart = () => {
      fWs.hold();
    };
    const wsRes = await winWs.call(WS_SCHEDULE, [{ botId: fWs.botId, grantId, restartNow: true }]);
    assert.equal(wsRes.ok, true, JSON.stringify(wsRes));
    assert.equal((wsRes.result as { status: { phase: string }; relaunching: boolean }).status.phase, 'pending');
    assert.equal((wsRes.result as { relaunching: boolean }).relaunching, true);
    assert.equal(fWs.state.held, true);
    assert.equal(fWs.state.wsStops.length, 1);
  });
  await context.test('workspace schedule post-commit hold before restart delivers pending without relaunch', async (t) => {
    const fWs = await createWriteFixture(t, { ownerId: 'owner-post-commit-ws-pre-restart' });
    const winWs = await fWs.openWindow(() => true);
    const chosen = await winWs.call(TEST_PREPARE_WS_CHOOSE, [{ botId: fWs.botId }]);
    assert.equal(chosen.ok, true);
    const grantId = (chosen.result as { preview: { grantId: string } }).preview.grantId;
    const journalDir = path.join(fWs.ownerRoot, 'workspace-migrations');
    fWs.state.onCanScheduleWs = () => {
      if (
        !fWs.state.held &&
        fs.existsSync(journalDir) &&
        fs.readdirSync(journalDir).some((name) => name.endsWith('.json'))
      ) {
        fWs.hold();
      }
    };
    const wsRes = await winWs.call(WS_SCHEDULE, [{ botId: fWs.botId, grantId, restartNow: true }]);
    assert.equal(wsRes.ok, true, JSON.stringify(wsRes));
    assert.equal((wsRes.result as { status: { phase: string }; relaunching: boolean }).status.phase, 'pending');
    assert.equal((wsRes.result as { relaunching: boolean }).relaunching, false);
    assert.equal(fWs.state.held, true);
    assert.equal(fWs.state.wsStops.length, 0);
  });
});

test('fixture teardown closes streams, server, coordinators, DB handles, and occupancy before deleting root even on cleanup failure', async (context) => {
  const teardownLog: string[] = [];
  await context.test('inner fixture teardown order', async (inner) => {
    const f = await createWriteFixture(inner, { ownerId: 'owner-teardown-order', teardownLog });
    const win = await f.openWindow(() => true);
    const chosen = await win.call(TEST_PREPARE_WS_CHOOSE, [{ botId: f.botId }]);
    assert.equal(chosen.ok, true, JSON.stringify(chosen));
  });
  const streamIdx = teardownLog.indexOf('stream-stop');
  const serverIdx = teardownLog.indexOf('server-close');
  const wsDrainIdx = teardownLog.indexOf('ws-drain');
  const confirmIdx = teardownLog.indexOf('confirmations-close');
  const dbCloseIdx = teardownLog.indexOf('db-close');
  const occIdx = teardownLog.indexOf('occupancy-release');
  const rmIdx = teardownLog.indexOf('rm-root');
  assert.ok(streamIdx >= 0 && streamIdx < serverIdx);
  assert.ok(serverIdx < wsDrainIdx && wsDrainIdx < confirmIdx);
  assert.ok(confirmIdx < dbCloseIdx);
  assert.ok(dbCloseIdx < occIdx && occIdx < rmIdx);

  const faultLog: string[] = [];
  let faultRoot = '';
  const faultHooks: Array<() => unknown> = [];
  const fakeContext = {
    after(step: () => unknown) {
      faultHooks.push(step);
    },
  } as unknown as TestContext;
  const fFault = await createWriteFixture(fakeContext, {
    ownerId: 'owner-teardown-fault',
    teardownLog: faultLog,
  });
  faultRoot = fFault.root;
  await fFault.openWindow(() => true);
  fFault.trackCleanup(() => {
    faultLog.push('injected-fault');
    throw new Error('simulated teardown fault');
  });
  let teardownError: unknown;
  for (const hook of faultHooks) {
    try {
      await hook();
    } catch (error) {
      teardownError = error;
    }
  }
  assert.match(String(teardownError), /simulated teardown fault/);
  assert.equal(faultLog[0], 'injected-fault');
  assert.equal(faultLog.at(-1), 'rm-root');
  assert.equal(faultLog.indexOf('db-close') < faultLog.indexOf('occupancy-release'), true);
  assert.equal(faultLog.indexOf('occupancy-release') < faultLog.indexOf('rm-root'), true);
  assert.equal(fs.existsSync(faultRoot), false);
});
