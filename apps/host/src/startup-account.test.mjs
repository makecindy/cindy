import { resolveAccountUser as readHostAccountUser } from './auth/resolve-account-user.ts';
import { ACCOUNT_BOUNDARY_REFRESH_GRACE_MS, createAuthRefreshAbortControl, settleAuthRefreshFlightForBoundary } from './auth/refresh-shutdown.ts';
import { HostRefreshCommitError } from './auth/refresh.mjs';
import { createShutdownDrainRegistry } from './agent/shutdownDrainCore.ts';
import { createHostProfile } from './ipc-bindings/profile.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import ts from 'typescript';
import { AUTH_SESSION_KEY } from '../../desktop/src/main/authCredentialKeys.ts';
import { accessTokenRefreshDelayMs } from '../../desktop/src/main/authTokenClaims.ts';
import { createServer } from 'node:http';
import { AuthApiError, CindyAuthClient as RealAuthClient, parseAuthSessionRecord, serializeAuthSessionRecord } from '@cindy/auth-client';
import { HostRefreshDeferredError, HostSessionMissingError, refreshHostSession as realRefreshHostSession } from './auth/refresh.mjs';
import { AuthRefreshBackoff } from '../../desktop/src/main/authRefreshBackoff.ts';
import { isDefinitiveRefreshError } from '../../desktop/src/main/authRefreshError.ts';
import { HostCrossRegionPersonalAccountError } from './auth/region-policy.ts';
import { projectAdoptedSession } from './credentials/session.mjs';
import { OwnerDatabaseError } from '../../desktop/src/main/localDb/startupCore.ts';
import { createDesktopScanner, HostProfileInUseError, nodeProfileScanPorts } from './agent/profile-coexistence.ts';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { classifyHostStartFailure, HostAccountMismatchError, HostSignInRequiredError } from './start-failure.ts';
import { projectHostAuthState } from './auth-state.ts';
import { createHostServer } from './server.mjs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createSourceElectronTree } from './test-support/source-electron-tree.mjs';
import { lifoCleanup } from './test-support/cleanup.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { retainDbClient, waitForRetainedDbClient } from '../../desktop/src/main/localDb/client/pendingOperations.ts';
import { isPluginTaskAgentDeviceId } from '../../desktop/src/shared/pluginTasks.ts';
import { assertSavedRemotePluginTaskRouteUnchanged } from './agent/plugin-task-route.ts';
import { createMigrationProgress } from './assembly/migration-progress.ts';
import { isHostRuntimeLivenessOpen } from './auth/local-mode.ts';

const source = ts.createSourceFile('main.ts', readFileSync(new URL('./main.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
test('owner storage closes only after retained auxiliary usage has settled', async () => {
  const events = [];
  const client = { dispose: async () => { events.push('dispose'); } };
  const h = setup({
    openOwnerDatabase: async () => ({}),
    createDbClientForHandle: () => client,
    OwnerSessionStorage: class {},
    setCurrentDbClient() {},
    setHistoryWorkPageReader() {},
    ensureSessionFlagRegistryLoaded: async () => {},
    reconcileDeletedTaskViewState: async () => {},
    configureProvisionalSessions() { throw new Error('storage ready'); },
    clearCurrentDbClient: () => events.push('clear'),
    waitForRetainedDbClient,
  });
  await assert.rejects(h.start('account-b'), /storage ready/);
  const release = retainDbClient(client);
  const closing = h.close();
  try {
    await Promise.resolve();
    assert.deepEqual(events, ['clear']);
    events.push('usage-settled');
  } finally { release(); await closing; }
  assert.deepEqual(events, ['clear', 'usage-settled', 'dispose']);
});
const accountReadFunctions = ['readTrackedAccountUser', 'resolveAccountUser', 'adoptAuthenticatedAccount', 'adoptAccountRead'];
const functions = [];
function visit(node) {
  if (ts.isFunctionDeclaration(node) && ['openHostOwnerDatabase', 'ensureRuntime', ...accountReadFunctions].includes(node.name?.text)) {
    functions.push(node.getText(source).replaceAll('import.meta.url', "'file:///test/main.ts'"));
  } else if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'validateTaskConfig') {
    functions.push(`const validatePluginTaskConfig = ${node.initializer.getText(source)};`);
  } else ts.forEachChild(node, visit);
}
visit(source);
const compiled = ts.transpileModule(`
let activeOwner = null, runtimeLease = null, currentSessionToken = null, accountUser = null, currentDeviceId = null, remoteIdentityReady = false;
let closeStorage = null, sessionStorage = null, ownerDatabaseEpoch = 0;
let authClosed = false, authRefreshEpoch = 0;
let account = { authenticated: false, realm: 'global' };
const runtime = { owner: null };
${functions.join('\n')}
return { start: ensureRuntime, resolve: resolveAccountUser, token: () => currentSessionToken, account: () => account, runtime, lease: () => runtimeLease, close: () => closeStorage(), validatePluginTaskConfig };
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function testAccountReader(deps) {
  return options => readHostAccountUser(options, {
    CindyAuthClient: deps.CindyAuthClient, createCredentialStore: deps.createCredentialStore,
    refreshHostSession: deps.refreshHostSession, hostAccountVaultLock: deps.hostAccountVaultLock,
    machineId: () => deps.createRequire()('node-machine-id').machineIdSync,
  });
}

const maintenanceChecks = new Map();
function maintenanceCheckFor(ownerId) {
  if (!maintenanceChecks.has(ownerId)) maintenanceChecks.set(ownerId, async () => {});
  return maintenanceChecks.get(ownerId);
}

function setup(overrides = {}) {
  const opens = [];
  const steps = [];
  const deps = {
    waitForRetainedDbClient,
    resolveHostDataDir: () => 'isolated-test-profile',
    syncHostRemoteDaemonEdgeConfig: async () => {},
    refreshByokOwner: () => {},
    configureHostOwner: ({ ownerId }) => { steps.push(`owner:${ownerId}`); },
    observeSkillProjectionBoundary: (ownerId) => { steps.push(`boundary:${ownerId}`); return 'stable'; },
    startupSettled: false, shuttingDown: false, migrationProgress: createMigrationProgress(),
    authRefreshControl: createAuthRefreshAbortControl({ isClosed: () => false }),
    ownerBackgroundDrain: createShutdownDrainRegistry(),
    getActiveDataOwnerPushStamp: () => ({ ownerGeneration: 0 }), isAppSessionBoundaryPending: () => false,
    LOCAL_PROFILE_DATA_OWNER_ID: 'local-v1',
    isHostRuntimeLivenessOpen,
    getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: null, generation: 0 }),
    inputQueue: { isHeldForDesktop: () => false, profileHoldGeneration: () => 0 },
    hostGuestAdoption: { prepareCloudOwner: async () => ({ kind: 'proceed' }) },
    realpathSync: { native: (value) => value },
    acquireHostRuntimeLease: () => ({ held: true, release() {} }),
    profileOccupancy: { admission: null },
    maintenanceSupervision: {
      openDatabasePorts: (ownerId) => {
        steps.push(`maintenance-ports:${ownerId}`);
        return { checkMaintenance: maintenanceCheckFor(ownerId) };
      },
    },
    createDesktopScanner: () => async () => [], hostLog: { info() {} }, OwnerDatabaseError, HostProfileInUseError,
    imClaimPersistence: () => ({ recover() {} }),
    HostAccountMismatchError, HostSignInRequiredError,
    readAdoptedSessionState: async () => ({ authenticated: true, realm: 'global' }),
    openOwnerDatabase: async (args) => { opens.push(args); steps.push('open'); throw new Error('database opened'); },
    path: { join: (...parts) => parts.join('/') }, layout: { packaged: false, drizzleDir: 'desktop/drizzle', sqliteVecPath: 'desktop/vec0' }, process,
    resolveHostRegion: () => 'global', readAuthEndpoints: () => ({ authApiBaseUrl: 'https://example.invalid' }),
    createCredentialStore: async () => ({ read: () => null }), createRequire: () => () => ({ machineIdSync: () => 'test-device' }),
    CindyAuthClient: class {
      constructor(options) { this.fetch = options.fetch; }
      async getMe() {
        await this.fetch('https://example.invalid/api/me', { method: 'GET' });
        return { membership: { id: 'account-b' } };
      }
    },
    refreshHostSession: async () => ({ sessionToken: 'synthetic-test-value' }),
    hostAccountVaultLock: () => task => task(),
    ACCOUNT_DEFAULT_MODEL: 'test-model', ACCOUNT_DEFAULT_EFFORT: 'medium',
    refreshAuthSession: async () => false,
    hostPackageRegion: () => 'global',
    hostAuthFetch: (_input, _init, beforeDispatch) => beforeDispatch(),
    hostProfile: createHostProfile({}),
    hostDeviceIdentity: {
      isAdoptedDesktopProfile: false,
      isAdoptedDesktopIdentityCurrent: () => false,
      assertAdoptedWritable() {},
      setResolvedDevice() {},
      clearRemoteIdentity() {},
      isRemoteIdentityReady: () => false,
      syncIfAdopted() {},
      resolveProfileDeviceId: () => 'test-device',
      resolveSessionDeviceId: () => 'test-device',
      activateAccountDevice: () => 'test-device',
      isAuthHeldByAdoptionLoss: () => false,
    },
    ...overrides,
  };
  deps.readHostAccountUser = testAccountReader(deps);
  const code = compiled.replaceAll('import.meta.url', "'file:///test/main.ts'");
  return { ...new Function(...Object.keys(deps), code)(...Object.values(deps)), opens, steps };
}

test('plugin task preference validation keeps legacy partial routes without reading the catalog', async () => {
  const { validatePluginTaskConfig } = setup({
    isPluginTaskAgentDeviceId,
    currentGateway: () => null,
    listProviders: () => assert.fail('a partial model preference must not query providers'),
    getPluginHarnessRegistry: () => assert.fail('a partial ACP preference must not query engines'),
  });
  for (const legacy of [
    { effort: 'low' },
    { fastMode: false },
    { agentKind: 'codex', providerId: 'openai' },
    { model: 'gpt-5', providerId: 'openai' },
    { agentKind: 'acp', model: 'saved-model' },
  ]) {
    const updated = { ...legacy, permissionMode: 'auto', workingDir: '/workspace' };
    await validatePluginTaskConfig(updated);
    assert.deepEqual(updated, { ...legacy, permissionMode: 'auto', workingDir: '/workspace' });
  }
});

test('plugin task preference validation still admits explicit local choices and guards saved remote routes', async () => {
  const { validatePluginTaskConfig } = setup({
    isPluginTaskAgentDeviceId,
    assertSavedRemotePluginTaskRouteUnchanged,
    currentGateway: () => null,
    listProviders: async () => ({ providers: [] }),
    agentGraph: null,
    buildLocalProviderRoutingContext: () => ({}),
    resolveSessionExecutionSelection: () => { throw new Error('local model unavailable'); },
    getPluginHarnessRegistry: () => ({ list: () => [] }),
    pluginEngineModelsOf: () => [],
    pluginEngineSettingsOf: () => ({}),
    readModelDisableOverrides: () => ({}),
    admitPluginEngineSession: () => { throw new Error('plugin engine unavailable'); },
  });
  const local = { agentKind: 'codex', model: 'gpt-5' };
  await assert.rejects(validatePluginTaskConfig(local), /local model unavailable/);
  await assert.rejects(validatePluginTaskConfig({ agentKind: 'acp', providerId: 'acp-plugin:engine' }), /plugin engine unavailable/);
  const savedRemote = { ...local, providerId: 'openai', agentDeviceId: 'device-b' };
  await validatePluginTaskConfig({ ...savedRemote, permissionMode: 'auto' }, savedRemote);
  await assert.rejects(validatePluginTaskConfig(savedRemote), /远程运行位置校验暂不可用/);
  await assert.rejects(validatePluginTaskConfig({ ...savedRemote, model: 'other-model' }, savedRemote), /远程运行位置校验暂不可用/);
});

test('startup rejects a different signed-in owner before opening storage', async () => {
  const h = setup();
  await assert.rejects(h.start('account-a'), /does not match/);
  assert.deepEqual(h.opens, []);
  assert.equal(h.token(), null);
});

test('matching owner authentication proceeds to its own database', async () => {
  const admission = { profile: 'isolated-test-profile', assertCurrent() {}, release() {} };
  const h = setup({ profileOccupancy: { admission } });
  await assert.rejects(h.start('account-b'), /database opened/);
  assert.equal(h.opens.length, 1);
  assert.equal(h.opens[0].ownerId, 'account-b');
  assert.equal(h.opens[0].admission, admission);
  assert.equal(h.opens[0].checkMaintenance, maintenanceCheckFor('account-b'));
  assert.deepEqual(h.steps, ['owner:account-b', 'boundary:account-b', 'maintenance-ports:account-b', 'open']);
});

test('an explicit owner cannot open private data without a verified login', async () => {
  const h = setup({ readAdoptedSessionState: async () => ({ authenticated: false, realm: 'global' }) });
  await assert.rejects(h.start('account-b'), /Sign in/);
  assert.deepEqual(h.opens, []);
  assert.equal(h.token(), null);
});

async function adoptStoredSession(packageRegion, sessionRealm, kind) {
  const hits = [];
  const servers = {};
  const memberId = `fixture-${sessionRealm}-member`;
  for (const region of ['cn', 'global']) {
    const server = createServer((request, response) => {
      hits.push(`${region} ${request.url}`);
      const membership = { id: memberId, kind, role: 'owner', displayName: 'Fixture', email: null,
        orgId: kind === 'org' ? 'fixture-org' : null, orgName: kind === 'org' ? 'Fixture Org' : null };
      const json = (value) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (request.url === '/api/auth/refresh') return json({ accessToken: 'fixture-access-value', refreshToken: `fixture-rotated-${region}`, membership });
      if (request.url === '/api/me') return json({ membership, passportId: 'fixture-passport', identities: [membership] });
      return response.writeHead(404).end('{}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers[region] = { server, url: `http://127.0.0.1:${server.address().port}` };
  }
  const records = new Map([[AUTH_SESSION_KEY, serializeAuthSessionRecord(sessionRealm, 'fixture-desktop-refresh')]]);
  const store = { read: (key) => records.get(key) ?? null, write: (key, value) => records.set(key, value) };
  const h = setup({
    createCredentialStore: async () => store,
    readAdoptedSessionState: async () => projectAdoptedSession(store),
    readAuthEndpoints: (realm) => ({ authApiBaseUrl: servers[realm].url }),
    CindyAuthClient: RealAuthClient, refreshHostSession: realRefreshHostSession,
    hostAuthFetch: (input, init, beforeDispatch) => { beforeDispatch?.(); return fetch(input, init); },
    hostPackageRegion: () => packageRegion,
  });
  const close = () => Promise.all(Object.values(servers).map(({ server }) => new Promise((resolve) => server.close(resolve))));
  return { h, hits, memberId, stored: () => parseAuthSessionRecord(records.get(AUTH_SESSION_KEY)), close };
}

test('an adopted cross-region personal session stays signed out; an organization session is used', async () => {
  for (const [packageRegion, sessionRealm, kind, adopted] of [
    ['global', 'cn', 'personal', false],
    ['cn', 'global', 'personal', false],
    ['global', 'cn', 'org', true],
    ['cn', 'global', 'org', true],
    ['global', 'global', 'personal', true],
  ]) {
    const label = `package ${packageRegion}, stored ${sessionRealm} ${kind}`;
    const run = await adoptStoredSession(packageRegion, sessionRealm, kind);
    try {
      if (adopted) {
        await assert.rejects(run.h.start(run.memberId), /database opened/, label);
        assert.equal(run.h.opens[0]?.ownerId, run.memberId, label);
        assert.equal(run.h.token(), 'fixture-access-value', label);
        assert.equal(run.h.account().realm, sessionRealm, label);
      } else {
        await assert.rejects(run.h.start(run.memberId), (error) => error.code === 'HOST_CROSS_REGION_PERSONAL_ACCOUNT', label);
        assert.deepEqual(run.h.opens, [], `${label}: no account database is opened`);
        assert.equal(run.h.token(), null, `${label}: the session is not adopted`);
        assert.deepEqual(run.h.account(), { authenticated: false, realm: null }, label);
      }
      assert.deepEqual([run.stored()?.realm, run.stored()?.refreshToken], [sessionRealm, `fixture-rotated-${sessionRealm}`], label);
      assert.ok(run.hits.length > 0 && run.hits.every((hit) => hit.startsWith(`${sessionRealm} `)), label);
    } finally {
      await run.close();
    }
  }
});

test('a desktop that opens the profile refuses the start: lease released, blocked, nothing read or opened', async t => {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-coexistence-start-'));
  const child = spawn(
    process.execPath,
    ['-e', 'process.stdin.resume(); process.stdin.once("end", () => process.exit(0)); setTimeout(() => process.exit(0), 60_000);'],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  await once(child, 'spawn');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    rmSync(profile, { recursive: true, force: true });
  });
  mkdirSync(path.join(profile, '.dev-instances'));
  const record = { schemaVersion: 1, pid: child.pid, startedAtMs: Date.now(), userDataDir: profile, state: 'ready', passive: false };
  const recordFile = path.join(profile, '.dev-instances', `${child.pid}.json`);
  writeFileSync(recordFile, JSON.stringify(record));
  let released = 0;
  let reads = 0;
  const ports = {
    resolveHostDataDir: () => profile, createDesktopScanner,
    acquireHostRuntimeLease: () => ({ held: true, release() { released += 1; } }),
    readAdoptedSessionState: async () => { reads += 1; return { authenticated: true, realm: 'global' }; },
  };
  const refused = setup(ports);
  await assert.rejects(refused.start('account-b'),
    error => error instanceof HostProfileInUseError && error.code === 'HOST_PROFILE_IN_USE_BY_DESKTOP' && error.message.includes(`pid ${child.pid}`));
  assert.equal(released, 1, 'the runtime lease is released');
  assert.equal(refused.lease(), null);
  assert.equal(reads, 0, 'no account read');
  assert.deepEqual(refused.opens, [], 'no database opened');
  assert.equal(refused.runtime.state, 'blocked');
  assert.deepEqual(refused.runtime.coexistence, { state: 'desktop-running', desktops: [child.pid] });

  writeFileSync(recordFile, JSON.stringify({ ...record, runtime: 'client' }));
  const allowed = setup(ports);
  await assert.rejects(allowed.start('account-b'), /database opened/);
  assert.equal(allowed.opens.length, 1);
});

function uncertainDesktopStart(t, betweenRounds, duringLookup) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'host-startup-identity-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const registry = path.join(profile, '.dev-instances');
  mkdirSync(registry);
  const alive = new Set([41]);
  const identities = new Map();
  const write = pid => writeFileSync(path.join(registry, `${pid}.json`), JSON.stringify({ pid, startedAtMs: 1000, userDataDir: profile }));
  write(41);
  const waits = [], queries = [], rounds = [];
  let elapsed = 0, releases = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const advance = ms => { elapsed += ms; t.mock.timers.tick(ms); };
  const fixture = { alive, identities, write, registry, advance };
  const clock = { now: () => elapsed, sleep: async ms => {
    waits.push(ms); advance(ms);
    betweenRounds?.(fixture);
  } };
  const ports = { ...nodeProfileScanPorts, selfPid: () => 99, isPidAlive: pid => alive.has(pid),
    readProcessIdentities: async pids => {
      queries.push([...pids]);
      duringLookup?.(fixture, queries.length);
      return new Map(identities);
    } };
  const h = setup({ resolveHostDataDir: () => profile, createDesktopScanner: dir => createDesktopScanner(dir, ports, clock),
    acquireHostRuntimeLease: () => ({ held: true, release() { releases++; } }),
    hostLog: { info: (_message, fields) => rounds.push(fields) } });
  return { h, waits, queries, rounds, releases: () => releases };
}

test('startup rechecks unknown identity and opens when the process has ended', async t => {
  const f = uncertainDesktopStart(t, ({ alive }) => alive.delete(41));
  await assert.rejects(f.h.start('account-b'), /database opened/);
  assert.equal(f.h.opens.length, 1);
  assert.deepEqual(f.waits, [500]);
  assert.equal(f.releases(), 0);
});

test('startup stops rechecking as soon as a desktop identity is confirmed', async t => {
  const f = uncertainDesktopStart(t, ({ identities }) => identities.set(41, { startedAtMs: 1000, command: 'Cindy' }));
  await assert.rejects(f.h.start('account-b'), { code: 'HOST_PROFILE_IN_USE_BY_DESKTOP' });
  assert.deepEqual(f.queries, [[41], [41]]);
  assert.deepEqual(f.waits, [500]);
  assert.deepEqual(f.h.opens, []);
  assert.equal(f.releases(), 1);
});

test('startup exhausts four unknown identities and releases the lease', async t => {
  const f = uncertainDesktopStart(t);
  await assert.rejects(f.h.start('account-b'), { code: 'HOST_PROFILE_IN_USE_BY_DESKTOP' });
  assert.deepEqual(f.queries, [[41], [41], [41], [41]]);
  assert.deepEqual(f.waits, [500, 1000, 2000]);
  assert.equal(f.releases(), 1);
  assert.equal(f.h.lease(), null);
  assert.deepEqual(f.h.opens, []);
  assert.deepEqual(f.rounds.map(r => r.result), Array(4).fill('unknown'));
});

test('startup refuses a new desktop registration between identity checks', async t => {
  const f = uncertainDesktopStart(t, ({ alive, write }) => { alive.delete(41); alive.add(42); write(42); });
  await assert.rejects(f.h.start('account-b'), { code: 'HOST_PROFILE_IN_USE_BY_DESKTOP' });
  assert.deepEqual(f.queries, [[41], [42]]);
  assert.deepEqual(f.waits, [500]);
  assert.deepEqual(f.h.runtime.coexistence.desktops, [42]);
  assert.deepEqual(f.h.opens, []);
});

test('startup keeps a vanished record blocked until the OS proves PID reuse', async t => {
  let count = 0;
  const f = uncertainDesktopStart(t, ({ registry, identities }) => {
    if (++count === 1) rmSync(path.join(registry, '41.json'));
    else identities.set(41, { startedAtMs: 60_000, command: 'unrelated program' });
  });
  await assert.rejects(f.h.start('account-b'), /database opened/);
  assert.deepEqual(f.waits, [500, 1000]);
  assert.equal(f.h.opens.length, 1);
});

test('startup retains an unidentified PID if the record disappears during the first lookup', async t => {
  const f = uncertainDesktopStart(t, undefined, ({ registry }) => rmSync(path.join(registry, '41.json'), { force: true }));
  await assert.rejects(f.h.start('account-b'), { code: 'HOST_PROFILE_IN_USE_BY_DESKTOP' });
  assert.equal(f.queries.length, 4);
  assert.deepEqual(f.h.opens, []);
  assert.equal(f.releases(), 1);
});

test('startup refuses without another lookup when a delayed wake exhausts the time budget', async t => {
  const f = uncertainDesktopStart(t, ({ advance }) => advance(10_000));
  await assert.rejects(f.h.start('account-b'), { code: 'HOST_PROFILE_IN_USE_BY_DESKTOP' });
  assert.deepEqual(f.queries, [[41]]);
  assert.deepEqual(f.rounds.map(r => r.result), ['unknown', 'deadline']);
  assert.equal(f.releases(), 1);
});

test('startup opens after a slow first scan finds no desktop', async t => {
  const f = uncertainDesktopStart(t, undefined, ({ advance, alive }) => {
    advance(12_000);
    alive.delete(41);
  });
  await assert.rejects(f.h.start('account-b'), /database opened/);
  assert.equal(f.h.opens.length, 1);
  assert.deepEqual(f.waits, []);
});

test('startup reports the live desktop found by a slow first scan', async t => {
  const f = uncertainDesktopStart(t, undefined, ({ advance, identities }) => {
    advance(12_000);
    identities.set(41, { startedAtMs: 1000, command: 'Cindy' });
  });
  await assert.rejects(f.h.start('account-b'), { code: 'HOST_PROFILE_IN_USE_BY_DESKTOP' });
  assert.deepEqual(f.h.runtime.coexistence.desktops, [41]);
  assert.equal(f.releases(), 1);
  assert.deepEqual(f.h.opens, []);
  assert.deepEqual(f.waits, []);
});

test('startup opens when a slow retry finds the process has ended', async t => {
  const f = uncertainDesktopStart(t, undefined, ({ advance, alive }, round) => {
    if (round === 2) {
      advance(12_000);
      alive.delete(41);
    }
  });
  await assert.rejects(f.h.start('account-b'), /database opened/);
  assert.equal(f.h.opens.length, 1);
  assert.deepEqual(f.waits, [500]);
});

test('startup refuses an unknown identity before sleeping past the retry budget', async t => {
  const f = uncertainDesktopStart(t, undefined, ({ advance }) => advance(9_800));
  await assert.rejects(f.h.start('account-b'), { code: 'HOST_PROFILE_IN_USE_BY_DESKTOP' });
  assert.deepEqual(f.waits, []);
  assert.deepEqual(f.h.runtime.coexistence.desktops, [41]);
  assert.equal(f.releases(), 1);
});

const renewalSource = ['refreshAuthSession', 'clearAuthRefreshTimer', 'scheduleAuthRefresh', 'deferAuthRefresh',
  'armAuthRefreshTimer', 'performAuthRefresh', 'endAuthRefreshes', ...accountReadFunctions];
const renewalConstants = ['MAX_TIMER_DELAY_MS', 'DUE_ACCESS_TOKEN_RENEWAL_DELAY_MS'];
const renewalParts = [];
(function visitRenewal(node) {
  if (ts.isFunctionDeclaration(node) && renewalSource.includes(node.name?.text)) renewalParts.push(node.getText(source));
  else if (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => renewalConstants.includes(d.name.getText(source))))
    renewalParts.push(node.getText(source));
  else ts.forEachChild(node, visitRenewal);
})(source);
if (renewalParts.length !== renewalSource.length + renewalConstants.length) throw new Error('a renewal function is missing from main.ts');
const renewalCompiled = ts.transpileModule(`
let currentSessionToken = null, accountUser = null, currentDeviceId = null, remoteIdentityReady = false;
let account = { authenticated: true, realm: 'global' };
const runtime = { owner: null };
let refreshTimer = null, authClosed = false, authRefreshFlight = null, authRefreshEpoch = 0;
const authRefreshBackoff = new AuthRefreshBackoff(() => Date.now(), () => 0);
${renewalParts.join('\n').replaceAll('import.meta.url', "'file:///test/main.ts'")}
return { refresh: refreshAuthSession, schedule: scheduleAuthRefresh, end: endAuthRefreshes, adopt: (token) => { currentSessionToken = token; },
  token: () => currentSessionToken, timer: () => refreshTimer };
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const fakeJwt = (payload) => ['{"alg":"none"}', JSON.stringify(payload), 'sig'].map((part, i) => (i < 2 ? Buffer.from(part).toString('base64url') : part)).join('.');

function renewalHarness(t, server) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const records = new Map([[AUTH_SESSION_KEY, serializeAuthSessionRecord('global', server.current())]]);
  const store = { read: (key) => records.get(key) ?? null, write: (key, value) => records.set(key, value) };
  const invalidated = [];
  const deps = {
    waitForRetainedDbClient,
    shuttingDown: false,
    ACCOUNT_BOUNDARY_REFRESH_GRACE_MS,
    settleAuthRefreshFlightForBoundary,
    HostRefreshCommitError,
    authRefreshControl: createAuthRefreshAbortControl({ isClosed: () => false }),
    syncHostRemoteDaemonEdgeConfig: async () => {},
    refreshByokOwner: () => {},
    resolveHostDataDir: () => 'isolated-test-profile', resolveHostRegion: () => 'global', hostPackageRegion: () => 'global',
    readAuthEndpoints: () => ({ authApiBaseUrl: 'https://example.invalid' }),
    hostAuthFetch: (_input, _init, beforeDispatch) => beforeDispatch(),
    hostProfile: createHostProfile({}),
    hostDeviceIdentity: {
      isAdoptedDesktopProfile: false,
      isAdoptedDesktopIdentityCurrent: () => false,
      assertAdoptedWritable() {},
      setResolvedDevice() {},
      clearRemoteIdentity() {},
      isRemoteIdentityReady: () => false,
      syncIfAdopted() {},
      resolveProfileDeviceId: () => 'test-device',
      resolveSessionDeviceId: () => 'test-device',
      activateAccountDevice: () => 'test-device',
      isAuthHeldByAdoptionLoss: () => false,
    },
    createCredentialStore: async () => store, createRequire: () => () => ({ machineIdSync: () => 'test-device' }),
    CindyAuthClient: class {
      constructor(options) { this.fetch = options.fetch; }
      refresh(token) { return server.refresh(token); }
      async getMe() {
        await this.fetch('https://example.invalid/api/me', { method: 'GET' });
        return { membership: server.membership, passportId: 'passport-a' };
      }
    },
    refreshHostSession: realRefreshHostSession, hostAccountVaultLock: () => task => task(),
    AuthRefreshBackoff, accessTokenRefreshDelayMs, isDefinitiveRefreshError, HostSessionMissingError, HostRefreshDeferredError,
    HostCrossRegionPersonalAccountError,
    getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: null, generation: 0 }),
    eventHub: { publish() {} }, projectAuthState: () => ({}),
    invalidateHostSession: async (reason) => { invalidated.push(reason); },
  };
  deps.readHostAccountUser = testAccountReader(deps);
  const h = new Function(...Object.keys(deps), renewalCompiled)(...Object.values(deps));
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  return { ...h, invalidated, settle, stored: () => parseAuthSessionRecord(records.get(AUTH_SESSION_KEY))?.refreshToken };
}

function renewalServer() {
  let current = 'fixture-r0';
  let next = 0;
  let failure = null;
  const requests = [];
  return {
    requests, membership: { id: 'member-a', kind: 'personal', role: 'owner', displayName: 'Fixture', email: null, orgId: null, orgName: null },
    current: () => current,
    fail(error) { failure = error; },
    async refresh(token) {
      requests.push(Date.now());
      if (failure) throw failure;
      if (token !== current) throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'rotated');
      current = `fixture-r${++next}`;
      return { accessToken: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }), refreshToken: current, membership: this.membership };
    },
  };
}

test('the next renewal is armed at the access token\'s exp minus 300 s and goes through the one renewal', async (t) => {
  const server = renewalServer();
  const h = renewalHarness(t, server);
  const start = Date.now();
  h.adopt(fakeJwt({ exp: Math.floor(start / 1000) + 3600 }));
  h.schedule();
  t.mock.timers.tick(3300_000 - 1);
  await h.settle();
  assert.equal(server.requests.length, 0, 'not before exp - 300 s');
  t.mock.timers.tick(1);
  await h.settle();
  assert.deepEqual(server.requests, [start + 3300_000]);
  assert.equal(h.stored(), 'fixture-r1');
  t.mock.timers.tick(3300_000);
  await h.settle();
  assert.deepEqual(server.requests, [start + 3300_000, start + 6600_000]);
  await Promise.all([h.refresh(), h.refresh(), h.refresh()]);
  assert.equal(server.requests.length, 3);
});

test('a token without a numeric exp arms no renewal; the server API\'s 401 still renews', async (t) => {
  const server = renewalServer();
  const h = renewalHarness(t, server);
  h.adopt(fakeJwt({ sub: 'member-a' }));
  h.schedule();
  assert.equal(h.timer(), null, 'nothing is armed');
  t.mock.timers.tick(24 * 3600_000);
  await h.settle();
  assert.equal(server.requests.length, 0);
  assert.equal(await h.refresh({ serverRejectedToken: true }), true, 'the 401 retry renews');
  assert.equal(server.requests.length, 1);
  assert.ok(h.timer(), 'the renewed token has an exp and arms the next renewal');
});

test('a renewal failing for now retries with the desktop\'s backoff; a definitive one ends the session and arms nothing', async (t) => {
  const server = renewalServer();
  const h = renewalHarness(t, server);
  server.fail(new AuthApiError('NETWORK_ERROR', 0, 'offline'));
  assert.equal(await h.refresh(), false);
  assert.ok(h.timer(), 'a retry is armed');
  assert.equal(await h.refresh(), false, 'a caller during the wait gets false');
  assert.equal(server.requests.length, 1, 'and sends nothing');
  t.mock.timers.tick(60_000);
  await h.settle();
  assert.equal(server.requests.length, 2, 'retried after the first backoff step (1 minute here)');
  assert.equal(await h.refresh({ serverRejectedToken: true }), false, 'the network is still down');
  assert.equal(server.requests.length, 3, 'the 401 evidence sent one attempt at once');
  assert.equal(await h.refresh(), false, 'without new evidence, the wait holds');
  assert.equal(server.requests.length, 3);
  server.fail(null);
  t.mock.timers.tick(120_000);
  await h.settle();
  assert.equal(server.requests.length, 4, 'the second step is 2 minutes');
  assert.equal(h.stored(), 'fixture-r1');
  assert.deepEqual(h.invalidated, []);

  server.fail(new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'revoked'));
  const pending = h.refresh();
  for (const step of [250, 1000]) { await h.settle(); t.mock.timers.tick(step); }
  assert.equal(await pending, false);
  assert.deepEqual(h.invalidated, ['account-unavailable']);
  assert.equal(h.timer(), null, 'nothing is armed after a definitive failure');
});

const SENTINEL = 'sentinel-detail-/Users/someone/pid-4242';
const TOKEN = 'start-failure-test-token';

async function authStateAfter(t, error) {
  const unavailable = classifyHostStartFailure(error);
  const server = createHostServer({
    token: TOKEN,
    probe: () => ({ status: 'ok' }),
    me: () => ({ authenticated: false }),
    getAuthState: () => projectHostAuthState({ account: { authenticated: false, realm: 'global' }, accountUser: null,
      owner: null, generation: 1, deviceId: null, unavailable }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = httpRequest(`http://127.0.0.1:${port}/api/auth/state`,
      { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } }, response => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, text, body: JSON.parse(text) }));
      });
    req.on('error', reject);
    req.end('{}');
  });
}

const failedStart = (overrides, owner = 'account-b') => setup(overrides).start(owner).then(() => null, error => error);

for (const [reason, start, cause] of [
  ['HOST_ACCOUNT_MISMATCH', () => failedStart({}, 'account-a')],
  ['HOST_PROFILE_IN_USE_BY_DESKTOP', () => failedStart({ createDesktopScanner: () => async () => [4242] })],
  ['HOST_DATABASE_LOCKED', () => failedStart({ acquireHostRuntimeLease: () => ({ held: false, reason: SENTINEL }) })],
  ['HOST_DATABASE_UNAVAILABLE', () => failedStart({ openOwnerDatabase: async () => { throw new OwnerDatabaseError('MIGRATE_FAILED', SENTINEL); } })],
  ['HOST_SIGN_IN_SERVICE_UNREACHABLE', () => failedStart({ refreshHostSession: async () => {
    throw new HostRefreshDeferredError(`the renewal failed for now: ${SENTINEL}`, { networkFailure: true });
  } })],
  ['HOST_SIGN_IN_SERVICE_UNREACHABLE', () => failedStart({
    CindyAuthClient: class { async getMe() { throw new AuthApiError('NETWORK_ERROR', 0, SENTINEL); } },
  })],
  ['HOST_START_FAILED', () => failedStart({ refreshHostSession: async () => {
    throw new HostRefreshDeferredError('the network of the vault lock is busy', { networkFailure: false });
  } })],
  ['HOST_START_FAILED', () => failedStart({ openOwnerDatabase: async () => { throw new Error(SENTINEL); } })],
  ...[429, 502, 503, 504, 520, 521, 522, 523, 524].flatMap(status => [
    ['HOST_SIGN_IN_SERVICE_UNREACHABLE', () => failedStart({ refreshHostSession: async () => {
      throw new HostRefreshDeferredError(`the renewal failed for now: ${SENTINEL}`, { status });
    } }), `the renewal gets ${status}`],
    ['HOST_SIGN_IN_SERVICE_UNREACHABLE', () => failedStart({
      CindyAuthClient: class { async getMe() { throw new AuthApiError('INVALID_RESPONSE', status, SENTINEL); } },
    }), `the account read gets ${status}`],
  ]),
  ...[400, 403, 404, 500, 501].flatMap(status => [
    ['HOST_START_FAILED', () => failedStart({ refreshHostSession: async () => {
      throw new HostRefreshDeferredError(`the renewal failed for now: ${SENTINEL}`, { status });
    } }), `the renewal gets ${status}`],
    ['HOST_START_FAILED', () => failedStart({
      CindyAuthClient: class { async getMe() { throw new AuthApiError('AUTH_REQUEST_FAILED', status, SENTINEL); } },
    }), `the account read gets ${status}`],
  ]),
  ['HOST_START_FAILED', () => failedStart({ refreshHostSession: async () => {
    throw new AuthApiError('CREDENTIAL_STORE_UNAVAILABLE', 503, SENTINEL);
  } }), 'this computer cannot read its saved sign-in'],
]) {
  test(`a start that fails as ${reason}${cause ? ` (${cause})` : ''} tells the windows that code and nothing of its text`, async t => {
    const error = await start();
    assert.ok(error, 'the start failed');
    const response = await authStateAfter(t, error);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.hostUnavailable, { reason });
    assert.equal(response.body.authenticated, false);
    assert.ok(!response.text.includes(SENTINEL), 'no error text in /api/auth/state');
  });
}

for (const [name, start] of [
  ['no saved session', () => failedStart({ readAdoptedSessionState: async () => ({ authenticated: false, realm: 'global' }) })],
  ['the saved session is gone', () => failedStart({ refreshHostSession: async () => { throw new HostSessionMissingError(); } })],
  ['the server rejected the session with a gateway status', () => failedStart({ refreshHostSession: async () => {
    throw new AuthApiError('INVALID_REFRESH_TOKEN', 503, SENTINEL);
  } })],
  ['the server rejected the session', () => failedStart({ refreshHostSession: async () => {
    throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, SENTINEL);
  } })],
  ['a personal account of another region', () => failedStart({ hostPackageRegion: () => 'cn',
    CindyAuthClient: class { async getMe() { return { membership: { id: 'account-b', kind: 'personal' } }; } } })],
]) {
  test(`an ordinary signed-out start (${name}) carries no start-failure reason`, async t => {
    const error = await start();
    assert.ok(error, 'the start ended signed out');
    const response = await authStateAfter(t, error);
    assert.equal('hostUnavailable' in response.body, false);
    assert.equal(response.body.mode, 'signed-out');
  });
}

function isolatedServeEnv(root, bin, set) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(XDT_|CINDY_)/i.test(key) || /^NODE_(OPTIONS|PATH)$/i.test(key)) continue;
    env[key] = value;
  }
  const put = (key, value) => {
    for (const existing of Object.keys(env)) if (existing.toUpperCase() === key.toUpperCase()) delete env[existing];
    env[key] = value;
  };
  const dir = (name) => { const full = path.join(root, name); mkdirSync(full, { recursive: true }); return full; };
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  put('PATH', `${bin}${path.delimiter}${process.env[pathKey] ?? ''}`);
  const home = dir('home');
  for (const key of ['HOME', 'USERPROFILE']) put(key, home);
  const temp = dir('temp');
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) put(key, temp);
  put('APPDATA', dir('app-data'));
  put('LOCALAPPDATA', dir('local-app-data'));
  for (const [key, name] of [['XDG_CONFIG_HOME', 'xdg-config'], ['XDG_DATA_HOME', 'xdg-data'], ['XDG_CACHE_HOME', 'xdg-cache'],
    ['XDG_STATE_HOME', 'xdg-state']]) put(key, dir(name));
  for (const [key, value] of Object.entries(set)) put(key, value);
  return env;
}

const SOURCE_SERVE_ENDPOINT_TIMEOUT_MS = 90_000;

function serveTimeoutMessage(what, stderr) {
  const stderrTail = stderr.slice(-8192).trimEnd() || '(empty)';
  return `timed out waiting for ${what}\ncindy-host stderr tail:\n${stderrTail}`;
}

test('source proxy and power workers report unavailable without an Electron binary', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-workers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { host, electron } = createSourceElectronTree(root);
  const { createChromiumProxyHelper } = await import(pathToFileURL(path.join(host, 'src/chromium-proxy.ts')));
  const { preparePowerWorker } = await import(pathToFileURL(path.join(host, 'src/platform/assets.mjs')));
  const proxy = createChromiumProxyHelper({ profileDir: root });
  try {
    await proxy.warmUp();
    assert.equal(proxy.state(), 'unavailable');
    await assert.rejects(preparePowerWorker(), { message: 'PLATFORM_MONITOR_UNAVAILABLE' });
    assert.equal(existsSync(path.join(electron, 'entry-ran')), false);
  } finally { await proxy.close(); }
});

test('source serve keeps health responsive and refreshes an empty native profile without child processes', {
  skip: !['darwin', 'win32'].includes(process.platform) && 'Linux uses Secret Service instead of Electron',
  timeout: 120_000,
}, async t => {
  t = lifoCleanup(t);
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-no-electron-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { host, electron } = createSourceElectronTree(root);
  const profile = path.join(root, 'profile');
  const launches = path.join(root, 'child-launches');
  writeFileSync(launches, '');
  const noTsxCacheBacklogAfterListening = { TSX_DISABLE_CACHE: '1' };
  const env = isolatedServeEnv(root, path.join(root, 'bin'), {
    CINDY_HOST_DATA_DIR: profile, CINDY_HOST_PORT: '0', XDT_DEVICE_ID_OVERRIDE: 'synthetic-host',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
    ...noTsxCacheBacklogAfterListening,
  });
  const preload = path.join(host, 'monitor.mjs');
  writeFileSync(path.join(host, 'warm.ts'), 'export const n: number = 1;');
  writeFileSync(preload, `
    import './warm.ts';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { appendFileSync } from 'node:fs';
    function unexpected(command) {
      appendFileSync(${JSON.stringify(launches)}, String(command?.file ?? command) + '\\n');
      throw new Error('unexpected child process');
    }
    cp.ChildProcess.prototype.spawn = unexpected;
    cp.spawnSync = cp.execSync = cp.execFileSync = unexpected;
    syncBuiltinESMExports();
  `);
  const serveStarted = performance.now();
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    '--import', './monitor.mjs', 'src/main.ts', 'serve'], { cwd: host, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const lines = createInterface({ input: child.stdout });
  let endpointTimer;
  const baseUrl = await new Promise((resolve, reject) => {
    endpointTimer = setTimeout(() => reject(new Error(serveTimeoutMessage('the endpoint', stderr))),
      SOURCE_SERVE_ENDPOINT_TIMEOUT_MS - (performance.now() - serveStarted));
    lines.on('line', line => {
      const match = /^cindy-host listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
      if (match) resolve(match[1]);
    });
    exited.then(() => reject(new Error('serve exited before listening: ' + stderr)), reject);
  }).finally(() => clearTimeout(endpointTimer));
  t.diagnostic(`Source serve spawn to endpoint: ${Math.ceil(performance.now() - serveStarted)} ms`);
  const headers = { authorization: 'Bearer ' + readFileSync(path.join(profile, 'host-api-token'), 'utf8').trim() };
  const start = performance.now();
  const deadline = AbortSignal.timeout(1000);
  const health = await fetch(baseUrl + '/health', { headers, signal: deadline }).catch(error => {
    if (deadline.aborted) assert.fail('First /health response exceeded its 1000 ms deadline');
    throw error;
  });
  assert.equal(health.status, 200);
  await health.json();
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1000, `/health took ${elapsed} ms`);
  t.diagnostic(`First /health response including its body: ${Math.ceil(elapsed)} ms`);
  const refresh = await fetch(baseUrl + '/api/auth/refresh', { method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(readFileSync(launches, 'utf8'), '');
  assert.equal(existsSync(path.join(electron, 'entry-ran')), false);
  assert.equal(refresh.status, 200);
  assert.equal((await refresh.json()).ok, false);
  const teardown = AbortSignal.timeout(5000);
  while (true) {
    const { runtime } = await (await fetch(baseUrl + '/health', { headers, signal: teardown })).json();
    if (runtime.detail?.startsWith('Sign-in expired')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
});

test('without proxy variables, no step of a takeover starts the proxy helper; a normal start does, after its checks', {
  skip: !['darwin', 'win32'].includes(process.platform) && 'the proxy helper runs on macOS and Windows only',
  timeout: 240_000,
}, async t => {
  t = lifoCleanup(t);
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-proxy-helper-order-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { host, electron } = createSourceElectronTree(root);
  mkdirSync(path.join(electron, 'dist'));
  writeFileSync(path.join(electron, 'dist', 'Electron.exe'), '');
  writeFileSync(path.join(electron, 'path.txt'), 'Electron.exe');
  const settings = path.join(root, 'system-proxy-settings');
  writeFileSync(settings, '<dictionary> {\n  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : http://127.0.0.1:9/proxy.pac\n}\n');
  writeFileSync(path.join(host, 'launches.mjs'), `
    import cp from 'node:child_process';
    import net from 'node:net';
    import { syncBuiltinESMExports } from 'node:module';
    import { appendFileSync } from 'node:fs';
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      const target = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (target?.path || ['localhost', '127.0.0.1', '::1'].includes(target?.host ?? 'localhost')) return connect.apply(this, args);
      process.nextTick(() => this.destroy(new Error('no outside connections in this test')));
      return this;
    };
    const start = cp.ChildProcess.prototype.spawn;
    function noted(command, args) {
      const line = [command?.file ?? command, ...(command?.args ?? args ?? [])].join(' ') + '\\n';
      appendFileSync(process.env.CINDY_HOST_TEST_LAUNCHES, line);
      process.stderr.write(line);
      if (command?.file?.endsWith('/scutil')) {
        return start.call(this, { ...command, file: '/bin/cat', args: ['cat', ${JSON.stringify(settings)}] });
      }
      throw new Error('no child process in this test');
    }
    cp.ChildProcess.prototype.spawn = noted;
    cp.spawnSync = cp.execSync = cp.execFileSync = noted;
    syncBuiltinESMExports();
  `);
  const start = (name, args) => {
    const launches = path.join(root, `${name}-launches`);
    const profile = path.join(root, name);
    writeFileSync(launches, '');
    const env = isolatedServeEnv(root, path.join(root, 'bin'), {
      CINDY_HOST_DATA_DIR: profile, CINDY_HOST_PORT: '0', XDT_DEVICE_ID_OVERRIDE: 'synthetic-host', CINDY_HOST_TEST_LAUNCHES: launches, TSX_DISABLE_CACHE: '1',
    });
    for (const key of Object.keys(env)) if (/_PROXY$/i.test(key)) delete env[key];
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', '--import', './launches.mjs',
      'src/main.ts', 'serve', ...args], { cwd: host, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    let output = '';
    const started = new Promise(resolve => {
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        if (output.includes('cindy-host listening on ') && output.includes('chromium-proxy-worker.cjs')) resolve();
      });
    });
    return { exited, started, output: () => output, profile, launches: () => readFileSync(launches, 'utf8') };
  };
  const refused = Object.fromEntries([['handover', '--handover-to-host'], ...['preflight', 'check', 'coordinate'].map(phase => [phase, `--managed-handover=${phase}`])]
    .map(([name, arg]) => [name, start(name, [arg])]));
  for (const [name, run] of Object.entries(refused)) {
    const [code] = await run.exited;
    assert.notEqual(code, 0, name);
    assert.doesNotMatch(run.launches(), /chromium-proxy-worker\.cjs|scutil/, `${name}: ${run.output()}`);
    assert.equal(existsSync(path.join(run.profile, 'proxy-helper')), false, name);
  }
  const normal = start('normal', []);
  await Promise.race([normal.started, normal.exited.then(() => assert.fail(normal.output()))]);
  assert.match(normal.launches(), /chromium-proxy-worker\.cjs/);
});

test('the serve child environment carries no XDT_ or CINDY_ variable of the terminal and no real directory', async t => {
  const planted = { XDT_OFFICIAL_SHARED_PROFILE: '/should/not/leak', CINDY_SOMETHING: 'leak', CINDY_HOST_DATA_DIR: '/should/not/leak' };
  const before = Object.fromEntries(Object.keys(planted).map(key => [key, process.env[key]]));
  Object.assign(process.env, planted);
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-serve-env-'));
  t.after(() => {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  });
  const env = isolatedServeEnv(root, path.join(root, 'bin'), { CINDY_HOST_DATA_DIR: path.join(root, 'profile') });
  const child = spawn(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  await once(child, 'exit');
  const seen = JSON.parse(out);
  const upper = Object.fromEntries(Object.entries(seen).map(([key, value]) => [key.toUpperCase(), value]));
  assert.deepEqual(Object.keys(upper).filter(key => /^(XDT_|CINDY_)/.test(key)), ['CINDY_HOST_DATA_DIR']);
  assert.equal(upper.CINDY_HOST_DATA_DIR, path.join(root, 'profile'));
  assert.ok(!out.includes('/should/not/leak'), 'no planted value reaches the child');
  for (const key of ['HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'XDG_CACHE_HOME', 'XDG_STATE_HOME']) {
    assert.ok(upper[key]?.startsWith(root), `${key} is inside the temporary directory`);
  }
  assert.ok(upper.PATH.startsWith(path.join(root, 'bin') + path.delimiter));
});

test('a refresh after a failed start keeps the start-failure reason (no saved session)', async t => {
  const { acquireHostRuntimeLease } = await import('./runtime-lock.ts');
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-start-reason-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'secret-tool'), `#!${['', 'bin', 'sh'].join('/')}\necho cindy-host-start-reason-test-secret\n`, { mode: 0o755 });
  const lease = acquireHostRuntimeLease(profile, 'owner-locked');
  assert.equal(lease.held, true);
  const hostDir = fileURLToPath(new URL('..', import.meta.url));
  const serveStarted = performance.now();
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', 'src/main.ts', 'serve'], {
    cwd: hostDir, stdio: ['ignore', 'ignore', 'pipe'],
    env: isolatedServeEnv(root, bin, { CINDY_HOST_DATA_DIR: profile, CINDY_HOST_APP_DATA_DIR: path.join(root, 'app-data'),
      CINDY_HOST_OWNER: 'owner-locked', CINDY_HOST_PORT: '0', XDT_DEVICE_ID_OVERRIDE: 'synthetic-host', CINDY_HOST_KEYRING_APPLICATION: 'cindy-host-start-reason-test',
      HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost', NODE_USE_ENV_PROXY: '1' }),
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
    lease.release();
    rmSync(root, { recursive: true, force: true });
  });
  const until = async (read, what, deadline = null) => {
    for (let i = 0; deadline === null ? i < 600 : performance.now() < deadline; i++) {
      if (child.exitCode !== null) assert.fail(`cindy-host exited (${child.exitCode}) while waiting for ${what}: ${stderr}`);
      const value = await read().catch(() => null);
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(serveTimeoutMessage(what, stderr));
  };
  const { baseUrl } = await until(async () => JSON.parse(readFileSync(path.join(profile, 'host-endpoint.json'), 'utf8')),
    'the endpoint', serveStarted + SOURCE_SERVE_ENDPOINT_TIMEOUT_MS);
  t.diagnostic(`Source serve spawn to endpoint: ${Math.ceil(performance.now() - serveStarted)} ms`);
  const token = readFileSync(path.join(profile, 'host-api-token'), 'utf8').trim();
  const call = async (method, pathname) => {
    const response = await fetch(`${baseUrl}${pathname}`, { method, headers: { authorization: `Bearer ${token}`,
      'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
    return { status: response.status, body: await response.json() };
  };
  await until(async () => (await call('POST', '/api/auth/state')).body.hostUnavailable, 'the start to fail');

  const refreshed = await call('POST', '/api/auth/refresh');
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.ok, false);
  await until(async () => /^Sign-in expired/.test((await call('GET', '/health')).body.runtime?.detail ?? ''), 'the session teardown');
  const state = await call('POST', '/api/auth/state');
  assert.deepEqual(state.body.hostUnavailable, { reason: 'HOST_DATABASE_LOCKED' });
  assert.equal(state.body.authenticated, false);
});
