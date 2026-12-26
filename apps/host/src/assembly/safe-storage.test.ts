import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
  onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { createSessionControlAdmission } from './wiring/services.js';
import { hostAssemblySources } from './wiring/index.js';
import { fork } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { once } from 'node:events';
const secret = 'synthetic-only-example';
const entries = HOST_IPC_FAMILIES['safe-storage'];

async function host(t: TestContext) {
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'vault-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await fs.mkdir(profile, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { held: false, generation: 0 };
  const lifetime = new AbortController();
  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile, importSource: source, assertCurrent: () => lifetime.signal.throwIfAborted(),
    verifyRetirement: async profilePath => ({
      profile: profilePath, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'owner', true);
  await fs.mkdir(ownerScopedUserDataPath(), { recursive: true });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner');
  const events = createEventHub();
  const holdGeneration = () => state.generation;
  const sessionControlAdmission = createSessionControlAdmission(
    lease, () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated,
  );
  assert.ok(sessionControlAdmission);
  const current = () => getCurrentDbClientSnapshot()?.client === client;
  const taskWriteAdmission = {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: holdGeneration, assertWritable: lease.assertCurrent,
  };
  const heldReason = () => state.held ? 'held' : null;
  const deny = (): never => assert.fail('Unexpected unrelated service');
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission, instanceId: 'host', profileDir: profile, admission: () => lease,
    heldReason, maker: () => null, orca: deny,
    captureDocument: (req, check) => controllers.captureDocument(req, getActiveDataOwnerPushStamp, check),
  });

  const controllers = owners.bindConfirmations(createHostConfirmations({
    current,
    onRegistered(reg, proof) {
      owners.registerSessionWindow(reg, { role: proof.windowRole });
    },
  }));

  (await owners.beginStartup())({ current, rotate: deny, im: { official: deny } });
  const services = {
    profileDir: profile, admission: lease, taskWriteAdmission, account: { realm: 'global', authenticated: true },
    hostLog: { warn() {} }, hostSessionStop: { ipc: {} }, generatedImages: {}, interactionBroker: {}, ownerBoundary: {},
    profileHolds: {}, hostAuxiliaryModels: { ipc: {} }, inputQueue: { profileHoldGeneration: holdGeneration },
    runtime: { owner: 'owner', state: 'ready' }, eventHub: events, sessionControlAdmission,
    assertHostIpcWritable: lease.assertCurrent, captureWave4: owners.capture,
  };
  const families = HOST_FAMILY_ASSEMBLY.filter(f => f.family === 'safe-storage');
  const ctx = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]), families);
  const bound = assembleHostFamilies(families, ctx);
  const bindings = bound['safe-storage'];
  const reports: Array<{ outcome?: string }> = [];
  const route = createHostIpcRoute({
    captureReplyScope: createHostReplyScopes(ctx, families, []),
    instanceId: 'host', entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: ctx.assertWritable,
    log: (report: { outcome?: string }) => reports.push(report),
  });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(new URL('./fixtures/vaultDesktop.ts', import.meta.url), [], { env });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    controllers.close();
    state.held = false;
    await owners.retire();
    sessionControlAdmission.dispose();
    clearCurrentDbClient(client);
    opened.db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
    assert.deepEqual(reports.filter(r => r.outcome === 'result_mismatch'), []);
  });
  const [publicKey] = await Promise.race([once(child, 'message'), exit.then(() => assert.fail('Desktop exited before signing'))]);
  const token = randomUUID();
  const server = createHostServer({
    instanceId: 'host', token, nativeWindowPublicKey: createPublicKey(publicKey), events, requiresNativeOwnerEvent,
    ipcRoute: {
      ...route,
      async handle(request: Parameters<typeof route.handle>[0]) {
        assert.equal(JSON.stringify(request.body).includes(secret), false);
        const requestIntent = request.body.args?.[0];
        if (requestIntent?.ticket && requestIntent.key === 'mcp_token_hold') {
          state.generation++;
          state.held = true;
          try { return await route.handle(request); }
          finally { state.held = false; state.generation++; }
        }
        return route.handle(request);
      },
    },
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: current,
    connectController(caller: string, send: () => boolean) {
      const off = controllers.connect(caller, send), attach = off.registerDocument;
      return Object.assign(off, { registerDocument: (id: string, publish: () => boolean) => attach(id, getActiveDataOwnerPushStamp(), publish) });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    child.send({ profile, root, token, url });
    assert.deepEqual(await exit, [0, null]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test('signed vault intents cross processes and consume once at the native writer', host);
