import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createHostAssemblyContext } from '../assembly/context.js';
import { pluginAuthorFamily, type HostPluginAuthorAssemblyPorts } from '../assembly/plugin-author.js';
import { batchOneSources, batchThreeSources } from '../assembly/wiring/services.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';

export const CONTRIBUTION_STATUS_CHANNEL = 'plugin-contributions:status';

export interface ContributionFixtureState {
  held: boolean;
  generation: number;
  current: boolean;
  drained: boolean;
  afterFetch: (pathname: string) => Promise<void>;
  beforeReply: () => Promise<void>;
}

export interface ContributionBootOptions {
  root: string;
  profile: string;
  importSource: string;
  tempDir: string;
  backendOrigin: string;
  ownerId: string;
  instancePrefix: string;
  execChannel: string;
  withExecution?: boolean;
  wrapDeviceContext?: boolean;
  customFetch?: typeof globalThis.fetch;
  onManager?: (manager: ReturnType<typeof createHostGhostManager>) => Promise<void>;
  registerCleanup: (fn: () => Promise<unknown> | unknown) => void;
  state: ContributionFixtureState;
}

interface PeerPayload {
  mode: 'contend-busy' | 'reconcile-succeed' | 'reconcile-reject';
  root: string;
  profile: string;
  importSource: string;
  tempDir: string;
  backendOrigin: string;
  ownerId: string;
  instanceId: string;
}

export function makeContributionToken(issuer: string, sub: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ iss: issuer, sub, ctx: 'personal' })}.sig`;
}

export function makeContributionUser(id: string): User {
  return {
    id, name: id, avatar: null, email: null, defaultModel: 'fixture', defaultEffort: 'medium',
    membershipKind: 'personal', membershipRole: 'member',
    orgId: null, orgName: null, orgSlug: null, orgLogoUrl: null, passportId: 'passport',
  };
}

function buildEntries(execChannel: string): HostIpcEntry[] {
  return [
    { ...findHostIpcEntry(CONTRIBUTION_STATUS_CHANNEL)!, documentScope: 'connection' },
    {
      channel: execChannel, audience: ['local'], nativeOnly: true, documentScope: 'connection',
      access: 'write', contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
    },
  ];
}

export async function admitContributionProfile(
  profile: string,
  drizzleDir: string,
  importSource: string,
  state: Pick<ContributionFixtureState, 'current' | 'held'>,
) {
  return admitHostProfile(profile, drizzleDir, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.current),
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
}

export async function bootContributionHostFixture(opts: ContributionBootOptions) {
  const { root, profile, importSource, tempDir, backendOrigin, ownerId, execChannel, registerCleanup, state } = opts;
  const entries = buildEntries(execChannel);
  const layout = hostRuntimeLayout();
  const occupancy = await admitContributionProfile(profile, layout.drizzleDir, importSource, state);
  assert.ok(occupancy.admission, 'Expected profile admission lease');
  const lease = occupancy.admission;
  let leaseReleased = false;
  const releaseLease = async () => {
    if (leaseReleased) return;
    leaseReleased = true;
    await occupancy.release();
  };
  registerCleanup(releaseLease);

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
    admission: lease,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, ownerId);
  let dbClosed = false;
  const closeDb = () => {
    if (dbClosed) return;
    dbClosed = true;
    clearCurrentDbClient(client);
    db.db.close();
  };
  registerCleanup(closeDb);

  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const original = createHostConfirmations({ current: () => state.current });
  registerCleanup(original.close);
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: lease.assertCurrent,
    profileHoldGeneration: () => state.generation,
  };
  const hostInstanceId = opts.instancePrefix + randomUUID();
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: hostInstanceId,
    admission: () => lease, heldReason: () => (state.held ? 'held' : null),
    maker: () => null, orca: () => null,
    captureDocument: (req, check) => confirmations.captureDocument(req, readOwner, check),
  });
  const confirmations = owners.bindConfirmations(original);
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId, trustedSeedRoots: [] });
  registerCleanup(() => manager.disposeNotificationIndex());
  if (opts.onManager) await opts.onManager(manager);

  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)),
  });
  const pluginRuntime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager, credentials,
    isProfileHeld: () => state.held, assertWritable: authority.assertWritable,
    getLoginEmail: () => null, getSession: () => undefined,
    requestFileConfirmation: async () => assert.fail(),
    invalidateFileConfirmations() {}, publish() {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
  });
  registerCleanup(() => pluginRuntime.close());

  const services = {
    plugins: pluginRuntime, profileDir: profile, captureWave4: owners.capture,
    admission: lease, taskWriteAdmission: authority,
    generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} },
    inputQueue: { profileHoldGeneration: authority.profileHoldGeneration },
    runtime: { owner: owner.dataOwnerId }, layout,
    account: { realm: 'global', authenticated: true },
    currentSessionToken: makeContributionToken(backendOrigin, ownerId),
    accountUser: makeContributionUser(ownerId),
    eventHub: createEventHub(),
    hostWriteRefusal: () => (state.held ? 'held' : null),
    profileHolds: {}, hostLog: { debug() {}, info() {}, warn() {}, error() {} },
    ownerBoundary: {}, interactionBroker: {},
  };
  const pluginAuthor: Partial<HostPluginAuthorAssemblyPorts> = {};
  const transferEvents: Array<boolean> = [];
  const source = { plugins: () => services.plugins, current: () => state.current };
  const start = await owners.beginStartup();
  const third = batchThreeSources(services as never, { ...source, layout, idleMaintenance: () => null } as never);
  start({
    ...source,
    rotate: async () => assert.fail(),
    im: { official: () => null },
    batch: batchOneSources(services as never, source as never),
    third: {
      ...third,
      plugin: life => ({
        ...third.plugin(life),
        ...(opts.customFetch ? { fetch: opts.customFetch } : {}),
        tempDir: () => tempDir,
        pluginEndpoint: () => backendOrigin,
        authEndpoint: () => backendOrigin,
      }),
      ...(opts.withExecution === false ? {} : {
        contributionExecution: {
          assertDesktopDrained() { assert.ok(state.drained, 'Desktop not drained'); },
          onTransfers(transfers) {
            pluginAuthor.transfers = transfers ?? undefined;
            transferEvents.push(Boolean(transfers));
          },
        },
      }),
    },
  });
  registerCleanup(() => owners.retire());

  const authorBindings = pluginAuthorFamily.bind(createHostAssemblyContext({
    pluginAuthor: pluginAuthor as HostPluginAuthorAssemblyPorts,
    ownerIngress: {
      ...authority,
      isOwnerCurrent: (stamped: typeof owner) => stamped.dataOwnerId === readOwner().dataOwnerId
        && stamped.ownerGeneration === readOwner().ownerGeneration,
    },
    assertWritable: authority.assertWritable,
    profileHoldGeneration: authority.profileHoldGeneration,
  } as never));

  const bindings: Record<string, HostIpcBinding> = {
    [CONTRIBUTION_STATUS_CHANNEL]: async (args, ctx) => {
      const result = await authorBindings[CONTRIBUTION_STATUS_CHANNEL](args, ctx);
      await state.beforeReply();
      return result;
    },
    [execChannel]: async ([raw], ctx) => {
      const { channel, arg, asDevice } = raw as { channel: string; arg: unknown; asDevice?: boolean };
      const execute = async () => {
        const op = owners.capture(ctx)?.operation('plugins', channel);
        assert.ok(op, `Missing operation ${channel}`);
        const res = await op(arg);
        await state.beforeReply();
        return res;
      };
      if (opts.wrapDeviceContext && asDevice) {
        return runDeviceLinkInvokeContext({ controllerDeviceId: 'remote-peer', channel }, execute);
      }
      return execute();
    },
  };

  const serverToken = randomUUID();
  const route = createHostIpcRoute({
    instanceId: hostInstanceId, entries, readOwnerStamp: readOwner, assertWritable: authority.assertWritable, bindings,
  });
  const server = createHostServer({
    token: serverToken, instanceId: hostInstanceId, ipcRoute: route, events: createEventHub(),
    isOwnerReady: () => true, readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(stop, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  registerCleanup(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  async function openWindow() {
    const doc = randomUUID(), stream = randomUUID();
    const headers = {
      authorization: 'Bearer ' + serverToken,
      'x-cindy-host-instance': hostInstanceId,
      'x-cindy-model-connection': stream,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const events = startHostEventStream({
      confirmations: true,
      open: (q, signal) => fetch(url + '/events' + q, { headers, signal }),
      onState(s) { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent() {},
    });
    registerCleanup(events.stop);
    await ready.promise;
    const post = async (channel: string, body: object) => {
      const res = await fetch(url + hostIpcPath(channel), {
        method: 'POST',
        headers: {
          ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': doc,
          'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]),
        },
        body: JSON.stringify({ owner, ...body }),
      });
      return { status: res.status, body: await res.json() };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = opened.body.result as string;
    return {
      doc, ticket, stop: events.stop,
      exec: (channel: string, arg: unknown, extra: { documentTicket?: string; asDevice?: boolean } = {}) =>
        post(execChannel, { args: [{ channel, arg, asDevice: extra.asDevice }], documentTicket: extra.documentTicket ?? ticket }),
      status: (id: string, documentTicket = ticket) => post(CONTRIBUTION_STATUS_CHANNEL, { args: [id], documentTicket }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
    };
  }

  async function waitComplete(win: Awaited<ReturnType<typeof openWindow>>, id: string) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const res = await win.status(id);
      if (res.status === 200 && res.body.result?.stage === 'complete') return res.body.result;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.fail(`Submission ${id} did not complete in time`);
  }

  const auth = {
    refreshSameAccount() {
      services.eventHub.publish({ type: 'auth_changed' });
    },
    switchAccount(nextOwnerId: string) {
      services.account.authenticated = true;
      services.accountUser = makeContributionUser(nextOwnerId);
      services.currentSessionToken = makeContributionToken(backendOrigin, nextOwnerId);
      services.eventHub.publish({ type: 'auth_changed' });
    },
    signOut() {
      services.account.authenticated = false;
      services.accountUser = null as never;
      services.currentSessionToken = '';
      services.eventHub.publish({ type: 'auth_changed' });
    },
  };

  return { ownerRoot, owners, lease, releaseLease, closeDb, pluginAuthor, transferEvents, openWindow, waitComplete, auth };
}

function slowFsInfo() {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return null;
  const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  assert.ok(sample, 'Missing slow-fs sample in child process');
  const positiveCount = sample.first.filter(ms => ms > 0).length;
  return { seed: sample.seed, positiveCount, maxMs: Math.max(0, ...sample.first) };
}

async function runPeerCli(): Promise<Record<string, unknown>> {
  const gitEnv = Object.keys(process.env).filter(name => name.startsWith('GIT_'));
  assert.deepEqual(gitEnv, [], 'Child process inherited GIT_* environment variables');
  const rawPayload = process.argv[2];
  assert.ok(rawPayload, 'Missing peer payload');
  const payload = JSON.parse(rawPayload) as PeerPayload;
  process.env.CINDY_HOST_APP_DATA_DIR = payload.root;
  configureAppDataDir(payload.root);
  const state: ContributionFixtureState = {
    held: false, generation: 0, current: true, drained: true,
    afterFetch: async () => {}, beforeReply: async () => {},
  };
  const layout = hostRuntimeLayout();
  if (payload.mode === 'contend-busy') {
    let refusalCode: string | null = null;
    try {
      const occupancy = await admitContributionProfile(payload.profile, layout.drizzleDir, payload.importSource, state);
      if (occupancy.admission) {
        await occupancy.release();
        assert.fail('Expected Process B admission refused while Process A holds profile');
      }
    } catch (error) {
      refusalCode = (error as { code?: string }).code ?? 'REJECTED';
    }
    assert.equal(refusalCode, 'WRITER_STILL_RUNNING', `Unexpected refusal code: ${refusalCode}`);
    fs.writeFileSync(path.join(payload.tempDir, '.probe-check'), 'ok');
    fs.rmSync(path.join(payload.tempDir, '.probe-check'));
    return {
      mode: payload.mode, pid: process.pid, admitted: false, refusalCode,
      tempCount: fs.readdirSync(payload.tempDir).length, slowFs: slowFsInfo(),
    };
  }

  const cleanup: Array<() => Promise<unknown> | unknown> = [];
  try {
    const boot = await bootContributionHostFixture({
      root: payload.root, profile: payload.profile, importSource: payload.importSource,
      tempDir: payload.tempDir, backendOrigin: payload.backendOrigin, ownerId: payload.ownerId,
      instancePrefix: 'peer-host-', execChannel: 'peer:contribution-exec',
      registerCleanup: fn => cleanup.push(fn), state,
    });
    const win = await boot.openWindow();
    const prep = await win.exec('plugin-contributions:prepare', { instanceId: payload.instanceId });
    assert.equal(prep.status, 200, JSON.stringify(prep.body));
    const preparedId = prep.body.result.preparedId as string;
    const submitted = await win.exec('plugin-contributions:submit', preparedId);
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const view = await boot.waitComplete(win, preparedId);
    await boot.owners.retire();
    assert.equal(boot.pluginAuthor.transfers, undefined, 'Expected transfers cleared on retire');
    const tempCountAfterRetire = fs.readdirSync(payload.tempDir).length;
    assert.equal(tempCountAfterRetire, 0, 'Expected zero temp dirs remaining after Process B retire');
    return {
      mode: payload.mode, pid: process.pid, admitted: true, preparedId,
      stage: view.stage, errorCode: view.errorCode,
      operationStatus: view.operation?.status ?? null,
      submissionId: view.operation?.receipt?.submissionId ?? null,
      tempCountAfterRetire, slowFs: slowFsInfo(),
    };
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}

const invokedPath = process.argv[1];
const isDirectPeerRun = invokedPath !== undefined
  && fs.existsSync(invokedPath)
  && fs.realpathSync.native(path.resolve(invokedPath)) === fs.realpathSync.native(fileURLToPath(import.meta.url));
if (isDirectPeerRun) {
  runPeerCli().then(
    result => { process.stdout.write(JSON.stringify(result) + '\n'); },
    error => {
      process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + '\n');
      process.exitCode = 1;
    },
  );
}
