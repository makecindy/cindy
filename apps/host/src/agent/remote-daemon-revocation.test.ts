import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import ts from 'typescript';
import { WebSocketServer } from 'ws';
import { accountVaultKey, type AuthRegion, type AuthTokenPair } from '@cindy/auth-client';
import { PROTOCOL_VERSION } from '@cindy/device-link';
import { beginAppSessionBoundary, commitVolatileAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore } from '../../../desktop/src/main/authAccountVaultCore.js';
import { readGhostSkillProjectionBoundaryState } from '../../../desktop/src/main/authBoundaryQuarantine.js';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { DaemonApiChannel } from '../../../remote-daemon/src/bridgeAuth.js';
import { RemoteDaemonServer } from '../../../remote-daemon/src/edge/daemonServer.js';
import { RemoteDaemonEdgeManager, type RevocableEdgeCredentialStore } from '../../../remote-daemon/src/edge/edgeManager.js';
import { createHostAccountSwitcher } from '../auth/account-switch.js';
import { serializeHostSession } from '../auth/device-identity.mjs';
import { attachHostToRemoteDaemon, type AttachedHostRemoteDaemonBridge } from '../remote-daemon-bridge.js';
import { createHostDeviceLink } from '../device-link.js';
import { finishHostStop } from '../assembly/host-stop.js';
import { finishHostShutdown } from '../finish-host-shutdown.js';
import { configureHostOwner } from './claude-auth.mjs';
import {
  remoteEdgeHandoffAllowed,
  settleHostRemoteDaemonStop,
  type HostStopHandoffGates,
  type HostStopOwner,
} from './hostStopCore.js';
import { createOwnerBoundaryStop, runOwnerBoundary } from './owner-boundary.js';
import { createHostEdgeRetirement } from './remote-daemon-revocation.js';
import { allowSkillProjectionOwnerCommit, reconcileHostSkillProjectionOwner, refuseSkillProjectionOwnerCommit } from './skill-projection-owner.js';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.js';

async function fixture(t: TestContext, environment = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-edge-'));
  const rootDir = path.join(dir, 'daemon');
  const intent = path.join(dir, 'host-edge-revocation.pending');
  const journal = path.join(rootDir, 'state', 'edge-revocation.json');
  const proof = path.join(rootDir, 'state', 'edge-revocation-proof.json');
  const disk = path.join(dir, 'fixture.json');
  const env = Object.entries(process.env).filter(([key]) => key.startsWith('CINDY_REMOTE_DAEMON_'));
  for (const [key] of env) delete process.env[key];
  const warnings: string[] = [];
  const host = () => createHostEdgeRetirement(dir, message => warnings.push(message));
  let clears = 0;
  let failClear = false;
  let failClearOnce = false;
  const save = (data: unknown) => fs.writeFileSync(disk, JSON.stringify(data), { mode: 0o600 });
  const store: RevocableEdgeCredentialStore = {
    async read() { return JSON.parse(fs.readFileSync(disk, 'utf8')); },
    async write(value) { save(value); },
    async clear() {
      if (failClear) {
        if (failClearOnce) {
          failClear = false;
          failClearOnce = false;
        }
        throw new Error('disk unavailable');
      }
      clears++;
      save(null);
    },
  };
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let daemon: RemoteDaemonServer;
  let edge: RemoteDaemonEdgeManager;
  let bridge: AttachedHostRemoteDaemonBridge;
  async function stop() {
    bridge?.dispose();
    edge?.dispose();
    await daemon?.close();
  }
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (key.startsWith('CINDY_REMOTE_DAEMON_')) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(env));
    await stop();
    for (const socket of relay.clients) socket.terminate();
    relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(relay, 'listening');
  const address = relay.address();
  assert(address && typeof address !== 'string');
  const deviceId = 'same-device';
  const original = {
    mode: 'self-hosted-relay' as const, deviceName: 'fixture', relayId: 'local', deviceId, ownerPublicKey: '',
    baseUrl: 'http://127.0.0.1:' + address.port, wsUrl: 'ws://127.0.0.1:' + address.port, credential: randomUUID(),
  };
  let userId = 'original';
  const events = new EventEmitter();
  let hellos = 0;
  const nextHello = () => once(events, 'hello', { signal: AbortSignal.timeout(8000) });
  relay.on('connection', socket => socket.on('message', raw => {
    if (JSON.parse(raw.toString()).kind !== 'hello') return;
    hellos++;
    events.emit('hello');
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
      payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId, userId, serverTime: Date.now() } }));
  }));
  let daemonDisconnected = Promise.withResolvers<void>();
  let edgeDisconnected = Promise.withResolvers<void>();
  let settingsChanged = new EventEmitter();
  async function start() {
    daemon = new RemoteDaemonServer({
      rootDir, version: '1.0.0',
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => false },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [] },
      onSettingsChanged: (next) => { settingsChanged.emit('settings', next); },
    });
    edge = new RemoteDaemonEdgeManager({ daemon, credentialStore: environment ? undefined : store });
    daemon.attachEdgeManager(edge);
    await daemon.start();
    const resumed = await edge.startFromEnvOrStore();
    await attach();
    return resumed;
  }
  async function attach() {
    daemonDisconnected = Promise.withResolvers<void>();
    edgeDisconnected = Promise.withResolvers<void>();
    const connection = await attachHostToRemoteDaemon({
      rootDir,
      hostVersion: '1.0.0',
      onInvoke: async () => assert.fail(),
      onDisconnected: () => { daemonDisconnected.resolve(); },
      onEdgeStateChanged: (state) => { if (!state.connected) edgeDisconnected.resolve(); },
    });
    assert(connection);
    bridge = connection;
  }
  if (environment) Object.assign(process.env, {
    CINDY_REMOTE_DAEMON_EDGE_MODE: original.mode, CINDY_REMOTE_DAEMON_DEVICE_ID: deviceId,
    CINDY_REMOTE_DAEMON_EDGE_WS_URL: original.wsUrl, CINDY_REMOTE_DAEMON_EDGE_TOKEN: original.credential,
  });
  save(null);
  await start();
  if (!environment) await bridge!.configureEdge(original);
  if (!hellos) await nextHello();
  const id = bridge!.client.revocationId;
  assert.match(id!, /^[a-f0-9]{64}$/);
  return {
    dir, rootDir, original, host, intent, attach, id: id!, get bridge() { return bridge; }, get clears() { return clears; },
    get daemon() { return daemon; },
    async closeRelay() {
      for (const socket of relay.clients) socket.terminate();
      relay.close();
      await Promise.race([edgeDisconnected.promise, once(new EventEmitter(), 'never', { signal: AbortSignal.timeout(4000) })]).catch(() => undefined);
    },
    async closeDaemon() {
      edge?.dispose();
      await daemon?.close();
      if (bridge.client.isConnected) await daemonDisconnected.promise;
    },
    async waitForRevokedController(peerId: string) {
      while (!daemon.getSettings().revokedControllers.includes(peerId)) {
        await once(settingsChanged, 'settings', { signal: AbortSignal.timeout(4000) });
      }
    },
    async waitForSettings(predicate: (settings: ReturnType<RemoteDaemonServer['getSettings']>) => boolean) {
      while (!predicate(daemon.getSettings())) {
        await once(settingsChanged, 'settings', { signal: AbortSignal.timeout(4000) });
      }
    },
    failCleanup(onceOnly = false) { failClear = true; failClearOnce = onceOnly; },
    allowCleanup() { failClear = false; failClearOnce = false; },
    async retire(fault?: 'primary' | 'both') {
      const rename = fs.renameSync;
      if (fault) fs.renameSync = (from, to) => {
        if (to === journal || (fault === 'both' && to === proof)) throw Object.assign(new Error('disk'), { code: 'EIO' });
        return rename(from, to);
      };
      try {
        const result = await host().retire(bridge, 'account-switch');
        const files = [intent, journal, proof].filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, 'utf8'));
        assert(!JSON.stringify([warnings, files, result, bridge.client.currentEdgeState]).includes(original.credential));
        return result;
      } finally { fs.renameSync = rename; }
    },
    async restart(successor: boolean) {
      await stop();
      failClear = false;
      if (successor) {
        userId = 'successor';
        if (environment) process.env.CINDY_REMOTE_DAEMON_EDGE_TOKEN = randomUUID();
        else save({ ...original, credential: randomUUID() });
      }
      const before = hellos;
      const resumed = await start();
      assert.equal(resumed, successor);
      if (resumed && hellos === before) await nextHello();
      assert.equal(hellos - before, Number(successor));
    },
  };
}

test('confirmed logout removes the intent and a repeated proof lookup never clears twice', async t => {
  const f = await fixture(t);
  assert.equal((await f.host().retire(f.bridge, 'logout')).status, 'confirmed');
  assert.equal(fs.existsSync(f.intent), false);
  await f.restart(false);
  assert.equal((await f.bridge.client.reconcileEdgeRevocation(f.id)).status, 'confirmed');
  assert.equal(f.clears, 1);
});

for (const environment of [false, true]) for (const successor of [false, true]) {
  test('primary marker failure survives restart, environment=' + environment + ', successor=' + successor, async t => {
    const f = await fixture(t, environment);
    assert.equal((await f.retire('primary')).status, 'pending_reconcile');
    assert.equal(fs.readFileSync(f.intent, 'utf8'), f.id);
    assert.equal(f.clears, 0);
    await f.restart(successor);
    assert.equal(f.clears, Number(!environment && !successor));
    assert.equal(await f.host().reconcile(f.bridge, () => true), true);
    assert.equal(fs.existsSync(f.intent), false);
    assert.equal((await f.bridge.client.reconcileEdgeRevocation('0'.repeat(64))).status, 'failed');
    assert.equal(f.clears, Number(!environment && !successor));
  });
}

test('two failed marker destinations cannot yield a receipt for a successor', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.retire('both'), { status: 'failed', reason: 'marker_failed' });
  await f.restart(true);
  assert.equal(await f.host().reconcile(f.bridge, () => true), false);
  assert.equal(fs.readFileSync(f.intent, 'utf8'), f.id);
  assert.equal(f.clears, 0);
});

test('cleanup retry requires the same Host boundary and same physical intent at settlement', async t => {
  const f = await fixture(t);
  f.failCleanup();
  assert.equal((await f.retire()).status, 'pending_reconcile');
  await f.restart(false);
  let checks = 0;
  assert.equal(await f.host().reconcile(f.bridge, () => ++checks === 1), false);
  assert.equal(fs.existsSync(f.intent), true);
  assert.equal(await f.host().reconcile(f.bridge, () => {
    if (++checks === 4) {
      fs.renameSync(f.intent, f.intent + '.prior');
      fs.writeFileSync(f.intent, f.id);
    }
    return true;
  }), false);
  assert.equal(fs.existsSync(f.intent), true);
  assert.equal(await f.host().reconcile(f.bridge, () => true), true);
  assert.equal(f.clears, 1);
});

for (const timeout of [false, true]) {
  test('lost revoke response with timeout=' + timeout + ' retries only the same request', async t => {
    const f = await fixture(t);
    const channel = DaemonApiChannel.prototype;
    const { request, settle } = channel;
    let calls = 0;
    const started = Date.now();
    channel.request = async function (route, options) {
      const lost = route === '/api/edge/revoke' && ++calls === 1;
      const response = request.call(this, route, options);
      if (!lost) return response;
      if (timeout) channel.settle = () => { channel.settle = settle; };
      await response;
      throw new Error('response unavailable');
    };
    try { assert.equal((await f.retire()).status, 'pending_reconcile'); }
    finally { Object.assign(channel, { request, settle }); }
    if (timeout) assert(Date.now() - started >= 1900);
    assert.equal(calls, 2);
    assert.equal(f.clears, 1);
    await f.restart(true);
    assert.equal(await f.host().reconcile(f.bridge, () => true), true);
    assert.equal(f.clears, 1);
  });
}

test('same-owner upgrade preserves the edge, account changes require a receipt', async t => {
  const f = await fixture(t);
  assert.equal(f.host().handoff(f.bridge, '1.1.0', 'original', 'other'), false);
  assert.equal(f.host().handoff(f.bridge, '1.1.0', 'original', 'original'), true);
  assert.equal(f.clears, 0);
  await f.attach();
  assert.equal((await f.retire('primary')).status, 'pending_reconcile');
  await f.attach();
  assert.equal(f.host().handoff(f.bridge, '1.1.0', 'original', 'original'), false);
  assert.equal(await f.host().reconcile(f.bridge, () => true), true);
  assert.equal(f.clears, 1);
  assert.equal(fs.existsSync(f.intent), false);
});

const mainSource = ts.createSourceFile('main.ts', fs.readFileSync(new URL('../main.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const extractedMainWiring = (() => {
  const variableNames = new Set([
    'remoteDaemonBridge', 'edgeRetirement', 'daemonEpoch', 'daemonOwner', 'attachingDaemon', 'retiringDaemon', 'accountSwitcher',
  ]);
  const functionNames = new Set(['retireRemoteDaemon', 'syncHostRemoteDaemonEdgeConfig', 'maybeAttachHostRemoteDaemon']);
  const snippets: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isVariableStatement(node)) {
      const name = node.declarationList.declarations[0]?.name.getText(mainSource);
      if (name && variableNames.has(name)) snippets.push(node.getText(mainSource));
    } else if (ts.isFunctionDeclaration(node) && node.name?.text && functionNames.has(node.name.text)) {
      snippets.push(node.getText(mainSource));
    } else ts.forEachChild(node, visit);
  }
  visit(mainSource);
  return ts.transpileModule(`
${snippets.join('\n')}
return {
  accountSwitcher,
  maybeAttachHostRemoteDaemon,
  retireRemoteDaemon,
  getBridge: () => remoteDaemonBridge,
  getDaemonOwner: () => daemonOwner,
  getActiveOwner: () => activeOwner,
  getAuthenticated: () => account.authenticated,
};
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
})();

function makeMembership(id: string) {
  return {
    id,
    passportId: 'passport-' + id,
    kind: 'personal' as const,
    role: 'owner' as const,
    displayName: id,
    email: id + '@example.invalid',
    avatarUrl: null,
    orgId: null,
    orgName: null,
    orgLogoUrl: null,
    realm: 'global' as const,
  };
}

async function createAccountSwitchDaemonHarness(
  t: TestContext,
  options: { initialOwner: 'owner-a' | null; failEnsureOwner?: string; holdAttach?: boolean },
) {
  const f = await fixture(t);
  f.bridge.dispose();
  const appDataDir = path.join(f.dir, 'appData');
  fs.mkdirSync(appDataDir, { recursive: true });
  configureUserDataDir(f.dir);
  configureAppDataDir(appDataDir);
  refuseSkillProjectionOwnerCommit();
  t.after(() => {
    allowSkillProjectionOwnerCommit();
  });
  if (options.initialOwner) {
    await reconcileHostSkillProjectionOwner({ userDataDir: f.dir, ownerId: options.initialOwner });
  }
  const records = new Map<string, string>();
  const store = {
    read: (k: string) => records.get(k) ?? null,
    write: (k: string, v: string) => { records.set(k, v); },
    remove: (k: string) => { records.delete(k); },
  };
  const vault = emptyAuthAccountVault();
  writeResourceSessionToVault(
    vault,
    { accessToken: 'acc-a', refreshToken: 'ref-a-1', membership: makeMembership('owner-a') },
    'global',
    'passport-owner-a',
    { markActive: options.initialOwner === 'owner-a', lastUsedAt: 200 },
  );
  writeResourceSessionToVault(
    vault,
    { accessToken: 'acc-b', refreshToken: 'ref-b-1', membership: makeMembership('owner-b') },
    'global',
    'passport-owner-b',
    { markActive: false, lastUsedAt: 100 },
  );
  writeAuthAccountVaultToStore(store, vault);
  if (options.initialOwner === 'owner-a') {
    store.write(AUTH_SESSION_KEY, serializeHostSession('global', 'ref-a-1', 'same-device'));
  }

  let activeOwner: string | null = options.initialOwner;
  let account: { authenticated: boolean; realm: AuthRegion } = {
    authenticated: options.initialOwner !== null,
    realm: 'global',
  };
  let currentSessionToken: string | null = options.initialOwner ? 'acc-a' : null;
  let currentDeviceId: string | null = 'same-device';
  let remoteIdentityReady = options.initialOwner !== null;
  let authClosed = false;
  let shuttingDown = false;
  let deviceLink: Record<string, unknown> | null = null;
  const runtime: { state: string; detail: string; unavailable: string | null } = {
    state: options.initialOwner ? 'ready' : 'uninitialized',
    detail: '',
    unavailable: null,
  };
  const ownerBoundary = createOwnerBoundaryStop({ beginStop: () => {} });
  const delegatedStates: Array<{ owner: string | null; delegated: boolean }> = [];
  const syncedOwners: string[] = [];
  const attachCalls: Array<{ owner: string | null; boundaryPending: boolean }> = [];
  const ensureSnapshots: Array<{ owner: string; intentExists: boolean; clears: number }> = [];
  const attachGates: Array<() => void> = [];
  const stateEvents = new EventEmitter();
  let appSessionBoundaryCalls = 0;
  let wiredView: { getBridge(): unknown; getDaemonOwner(): string | null } | null = null;
  const boundaryNotices: Array<{ owner: string | null; daemonOwner: string | null; bridgeAttached: boolean }> = [];
  const maintenanceLifecycle = {
    onBoundary: () => {
      boundaryNotices.push({
        owner: activeOwner,
        daemonOwner: wiredView?.getDaemonOwner() ?? null,
        bridgeAttached: Boolean(wiredView?.getBridge()),
      });
    },
  };
  const makeDeviceLink = (owner: string | null) => ({
    sameAccountCapabilities: () => [],
    buildRemoteDaemonEdgeConfig: async () => {
      if (owner) syncedOwners.push(owner);
      stateEvents.emit('change');
      return { ...f.original, credential: randomUUID() };
    },
    setDelegatedToDaemon: (delegated: boolean) => {
      delegatedStates.push({ owner, delegated });
      stateEvents.emit('change');
    },
    setDaemonEdgeStatus: () => { stateEvents.emit('change'); },
    sshAccessSignedOut: async () => undefined,
    dispatchDaemonBusinessInvoke: async () => undefined,
    handleDaemonInboundLinkAccepted: () => {},
    handleDaemonInboundLinkClosed: () => {},
  });
  const startDeviceLink = () => { deviceLink = makeDeviceLink(activeOwner); };
  if (options.initialOwner) startDeviceLink();

  const bindings: Record<string, unknown> = {
    profileDir: f.dir,
    createHostEdgeRetirement,
    hostLog: { warn: () => {}, info: () => {} },
    unattended: undefined,
    isHostRemoteDaemonOptIn: () => true,
    attachHostToRemoteDaemon: async (opts: Parameters<typeof attachHostToRemoteDaemon>[0]) => {
      attachCalls.push({ owner: activeOwner, boundaryPending: isAppSessionBoundaryPending() });
      if (options.holdAttach) {
        await new Promise<void>(resolve => { attachGates.push(resolve); });
      }
      return attachHostToRemoteDaemon({ ...opts, rootDir: f.rootDir });
    },
    layout: { version: '1.0.0' },
    resolveHostRegion: () => 'global',
    readAuthEndpoints: () => ({ deviceLinkApiBaseUrl: '' }),
    resolveDesktopVideoIceConfig: async () => ({ kind: 'stun' }),
    serverApi: async () => ({}),
    REMOTE_DESKTOP_ICE_CONFIG_PATH: '',
    remoteDesktopVideoIcePath: () => '',
    REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS: 1000,
    REMOTE_DAEMON_UPSTREAM_SUPERSEDED: 'upstream-superseded',
    createHostAccountSwitcher: (deps: Parameters<typeof createHostAccountSwitcher>[0]) =>
      createHostAccountSwitcher({
        ...deps,
        withAppSessionBoundary: deps.withAppSessionBoundary
          ? async (task) => {
            appSessionBoundaryCalls++;
            return deps.withAppSessionBoundary!(task);
          }
          : undefined,
      }),
    resolveHostDataDir: () => f.dir,
    hostPackageRegion: () => 'global',
    getOrCreateHostDeviceId: () => 'same-device',
    hostDeviceIdentity: {
      isAdoptedDesktopProfile: false,
      isAdoptedDesktopIdentityCurrent: () => false,
      assertAdoptedWritable() {},
      setResolvedDevice(canRegister: () => boolean) { remoteIdentityReady = canRegister(); },
      clearRemoteIdentity() { remoteIdentityReady = false; },
      isRemoteIdentityReady: () => remoteIdentityReady,
      syncIfAdopted() {},
      resolveProfileDeviceId: () => 'same-device',
      resolveSessionDeviceId: () => 'same-device',
      activateAccountDevice: () => { remoteIdentityReady = true; return 'same-device'; },
      isAuthHeldByAdoptionLoss: () => false,
    },
    createCredentialStore: async () => store,
    process,
    hostAccountVaultLock: () => async <T>(task: () => Promise<T>) => task(),
    createHostAuthClient: () => ({
      refresh: async (token: string): Promise<AuthTokenPair> => {
        if (token === 'ref-b-1') return { accessToken: 'acc-b-2', refreshToken: 'ref-b-2', membership: makeMembership('owner-b') };
        return { accessToken: 'acc-a-2', refreshToken: 'ref-a-2', membership: makeMembership('owner-a') };
      },
      refreshAccount: async () => ({ accountToken: 'acct', accountRefreshToken: 'acct-ref' }),
      getAccountMemberships: async () => [],
      exchangeAccountMembership: async () => ({ accessToken: 'acc-b-2', refreshToken: 'ref-b-2', membership: makeMembership('owner-b') }),
    }),
    checkHostProfileHeldForAuth: () => false,
    logoutInFlight: false,
    loginFlow: { isCommitSealed: () => false },
    inputQueue: { hasRunningTurns: () => false, isHeldForDesktop: () => false },
    configureUserDataDir,
    readGhostSkillProjectionBoundaryState,
    server: { freezeOwnerRequests: () => {}, pauseOwnerRequests: async () => {}, resumeOwnerRequests: () => {} },
    cloudGuestCommands: { stop: () => {} },
    startCloudGuestCommands: () => {},
    endAuthRefreshes: () => {},
    beginHostOwnerHandoff: async () => beginAppSessionBoundary(),
    runOwnerBoundary,
    ownerBoundary,
    isAppSessionBoundaryPending,
    runtime,
    hostLearn: { recover: () => {} },
    recoverNativeSkillUninstalls: async () => {},
    getActiveDataOwnerPushStamp: () => ({ dataOwnerId: activeOwner, ownerGeneration: 1 }),
    instanceId: 'host-instance-1',
    recoverSkillInstalls: async () => {},
    reportSkillRecoveryError: () => {},
    fileConfirmation: { cleanupAll: () => {} },
    plugins: null,
    stopPluginAuthorization: null,
    interactionBroker: { dispose: () => {} },
    pluginGateway: null,
    authRefreshFlight: null,
    deletionFlight: undefined,
    invalidation: null,
    disposeOwnerRuntime: async () => {
      deviceLink = null;
      activeOwner = null;
      runtime.state = 'uninitialized';
    },
    mapMembershipToAuthUser: (membership: { id: string }) => ({ id: membership.id }),
    decodeAccessTokenOrgSlug: () => null,
    adoptAuthenticatedAccount: (_user: unknown, _seq: unknown, realm: AuthRegion) => {
      account = { authenticated: true, realm };
    },
    hostProfile: { dispatchProjection: () => 1 },
    ensureRuntime: async (ownerId: string) => {
      if (options.failEnsureOwner === ownerId) throw new Error('OPEN_TARGET_FAILED');
      ensureSnapshots.push({ owner: ownerId, intentExists: fs.existsSync(f.intent), clears: f.clears });
      activeOwner = ownerId;
      runtime.state = 'ready';
    },
    startDeviceLink,
    orca: null,
    console,
    scheduleAuthRefresh: () => {},
    commitVolatileAppSession: () => {},
    persistHostSessionMode: () => {},
    localAdmission: null,
    assertHostIpcWritable: () => {},
    HostProfileInUseError: Error,
    eventHub: { clear: () => {}, publish: () => {} },
    projectAuthState: () => ({}),
    hostBotGroupOutbox: { recoverReceipts: async () => {} },
    maintenanceLifecycle,
  };
  const stateDecls = `
let activeOwner = __state.getActiveOwner();
let account = __state.getAccount();
let currentSessionToken = __state.getCurrentSessionToken();
let currentDeviceId = __state.getCurrentDeviceId();
let remoteIdentityReady = __state.getRemoteIdentityReady();
let authClosed = __state.getAuthClosed();
let shuttingDown = __state.getShuttingDown();
let deviceLink = __state.getDeviceLink();
const __origEnsure = ensureRuntime;
ensureRuntime = async (ownerId) => { await __origEnsure(ownerId); activeOwner = __state.getActiveOwner(); };
const __origStartDeviceLink = startDeviceLink;
startDeviceLink = () => { __state.setActiveOwner(activeOwner); __origStartDeviceLink(); deviceLink = __state.getDeviceLink(); };
const __origDispose = disposeOwnerRuntime;
disposeOwnerRuntime = async () => { await __origDispose(); deviceLink = __state.getDeviceLink(); activeOwner = __state.getActiveOwner(); };
const __origAdopt = adoptAuthenticatedAccount;
adoptAuthenticatedAccount = (...args) => { __origAdopt(...args); account = __state.getAccount(); };
`;
  const stateAccessors = {
    getActiveOwner: () => activeOwner,
    setActiveOwner: (v: string | null) => { activeOwner = v; },
    getAccount: () => account,
    getCurrentSessionToken: () => currentSessionToken,
    getCurrentDeviceId: () => currentDeviceId,
    getRemoteIdentityReady: () => remoteIdentityReady,
    getAuthClosed: () => authClosed,
    getShuttingDown: () => shuttingDown,
    getDeviceLink: () => deviceLink,
  };
  const keys = Object.keys(bindings);
  const wired = new Function('__state', ...keys, stateDecls + extractedMainWiring)(
    stateAccessors,
    ...keys.map(k => bindings[k]),
  ) as {
    accountSwitcher: ReturnType<typeof createHostAccountSwitcher>;
    maybeAttachHostRemoteDaemon: () => Promise<void>;
    retireRemoteDaemon: (reason: 'logout' | 'account-switch' | 'user') => Promise<unknown>;
    getBridge: () => AttachedHostRemoteDaemonBridge | null;
    getDaemonOwner: () => string | null;
    getActiveOwner: () => string | null;
    getAuthenticated: () => boolean;
  };
  wiredView = wired;
  t.after(() => {
    for (const release of attachGates) release();
    wired.getBridge()?.dispose();
  });
  const waitFor = async (predicate: () => boolean) => {
    while (!predicate()) {
      await once(stateEvents, 'change', { signal: AbortSignal.timeout(4000) });
    }
  };
  return {
    f,
    wired,
    attachCalls,
    ensureSnapshots,
    delegatedStates,
    syncedOwners,
    waitFor,
    boundaryNotices,
    getAppSessionBoundaryCalls: () => appSessionBoundaryCalls,
    releaseAttachGates: () => { for (const release of attachGates.splice(0)) release(); },
  };
}

test('account switch via activateRuntime reattaches the daemon and reconciles pending revocation without withAppSessionBoundary', async t => {
  const h = await createAccountSwitchDaemonHarness(t, { initialOwner: 'owner-a' });
  await h.wired.maybeAttachHostRemoteDaemon();
  assert(h.wired.getBridge());
  assert.equal(h.wired.getDaemonOwner(), 'owner-a');
  await h.waitFor(() => h.syncedOwners.includes('owner-a'));
  const beforeSwitchAttachCount = h.attachCalls.length;
  h.f.failCleanup(true);
  const result = await h.wired.accountSwitcher.switchAccount({ accountKey: accountVaultKey('global', 'owner-b') });
  assert.deepEqual(result, { switched: true });
  await h.waitFor(() =>
    h.wired.getBridge() !== null &&
    h.wired.getDaemonOwner() === 'owner-b' &&
    !fs.existsSync(h.f.intent) &&
    h.syncedOwners.includes('owner-b'),
  );
  assert.deepEqual(h.ensureSnapshots, [{ owner: 'owner-b', intentExists: true, clears: 0 }]);
  assert.equal(h.getAppSessionBoundaryCalls(), 0);
  assert.equal(h.attachCalls.length, beforeSwitchAttachCount + 1);
  assert(h.attachCalls.every(call => call.boundaryPending === false));
  assert.equal(h.f.clears, 1);
  assert(h.syncedOwners.includes('owner-b'));
  assert(h.delegatedStates.some(entry => entry.owner === 'owner-b' && entry.delegated === true));
  assert.deepEqual(h.boundaryNotices, [
    { owner: 'owner-a', daemonOwner: null, bridgeAttached: false },
    { owner: 'owner-a', daemonOwner: 'owner-a', bridgeAttached: true },
    { owner: 'owner-b', daemonOwner: null, bridgeAttached: false },
  ]);
});

test('signed-out login via adoptCompletedLogin reattaches the daemon after activateRuntime', async t => {
  const h = await createAccountSwitchDaemonHarness(t, { initialOwner: null });
  assert.equal(h.wired.getBridge(), null);
  await h.wired.accountSwitcher.adoptCompletedLogin({
    outcome: { status: 'ok', accessToken: 'acc-b', refreshToken: 'ref-b-login', membership: makeMembership('owner-b') },
    realm: 'global',
  });
  await h.waitFor(() =>
    h.wired.getBridge() !== null &&
    h.wired.getDaemonOwner() === 'owner-b' &&
    h.syncedOwners.includes('owner-b'),
  );
  assert.equal(h.getAppSessionBoundaryCalls(), 0);
  assert(h.attachCalls.every(call => call.boundaryPending === false));
  assert(h.syncedOwners.includes('owner-b'));
  assert.deepEqual(h.boundaryNotices, [{ owner: 'owner-b', daemonOwner: null, bridgeAttached: false }]);
});

test('account switch rollback via reopenPreviousRuntime reattaches the daemon and reconciles pending revocation', async t => {
  const h = await createAccountSwitchDaemonHarness(t, { initialOwner: 'owner-a', failEnsureOwner: 'owner-b' });
  await h.wired.maybeAttachHostRemoteDaemon();
  assert(h.wired.getBridge());
  assert.equal(h.wired.getDaemonOwner(), 'owner-a');
  const beforeRollbackAttachCount = h.attachCalls.length;
  h.f.failCleanup(true);
  await assert.rejects(h.wired.accountSwitcher.switchAccount({ accountKey: accountVaultKey('global', 'owner-b') }));
  await h.waitFor(() =>
    h.wired.getBridge() !== null &&
    h.wired.getDaemonOwner() === 'owner-a' &&
    !fs.existsSync(h.f.intent) &&
    h.delegatedStates.some(entry => entry.owner === 'owner-a' && entry.delegated === true),
  );
  assert.deepEqual(h.ensureSnapshots, [{ owner: 'owner-a', intentExists: true, clears: 0 }]);
  assert.equal(h.getAppSessionBoundaryCalls(), 1);
  assert.equal(h.attachCalls.length, beforeRollbackAttachCount + 1);
  assert(h.attachCalls.every(call => call.boundaryPending === false));
  assert.equal(h.f.clears, 1);
  assert(h.delegatedStates.some(entry => entry.owner === 'owner-a' && entry.delegated === true));
  assert.deepEqual(h.boundaryNotices, [
    { owner: 'owner-a', daemonOwner: null, bridgeAttached: false },
    { owner: 'owner-a', daemonOwner: 'owner-a', bridgeAttached: true },
    { owner: 'owner-a', daemonOwner: null, bridgeAttached: false },
  ]);
});

test('maybeAttachHostRemoteDaemon blocks while boundary is pending and deduplicates concurrent attaches', async t => {
  const h = await createAccountSwitchDaemonHarness(t, { initialOwner: 'owner-a', holdAttach: true });
  const release = beginAppSessionBoundary();
  try {
    await h.wired.maybeAttachHostRemoteDaemon();
    assert.equal(h.attachCalls.length, 0);
    assert.equal(h.wired.getBridge(), null);
  } finally {
    release();
  }
  const first = h.wired.maybeAttachHostRemoteDaemon();
  const second = h.wired.maybeAttachHostRemoteDaemon();
  h.releaseAttachGates();
  await Promise.all([first, second]);
  assert.equal(h.attachCalls.length, 1);
  assert(h.wired.getBridge());
  assert.equal(h.wired.getDaemonOwner(), 'owner-a');
  assert.deepEqual(h.boundaryNotices, [{ owner: 'owner-a', daemonOwner: null, bridgeAttached: false }]);
});

function openUpgradeGates(overrides: Partial<HostStopHandoffGates> = {}): HostStopHandoffGates {
  return {
    authClosed: false,
    authenticated: true,
    identityReady: true,
    boundaryPending: false,
    ownershipLost: false,
    revocationInProgress: false,
    ...overrides,
  };
}

async function runStopWithRemoteDaemon(input: {
  owner: HostStopOwner;
  gates: () => HostStopHandoffGates;
  hasBridge: () => boolean;
  handoff: () => boolean;
  retire: () => Promise<{ status?: string } | undefined>;
  inFlightRequest?: () => Promise<void>;
}) {
  let clean = 0;
  let closed = 0;
  let failed = 0;
  const server = {
    async stopAccepting(handoff: Promise<void>) {
      await handoff;
      await input.inFlightRequest?.();
      return { drained: true as const };
    },
    closeAllConnections() {},
  };
  const outcome = await finishHostStop(input.owner, {
    shutdown: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), server, {
      async handoff() {},
      async prepare() {},
      async afterDrain(errors, drained) {
        const result = await settleHostRemoteDaemonStop({
          owner: input.owner,
          drained,
          gates: input.gates,
          hasBridge: input.hasBridge,
          handoff: input.handoff,
          retire: input.retire,
        });
        if (result === 'failed') errors.push(new Error('Remote daemon revocation failed'));
      },
      async dispose() {},
      async stopProxy() {},
      closeResources() {},
      releaseService() {},
    }),
    finishClean: async () => { clean++; },
    closeAfter: async () => { closed++; },
    ownershipLost: () => false,
  }, { error() {}, fail() { failed++; } });
  return { outcome, clean, closed, failed };
}

test('upgrade stop preserves remote desktop edge and records clean exit across online, offline, and daemon-unreachable modes while user/uninstall still fail closed', async t => {
  const upgradeOwner: HostStopOwner = { source: 'control', intent: 'upgrade', handoff: true };

  const online = await fixture(t);
  let onlineBridge: AttachedHostRemoteDaemonBridge | null = online.bridge;
  const onlineResult = await runStopWithRemoteDaemon({
    owner: upgradeOwner,
    gates: () => openUpgradeGates(),
    hasBridge: () => Boolean(onlineBridge),
    handoff: () => {
      if (!onlineBridge || !online.host().handoff(onlineBridge, '1.2.0', 'original', 'original')) return false;
      onlineBridge = null;
      return true;
    },
    retire: async () => assert.fail('online upgrade must not revoke remote daemon'),
  });
  assert.equal(onlineResult.outcome.status, 'completed');
  assert.equal(onlineResult.clean, 1);
  assert.equal(online.clears, 0);
  assert.equal(fs.existsSync(online.intent), false);

  const offline = await fixture(t);
  await offline.closeRelay();
  let offlineBridge: AttachedHostRemoteDaemonBridge | null = offline.bridge;
  const offlineResult = await runStopWithRemoteDaemon({
    owner: upgradeOwner,
    gates: () => openUpgradeGates(),
    hasBridge: () => Boolean(offlineBridge),
    handoff: () => {
      if (!offlineBridge || !offline.host().handoff(offlineBridge, '1.2.0', 'original', 'original')) return false;
      offlineBridge = null;
      return true;
    },
    retire: async () => assert.fail('offline upgrade must not revoke remote daemon'),
  });
  assert.equal(offlineResult.outcome.status, 'completed');
  assert.equal(offlineResult.clean, 1);
  assert.equal(offline.clears, 0);
  assert.equal(fs.existsSync(offline.intent), false);

  const unreachable = await fixture(t);
  await unreachable.closeDaemon();
  assert.equal(unreachable.bridge.client.isConnected, false);
  let unreachableBridge: AttachedHostRemoteDaemonBridge | null = unreachable.bridge;
  const unreachableUpgrade = await runStopWithRemoteDaemon({
    owner: upgradeOwner,
    gates: () => openUpgradeGates(),
    hasBridge: () => Boolean(unreachableBridge),
    handoff: () => {
      if (!unreachableBridge || !unreachable.host().handoff(unreachableBridge, '1.2.0', 'original', 'original')) return false;
      unreachableBridge = null;
      return true;
    },
    retire: async () => assert.fail('unreachable upgrade without pending revocation must not force revocation'),
  });
  assert.equal(unreachableUpgrade.outcome.status, 'completed');
  assert.equal(unreachableUpgrade.clean, 1);
  assert.equal(fs.existsSync(unreachable.intent), false);

  for (const intent of ['user', 'uninstall'] as const) {
    const manual = await fixture(t);
    await manual.closeDaemon();
    const manualStop = await runStopWithRemoteDaemon({
      owner: { source: 'control', intent, handoff: false },
      gates: () => openUpgradeGates(),
      hasBridge: () => true,
      handoff: () => assert.fail(`${intent} stop must never hand off`),
      retire: () => manual.host().retire(manual.bridge, 'user'),
    });
    assert.equal(manualStop.outcome.status, 'failed', intent);
    assert.equal(manualStop.clean, 0, intent);
    assert.equal(manualStop.failed, 1, intent);
  }
});

test('upgrade stop while revocation is in progress or pending refuses handoff, enforces revocation, and delivers in-flight device kicks before handoff', async t => {
  const upgradeOwner: HostStopOwner = { source: 'control', intent: 'upgrade', handoff: true };

  const inFlightOk = await fixture(t);
  let activeRetire: Promise<{ status: string }> | undefined = inFlightOk.host().retire(inFlightOk.bridge, 'logout');
  const afterRevokeOk = await runStopWithRemoteDaemon({
    owner: upgradeOwner,
    gates: () => openUpgradeGates({ revocationInProgress: Boolean(activeRetire) }),
    hasBridge: () => false,
    handoff: () => assert.fail('upgrade must not hand off while revocation is in flight'),
    retire: () => activeRetire!,
  });
  activeRetire = undefined;
  assert.equal(afterRevokeOk.outcome.status, 'completed');
  assert.equal(afterRevokeOk.clean, 1);
  assert.equal(inFlightOk.clears, 1);

  const inFlightFail = await fixture(t);
  const failedRetire = inFlightFail.retire('both');
  const afterRevokeFail = await runStopWithRemoteDaemon({
    owner: upgradeOwner,
    gates: () => openUpgradeGates({ revocationInProgress: true }),
    hasBridge: () => false,
    handoff: () => assert.fail('upgrade must not hand off while failing revocation is in flight'),
    retire: () => failedRetire,
  });
  assert.equal(afterRevokeFail.outcome.status, 'failed');
  assert.equal(afterRevokeFail.clean, 0);
  assert.equal(afterRevokeFail.failed, 1);

  const pendingOnDisk = await fixture(t);
  fs.writeFileSync(pendingOnDisk.intent, pendingOnDisk.id, { mode: 0o600 });
  await pendingOnDisk.closeDaemon();
  const pendingResult = await runStopWithRemoteDaemon({
    owner: upgradeOwner,
    gates: () => openUpgradeGates(),
    hasBridge: () => true,
    handoff: () => pendingOnDisk.host().handoff(pendingOnDisk.bridge, '1.2.0', 'original', 'original'),
    retire: () => pendingOnDisk.host().retire(pendingOnDisk.bridge, 'user'),
  });
  assert.equal(pendingResult.outcome.status, 'failed');
  assert.equal(pendingResult.clean, 0);
  assert.equal(pendingResult.failed, 1);

  const kicking = await fixture(t);
  let kickingBridge: AttachedHostRemoteDaemonBridge | null = kicking.bridge;
  const kickResult = await runStopWithRemoteDaemon({
    owner: upgradeOwner,
    gates: () => openUpgradeGates(),
    hasBridge: () => Boolean(kickingBridge),
    inFlightRequest: async () => {
      kickingBridge!.syncSettings({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: ['kicked-phone'],
      });
    },
    handoff: () => {
      if (!kickingBridge || !kicking.host().handoff(kickingBridge, '1.2.0', 'original', 'original')) return false;
      kickingBridge = null;
      return true;
    },
    retire: async () => assert.fail('upgrade after device kick sync should hand off cleanly'),
  });
  assert.equal(kickResult.outcome.status, 'completed');
  assert.equal(kickResult.clean, 1);
  await kicking.waitForRevokedController('kicked-phone');
  assert.deepEqual(kicking.daemon.getSettings().revokedControllers, ['kicked-phone']);
});

test('upgrade stop through real deviceLink sync keeps remote desktop enabled across 2s poll and device kicks while still reflecting local disable and real sign-out', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const appDataDir = path.join(f.dir, 'app-data');
  fs.mkdirSync(appDataDir, { recursive: true });
  configureAppDataDir(appDataDir);
  configureHostOwner({ userDataDir: f.dir, ownerId: 'original' });
  t.after(() => configureHostOwner({ userDataDir: f.dir, ownerId: null }));
  commitVolatileAppSession('cloud', 'original', true);

  let authenticated = true;
  let identityReady = true;
  let authClosed = false;
  let shuttingDown = false;
  let revocationInProgress = false;
  let shutdownPreservesDaemonAuth = () => false;

  const upgradeOwner: HostStopOwner = { source: 'control', intent: 'upgrade', handoff: true };
  const observedPatches: Array<{ remoteControlEnabled: boolean; remoteDesktopEnabled: boolean; revokedControllers: string[] }> = [];

  t.mock.timers.enable({ apis: ['setInterval'] });
  const deviceLink = createHostDeviceLink({
    profileHoldGeneration: () => 0,
    profileDir: f.dir,
    worktree: createHostWorktreeLifecycle(f.dir),
    version: '1.0.0',
    sessionInTurn: () => false,
    getWsUrl: () => f.original.wsUrl,
    getToken: async () => 'synthetic-host',
    canRegister: () => identityReady && authenticated && !authClosed,
    canSyncDaemonSettings: () => identityReady && authenticated && (!authClosed || shutdownPreservesDaemonAuth()),
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('Not part of this test'); },
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  t.after(async () => {
    t.mock.timers.reset();
    await deviceLink.stop();
  });

  const diskSettings = createDeviceLinkSettingsStore({
    getUserDataDir: () => f.dir,
    preserveUnreadable: false,
    withAvailabilityPolicyMutation: async (_opts, fn) => fn(),
  });
  await diskSettings.updateDeviceLinkSetting('remoteControlEnabled', () => true);
  await diskSettings.updateDeviceLinkSetting('remoteDesktopEnabled', () => true);

  const origSync = f.bridge.syncSettings.bind(f.bridge);
  let bridgeAttached = true;
  const delegateSync = (patch: { remoteControlEnabled: boolean; remoteDesktopEnabled: boolean; revokedControllers: string[] }) => {
    if (!bridgeAttached) return;
    if (!isAppSessionBoundaryPending() || shuttingDown) {
      observedPatches.push(patch);
      origSync(patch);
    }
  };
  deviceLink.setDelegatedToDaemon(true, delegateSync, {
    isOnline: () => true,
    getConnectionEpoch: () => 1,
    getPeerLinkGeneration: () => 1,
    sendPush: () => {},
    currentPresenceSnapshots: () => [],
  } as never);

  await f.waitForSettings(s => s.remoteControlEnabled === true && s.remoteDesktopEnabled === true);

  const initialAuthClosed = authClosed;
  const initialBoundaryPending = isAppSessionBoundaryPending();
  const readHandoffGates = (): HostStopHandoffGates => ({
    authClosed: initialAuthClosed,
    authenticated,
    identityReady,
    boundaryPending: initialBoundaryPending,
    ownershipLost: false,
    revocationInProgress,
  });
  shutdownPreservesDaemonAuth = () => remoteEdgeHandoffAllowed(upgradeOwner, readHandoffGates());
  shuttingDown = true;
  authClosed = true;
  observedPatches.length = 0;

  t.mock.timers.tick(2_000);
  await new Promise(resolve => setImmediate(resolve));
  assert(observedPatches.length >= 1, '2-second poll should invoke daemon settings sync');
  assert(
    observedPatches.every(p => p.remoteControlEnabled === true && p.remoteDesktopEnabled === true),
    '2-second poll during upgrade shutdown must not report remote control/desktop disabled',
  );
  assert.deepEqual(f.daemon.getSettings(), {
    remoteControlEnabled: true,
    remoteDesktopEnabled: true,
    revokedControllers: [],
  });

  await deviceLink.revoke('kicked-phone');
  await f.waitForRevokedController('kicked-phone');
  assert.deepEqual(f.daemon.getSettings(), {
    remoteControlEnabled: true,
    remoteDesktopEnabled: true,
    revokedControllers: ['kicked-phone'],
  });

  const releaseBoundary = beginAppSessionBoundary();
  t.after(() => releaseBoundary());
  observedPatches.length = 0;
  await diskSettings.updateDeviceLinkSetting('revokedControllers', ids => [...new Set([...ids, 'kicked-during-drain'])]);
  t.mock.timers.tick(2_000);
  await f.waitForRevokedController('kicked-during-drain');
  assert(observedPatches.length >= 1);
  assert(observedPatches.every(p => p.remoteControlEnabled === true && p.remoteDesktopEnabled === true));
  assert.deepEqual(f.daemon.getSettings(), {
    remoteControlEnabled: true,
    remoteDesktopEnabled: true,
    revokedControllers: ['kicked-phone', 'kicked-during-drain'],
  });

  await diskSettings.updateDeviceLinkSetting('remoteDesktopEnabled', () => false);
  t.mock.timers.tick(2_000);
  await f.waitForSettings(s => s.remoteDesktopEnabled === false);
  assert.deepEqual(f.daemon.getSettings(), {
    remoteControlEnabled: true,
    remoteDesktopEnabled: false,
    revokedControllers: ['kicked-phone', 'kicked-during-drain'],
  });
  await diskSettings.updateDeviceLinkSetting('remoteDesktopEnabled', () => true);
  t.mock.timers.tick(2_000);
  await f.waitForSettings(s => s.remoteDesktopEnabled === true);

  authenticated = false;
  t.mock.timers.tick(2_000);
  await f.waitForSettings(s => s.remoteControlEnabled === false && s.remoteDesktopEnabled === false);
  assert.deepEqual(f.daemon.getSettings(), {
    remoteControlEnabled: false,
    remoteDesktopEnabled: false,
    revokedControllers: ['kicked-phone', 'kicked-during-drain'],
  });

  authenticated = true;
  t.mock.timers.tick(2_000);
  await f.waitForSettings(s => s.remoteControlEnabled === true && s.remoteDesktopEnabled === true);

  identityReady = false;
  t.mock.timers.tick(2_000);
  await f.waitForSettings(s => s.remoteControlEnabled === false && s.remoteDesktopEnabled === false);

  identityReady = true;
  t.mock.timers.tick(2_000);
  await f.waitForSettings(s => s.remoteControlEnabled === true && s.remoteDesktopEnabled === true);

  revocationInProgress = true;
  t.mock.timers.tick(2_000);
  await f.waitForSettings(s => s.remoteControlEnabled === false && s.remoteDesktopEnabled === false);

  bridgeAttached = false;
  releaseBoundary();
});
