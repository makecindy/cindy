import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { isDeepStrictEqual } from 'node:util';

import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostIpcBindings } from './index.ts';
import { createProviderSettingsQueues } from './provider-custom.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { flushMainLogSync, initLogger } from '../../../desktop/src/main/logger.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { writeModelContextLimit } from '../../../desktop/src/main/maker-host/model-context-limit-store.ts';
import { createHostDeferredCodexRestart } from '../agent/codex-deferred-restart.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { readProviderOrder, setProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.ts';
import { createCustomProvider, deleteCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import {
  readProviderConnectionIcons, readProviderPresentation, setProviderConnectionIcon, setProviderPresentation,
} from '../../../desktop/src/main/maker-host/provider-presentation-store.ts';
import { bindGeminiImageConnection, geminiImageConnectionId } from '../../../desktop/src/main/maker-host/gemini-image-connection.ts';
import { GEMINI_CHAT_ENDPOINT } from '../../../desktop/src/shared/geminiApiConnection.ts';
import { apiKeyPoolMembers, saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.ts';
import { accountProviderId, createSubscriptionProvider, placeSubscriptionAccount } from '../../../desktop/src/main/subscription-accounts/placement.ts';
import { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.ts';
import { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.ts';
import { createProviderGroupBindings } from '../../../desktop/src/main/provider-group/bindings.ts';
import { withProviderGroupMutation } from '../../../desktop/src/main/provider-group/managementScope.ts';
import { customProviderHeaderStorageKey, customProviderSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostReplyScopes } from '../assembly/manifest.ts';

delete process.env.XDT_OFFICIAL_SHARED_PROFILE;

const TEST_TIMEOUT_MS = 180_000;
const TOKEN = 'batch4g3b2-provider-custom-token';
const INSTANCE = 'host-batch4g3b2-provider-custom';
const OWNER = 'owner-batch4g3b2-a';
const OTHER_OWNER = 'owner-batch4g3b2-b';
const KEY_1 = 'fixture-provider-key-first';
const KEY_2 = 'fixture-provider-key-second';
const KEY_3 = 'fixture-provider-key-desktop';
const HEADER_1 = 'Bearer synthetic-header-one';
const HEADER_2 = 'Bearer synthetic-header-two';
const SECRETS = [KEY_1, KEY_2, KEY_3, HEADER_1, HEADER_2];
const NOT_WRITTEN = '[PRECONDITION_FAILED] credentials-not-written';

const LOG_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch4g3b2-logs-')));
initLogger({ logDir: LOG_DIR, level: 'debug', isPackaged: true, version: 'batch4g3b2-fixture' });
after(() => fs.rmSync(LOG_DIR, { recursive: true, force: true }));
const logText = () => {
  flushMainLogSync();
  return fs.readdirSync(LOG_DIR, { recursive: true })
    .map(name => path.join(LOG_DIR, String(name)))
    .filter(file => fs.statSync(file).isFile())
    .map(file => fs.readFileSync(file, 'utf8')).join('\n');
};

const connection = (overrides: object = {}) => ({
  id: 'fixture-a',
  name: 'Fixture A',
  auth: { method: 'apiKey' },
  runtimes: {
    codex: {
      baseUrl: 'https://provider.invalid/v1', wireProtocol: 'openai-responses',
      supportsImageGeneration: true,
      headers: { 'X-Fixture-Auth': HEADER_1 },
      models: [{ id: 'fixture-model', name: 'Fixture model', contextWindow: 8192, maxOutput: 1024 }],
    },
  },
  ...overrides,
});

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};

type FixtureState = {
  held: boolean; holdGeneration: number; gate: Promise<void> | null; onGate: (() => void) | null;
  onWrite: (() => void) | null; onAdmit: (() => void) | null; codexCalls: string[]; broadcasts: number;
  routeLog: Array<{ channel: string }>; writable: Array<() => unknown>;
};

async function createFixture(t: TestContext) {
  t = lifoCleanup(t);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch4g3b2-')));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profileDir, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: (async () => opened.db.close()) as never });
  setCurrentDbClient(client, OWNER);
  t.after(async () => {
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    await client.dispose().catch(() => undefined);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 7)),
  } as Parameters<typeof createCredentialStore>[0]);
  const state: FixtureState = {
    held: false, holdGeneration: 0, gate: null, onGate: null, onWrite: null, onAdmit: null,
    codexCalls: [], broadcasts: 0, routeLog: [], writable: [],
  };
  const config = createHostProviderConfig({
    profileDir, ownerId: OWNER, credentials,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => state.held,
    profileHoldGeneration: () => state.holdGeneration,
  });
  t.after(async () => { await config.close().catch(() => undefined); });

  opened.db.function('batch4g3b2_hook', () => { state.onWrite?.(); return 0; });
  const failNext = (operation: string, hook: () => void = () => {}, { fail = true, id = null }: { fail?: boolean; id?: string | null } = {}) => {
    state.onWrite = hook;
    const when = id === null ? '' : ` WHEN OLD.id = '${id}'`;
    opened.db.exec(`CREATE TRIGGER batch4g3b2_fail BEFORE ${operation} ON custom_providers${when} BEGIN
      SELECT batch4g3b2_hook();${fail ? ` SELECT RAISE(ABORT, 'injected ${operation} failure');` : ''} END;`);
    return () => { opened.db.exec('DROP TRIGGER IF EXISTS batch4g3b2_fail'); state.onWrite = null; };
  };
  const hold = () => { state.held = true; state.holdGeneration += 1; };

  const assertWritable = () => { state.onAdmit?.(); if (state.held) throw holdError('desktop-handover'); };
  const groups = createProviderGroupStore({ withAvailabilityPolicyMutation: (_providerId, run) => run() });
  const groupBindings = createProviderGroupBindings(groups);
  const remoteAccess = createRemoteProviderAccessStore({ withAvailabilityPolicyMutation: (_providerId, run) => run() });
  const deps = {
    providerCustom: {
      getConfig: () => config,
      codexHostChange: () => ({
        prepare: async () => {
          state.codexCalls.push('prepare');
          return {
            finalize: async () => { state.codexCalls.push('finalize'); },
            cancel: () => { state.codexCalls.push('cancel'); },
          };
        },
        listBusyLocalSessionIds: () => [],
      }),
      hasProviderGroup: (providerId: string) => groups.readProviderGroup(providerId) !== null,
      withProviderGroupMutation: (run: Parameters<typeof withProviderGroupMutation>[0], options?: Parameters<typeof withProviderGroupMutation>[1]) =>
        withProviderGroupMutation(run, options),
      pruneProviderGroupBindings: (providerId: string, guard: () => void) =>
        groupBindings.pruneProviderGroupBindings(providerId, null, undefined, { assertWritable: guard }),
      onProfileWritable: (listener: () => unknown) => { state.writable.push(listener); },
    },
    withAvailabilityPolicyMutation: async <T>(_providerId: string, run: () => T | Promise<T>) => {
      if (state.gate) { state.onGate?.(); await state.gate; }
      return run();
    },
    stageClearRemoteProviderAccess: (providerId: string) => remoteAccess.stageRemoteProviderAccessClear(providerId),
    broadcastProviderChanged: () => { state.broadcasts += 1; },
    broadcastReferenceModelPricingChanged: () => {},
    isOwnerCurrent: (ingress: { dataOwnerId: string | null; ownerGeneration: number }) => {
      const now = getActiveDataOwnerPushStamp();
      return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
    },
    isOwnerBoundaryPending: () => false,
    assertWritable,
    profileHoldGeneration: () => state.holdGeneration,
    skillhub: {
      getMaker: () => { throw new Error('Unused SkillHub route'); },
      getManagedSkillRoots: () => [], isOwnerCurrent: () => true,
      isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,
      fetch: () => async () => { throw new Error('Unused SkillHub route'); },
    },
  };
  const createRoute = () => {
    state.writable = [];
    const assembly = testAssemblyContext({
      profileDir, assertWritable, providerCustom: { ...deps, providerSettingsQueues: createProviderSettingsQueues() },
    });
    return createHostIpcRoute({
      instanceId: INSTANCE,
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => false,
      assertWritable,
      bindings: createHostIpcBindings(deps as never, assembly),
      captureReplyScope: createHostReplyScopes(assembly),
      log: (event: { channel: string }) => state.routeLog.push(event),
    });
  };
  let route = createRoute();
  let afterRoute: ((channel: string) => void) | null = null;
  const requests: string[] = [];
  const server = createHostServer({
    token: TOKEN, instanceId: INSTANCE,
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: {
      manifest: () => route.manifest(),
      handle: async (request: Parameters<typeof route.handle>[0]) => {
        requests.push(request.channel);
        const answered = await route.handle(request);
        afterRoute?.(request.channel);
        return answered;
      },
    },
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    token: TOKEN, instanceId: INSTANCE,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState: () => undefined,
  });

  const ownerKey = (logical: string) => 'owner_' + dataOwnerStorageKey(OWNER) + '_' + logical;
  const safeStorage = path.join(profileDir, 'safe-storage');
  const readSecret = (logical: string) => credentials.read(ownerKey(logical));
  return {
    state, config, credentials, failNext, profileDir, groups, hold, requests, remoteAccess,
    setAfterRoute(fn: typeof afterRoute) { afterRoute = fn; },
    replaceDb: () => setCurrentDbClient(client, OWNER),
    invoke: (channel: string, ...args: unknown[]): Promise<any> => proxy.invoke(findHostIpcEntry(channel)!, args),
    restart: () => { route = createRoute(); },
    async release() {
      state.held = false;
      state.holdGeneration += 1;
      await Promise.all(state.writable.map(listener => listener()));
    },
    holdAtAdmission(n: number) {
      let count = 0;
      state.onAdmit = () => { if (++count === n) { state.onAdmit = null; hold(); } };
      return () => { const reached = state.onAdmit === null; state.onAdmit = null; return reached; };
    },
    connection(id: string) {
      const row = opened.db.prepare('SELECT name FROM custom_providers WHERE id = ?').get(id) as { name: string } | undefined;
      const header = readSecret(customProviderHeaderStorageKey(id, 'codex'));
      return {
        row: row?.name ?? null,
        key: readSecret(customProviderSecretStorageKey(id, 'codex')),
        header: header === null ? null : JSON.parse(header)['X-Fixture-Auth'],
        order: readProviderOrder().includes(id),
        name: readProviderPresentation(id, { allowSideEffects: false }).name ?? null,
        icon: Object.hasOwn(readProviderConnectionIcons(), id),
      };
    },
    key: (agent = 'codex', id = 'fixture-a') => readSecret(customProviderSecretStorageKey(id, agent)),
    header: (agent = 'codex', id = 'fixture-a') => {
      const value = readSecret(customProviderHeaderStorageKey(id, agent));
      return value === null ? null : JSON.parse(value);
    },
    legacyHeaders(id: string) {
      opened.db.prepare('UPDATE custom_providers SET runtimes = ? WHERE id = ?').run(JSON.stringify(connection().runtimes), id);
      config.mutationSecrets.writeHeaders(id, 'codex', { 'X-Fixture-Auth': HEADER_2 });
    },
    stored(id: string) {
      return {
        row: opened.db.prepare('SELECT runtimes, updated_at FROM custom_providers WHERE id = ?').get(id) as { runtimes: string; updated_at: string } | undefined,
        slot: fs.existsSync(safeStorage) ? fs.readdirSync(safeStorage).filter(name => name.includes(`_${id}_`))
          .sort().map(name => [name, fs.readFileSync(path.join(safeStorage, name), 'utf8')]) : [],
        header: readSecret(customProviderHeaderStorageKey(id, 'codex')),
      };
    },
    rows: () => JSON.stringify(opened.db.prepare('SELECT id, name, runtimes, auth, updated_at FROM custom_providers ORDER BY id').all()),
    files: () => (fs.existsSync(safeStorage)
      ? fs.readdirSync(safeStorage).sort().map(name => [name, fs.readFileSync(path.join(safeStorage, name), 'utf8')])
      : []),
    holdAtGate() {
      const gate = deferred();
      const reached = deferred();
      state.gate = gate.promise;
      state.onGate = () => reached.resolve();
      return { reached: reached.promise, release: () => { state.gate = null; gate.resolve(); } };
    },
    assertNoSecretIn(...values: unknown[]) {
      const logs = logText();
      assert.ok(logs.length > 0, 'the main-process log was written');
      for (const value of [...values, state.routeLog, logs]) {
        const text = JSON.stringify(value, (_key, item) => (item instanceof Error
          ? { code: (item as Error & { code?: string }).code, message: item.message } : item));
        for (const secret of SECRETS) assert.equal(text.includes(secret), false, 'a secret left the encrypted store');
      }
    },
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

const captureErrors = async (promise: Promise<unknown>): Promise<any> => {
  try { await promise; } catch (error) { return error; }
  assert.fail('the call was expected to fail');
};

function captureOutput(t: TestContext) {
  const output: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    t.mock.method(stream, 'write', (chunk: unknown) => { output.push(String(chunk)); return true; });
  }
  return output;
}

test('Host settings snapshots preserve catalog capacity and refresh the exact connection budget', async t => {
  const f = await createFixture(t);
  for (const id of ['fixture-a', 'fixture-b']) {
    await f.invoke('maker:provider:custom:create', connection({ id }), { codex: KEY_1 });
  }
  const budgets = async () => (await f.config.publicViewsReadOnly())
    .filter(provider => ['fixture-a', 'fixture-b'].includes(provider.id))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(provider => {
      const model = provider.models.codex!.find(entry => entry.id === 'fixture-model')!;
      return [model.contextWindow, model.contextWindowOverride];
    });
  const initial = await budgets();
  assert.deepEqual(initial, [[8192, undefined], [8192, undefined]]);
  writeModelContextLimit('codex', 'fixture-a', 'fixture-model', 525_000);
  assert.deepEqual(await budgets(), [[8192, 525_000], initial[1]]);
  writeModelContextLimit('codex', 'fixture-a', 'fixture-model', null);
  assert.deepEqual(await budgets(), initial);
});

test('1. create stores keys and headers only encrypted, refreshes the catalog, and walks Codex prepare → finalize', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  const output = captureOutput(t);
  const result = await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
  t.mock.restoreAll();

  assert.deepEqual(result, { ok: true });
  assert.equal(f.key(), KEY_1);
  assert.deepEqual(f.header(), { 'X-Fixture-Auth': HEADER_1 });
  for (const [, bytes] of f.files()) assert.equal(SECRETS.some(secret => bytes.includes(secret)), false, 'credential files are encrypted');
  assert.equal(SECRETS.some(secret => f.rows().includes(secret)), false, 'SQLite holds neither the key nor the header');
  assert.ok(getActiveCatalog().providers.some(provider => provider.id === 'fixture-a'), 'the catalog was refreshed after the commit');
  assert.deepEqual(f.state.codexCalls, ['prepare', 'finalize']);
  assert.ok(f.state.broadcasts > 0);
  f.assertNoSecretIn(result, output);
});

test('2. a failed update restores the previous key, headers and config, and cancels the Codex change', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
  const rowsBefore = f.rows();
  f.state.codexCalls.length = 0;

  const restore = f.failNext('UPDATE');
  const error = await captureErrors(f.invoke('maker:provider:custom:update', connection({
    name: 'Renamed',
    runtimes: { codex: { ...connection().runtimes.codex, headers: { 'X-Fixture-Auth': HEADER_2 } } },
  }), { codex: KEY_2 }));
  restore();

  assert.equal(error.code, 'INTERNAL');
  assert.equal(f.key(), KEY_1);
  assert.deepEqual(f.header(), { 'X-Fixture-Auth': HEADER_1 });
  assert.equal(f.rows(), rowsBefore);
  assert.deepEqual(f.state.codexCalls, ['prepare', 'cancel']);
  f.assertNoSecretIn(error);
});

test('3. a failed delete restores the key, headers, row and provider order slot', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
  setProviderOrder(['fixture-a', 'openai']);
  const orderBefore = readProviderOrder();
  assert.ok(orderBefore.includes('fixture-a'));
  const rowsBefore = f.rows();
  await f.remoteAccess.setRemoteProviderInvocationEnabled('fixture-a', true);
  await f.remoteAccess.confirmProviderShareSourcesWithdrawn('fixture-a', ['fixture-source']);

  const restore = f.failNext('DELETE');
  const error = await captureErrors(f.invoke('maker:provider:custom:delete', 'fixture-a'));
  restore();

  assert.equal(error.code, 'INTERNAL');
  assert.equal(f.key(), KEY_1);
  assert.deepEqual(f.header(), { 'X-Fixture-Auth': HEADER_1 });
  assert.equal(f.rows(), rowsBefore);
  assert.deepEqual(readProviderOrder(), orderBefore);
  assert.equal(f.remoteAccess.isProviderShareInvocationAllowed('fixture-a', () => 'fixture-source'), true);
  f.assertNoSecretIn(error);

  assert.deepEqual(await f.invoke('maker:provider:custom:delete', 'fixture-a'), { ok: true });
  await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_2 });
  assert.equal(f.remoteAccess.isRemoteProviderInvocationAllowed('fixture-a'), false);
  assert.deepEqual(f.remoteAccess.blockedProviderShareSources(() => ['fixture-source']),
    [{ providerId: 'fixture-a', source: 'fixture-source' }]);
});

test('4. disconnect clears the stored key and keeps the connection', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
  const rowsBefore = f.rows();

  assert.deepEqual(await f.invoke('maker:provider:custom:disconnect', 'fixture-a'), { ok: true });
  assert.equal(f.key(), null);
  assert.equal(f.rows(), rowsBefore, 'the connection config stays');
});

test('5. a desktop hold refuses all four writes at entry, mid-call and across a whole hold cycle, with zero writes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
  const before = { rows: f.rows(), files: f.files() };
  const unchanged = () => assert.deepEqual({ rows: f.rows(), files: f.files() }, before);

  f.state.held = true;
  f.state.holdGeneration += 1;
  for (const [channel, args] of [
    ['maker:provider:custom:create', [connection({ id: 'fixture-b' }), { codex: KEY_2 }]],
    ['maker:provider:custom:update', [connection({ name: 'Renamed' }), { codex: KEY_2 }]],
    ['maker:provider:custom:delete', ['fixture-a']],
    ['maker:provider:custom:disconnect', ['fixture-a']],
  ] as Array<[string, unknown[]]>) {
    const error = await captureErrors(f.invoke(channel, ...args));
    assert.equal(error.code, 'PRECONDITION_FAILED', channel);
  }
  unchanged();
  f.state.held = false;
  f.state.holdGeneration += 1;

  let pause = f.holdAtGate();
  let call = captureErrors(f.invoke('maker:provider:custom:update', connection({ name: 'Renamed' }), { codex: KEY_2 }));
  await pause.reached;
  f.state.held = true;
  f.state.holdGeneration += 1;
  pause.release();
  assert.equal((await call).code, 'PRECONDITION_FAILED');
  unchanged();

  f.state.held = false;
  f.state.holdGeneration += 1;
  pause = f.holdAtGate();
  call = captureErrors(f.invoke('maker:provider:custom:disconnect', 'fixture-a'));
  await pause.reached;
  f.state.held = true;
  f.state.holdGeneration += 1;
  f.state.held = false;
  f.state.holdGeneration += 1;
  pause.release();
  const cycled = await call;
  assert.equal(cycled.code, 'PRECONDITION_FAILED');
  assert.match(cycled.message, /handed over/);
  unchanged();
});

test('6. an account switch while a write waits (A→B and A→B→A) answers 409 and writes nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  for (const switches of [[OTHER_OWNER], [OTHER_OWNER, OWNER]]) {
    const before = { rows: f.rows(), files: f.files() };
    const pause = f.holdAtGate();
    const call = captureErrors(f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 }));
    await pause.reached;
    for (const ownerId of switches) configureHostOwner({ userDataDir: f.profileDir, ownerId });
    pause.release();
    const error = await call;
    assert.equal(error.code, 'OWNER_CHANGED', switches.join('→'));
    assert.ok(f.state.routeLog.some(event => event.channel === 'maker:provider:custom:create'
      && /owner_scope_changed|OWNER_CHANGED/.test(JSON.stringify(event))), 'the route answered 409');
    configureHostOwner({ userDataDir: f.profileDir, ownerId: OWNER });
    assert.deepEqual({ rows: f.rows(), files: f.files() }, before);
  }
});

test('7. a hold during a failed delete stops its rollback for good, and the call says the key may be missing; an account switch answers OWNER_CHANGED', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });

  for (const [label, change, expected] of [
    ['hold', () => { f.state.held = true; f.state.holdGeneration += 1; }, ['PRECONDITION_FAILED', NOT_WRITTEN]],
    ['A→B→A', () => {
      configureHostOwner({ userDataDir: f.profileDir, ownerId: OTHER_OWNER });
      configureHostOwner({ userDataDir: f.profileDir, ownerId: OWNER });
    }, ['OWNER_CHANGED']],
  ] as Array<[string, () => void, string[]]>) {
    setProviderOrder(['fixture-a', 'openai']);
    const rowsBefore = f.rows();
    const broadcasts = f.state.broadcasts;
    let atChange: { files: string[][]; order: string[] } | null = null;
    const restore = f.failNext('DELETE', () => {
      change();
      atChange = { files: f.files(), order: readProviderOrder() };
    });
    const error = await captureErrors(f.invoke('maker:provider:custom:delete', 'fixture-a'));
    restore();
    assert.deepEqual([error.code, error.message].slice(0, expected.length), expected, label);
    if (label === 'hold') assert.ok(f.state.broadcasts > broadcasts, 'the window refreshes the list');
    assert.equal(f.rows(), rowsBefore, label);
    assert.deepEqual({ files: f.files(), order: readProviderOrder() }, atChange, label);
    assert.equal(atChange!.order.includes('fixture-a'), false, label);
    assert.equal(f.key(), null, label);
    await f.release();
    assert.deepEqual({ files: f.files(), order: readProviderOrder() }, atChange, label);
    assert.equal(f.rows(), rowsBefore, label);
  }
});

test('24. a save keeps the addresses the user did not edit and clears the key only for a real address change', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  const at = (baseUrl: string, modelsUrl: string, name = 'Fixture A') => connection({
    name, runtimes: { codex: { ...connection().runtimes.codex, catalogPresetId: 'deepseek', baseUrl, modelsUrl } },
  });
  const opened = (baseUrl: string, modelsUrl: string) => ({ originalEndpoints: { codex: { baseUrl, modelsUrl, requestPath: '', wireProtocol: 'openai-responses', routes: { 'fixture-model': null } } } });
  const stored = () => {
    const { baseUrl, modelsUrl } = JSON.parse(JSON.parse(f.rows())[0].runtimes).codex;
    return { baseUrl, modelsUrl, key: f.key() };
  };
  const [relay, moved] = ['https://relay.invalid/v1', 'https://moved.invalid/v1'];
  const listed = 'https://relay.invalid/models';
  const shown = getActiveCatalog().presets!.find(preset => preset.id === 'deepseek')!.runtimes.codex!.modelsUrl!;
  await f.invoke('maker:provider:custom:create', at(relay, listed), { codex: KEY_1 });
  const view = getActiveCatalog().providers.find(provider => provider.id === 'fixture-a')!;
  assert.deepEqual([view.routing.codex!.modelsUrl, stored().modelsUrl], [shown, listed]);

  await f.invoke('maker:provider:custom:update', at(`${relay}/`, shown, 'Renamed'), {}, opened(relay, shown));
  assert.deepEqual(stored(), { baseUrl: relay, modelsUrl: listed, key: KEY_1 });

  await f.invoke('maker:provider:custom:update', at(relay, shown, 'Renamed'), { codex: KEY_2 }, opened(relay, shown));
  assert.deepEqual(stored(), { baseUrl: relay, modelsUrl: listed, key: KEY_2 });

  await f.invoke('maker:provider:custom:update', at(moved, listed), { codex: KEY_2 });
  await f.invoke('maker:provider:custom:update', at(relay, shown, 'Stale editor'), {}, opened(relay, shown));
  assert.deepEqual(stored(), { baseUrl: moved, modelsUrl: listed, key: KEY_2 });

  await f.invoke('maker:provider:custom:update', at(relay, shown, 'Stale editor'), { codex: KEY_1 }, opened(relay, shown));
  assert.deepEqual(stored(), { baseUrl: relay, modelsUrl: shown, key: KEY_1 });

  await f.invoke('maker:provider:custom:update', at(moved, shown), {}, opened(relay, shown));
  assert.deepEqual(stored(), { baseUrl: moved, modelsUrl: shown, key: null });

  await f.invoke('maker:provider:custom:update', at(relay, listed), { codex: KEY_1 });
  await f.invoke('maker:provider:custom:update', at(relay, shown));
  assert.deepEqual(stored(), { baseUrl: relay, modelsUrl: shown, key: null });
});

test('preserves the fixed concurrent connection conflict through Host IPC', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  const initial = connection();
  const opened = { originalEndpoints: { codex: {
    baseUrl: initial.runtimes.codex.baseUrl,
    modelsUrl: '', requestPath: '', wireProtocol: 'openai-responses',
    routes: { 'fixture-model': null },
  } } };
  await f.invoke('maker:provider:custom:create', initial, { codex: KEY_1 });
  const edit = (requestPath: string) => ({ ...initial, runtimes: { codex: { ...initial.runtimes.codex, requestPath } } });
  await f.invoke('maker:provider:custom:update', edit('/another/responses'));
  const before = f.rows();
  const error = await captureErrors(f.invoke('maker:provider:custom:update', edit('/here/responses'), {}, opened));
  assert.equal(error.code, 'PRECONDITION_FAILED');
  assert.equal(error.message, '[PRECONDITION_FAILED] provider-connection-changed');
  assert.equal(f.rows(), before);
  assert.equal(f.key(), KEY_1);
  f.assertNoSecretIn(error);
});

test('8. invalid input answers INVALID_PARAMS without echoing it and writes nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  const errors: unknown[] = [];
  for (const [channel, args] of [
    ['maker:provider:custom:delete', []],
    ['maker:provider:custom:disconnect', ['']],
    ['maker:provider:custom:create', [connection(), { bogus: KEY_1 }]],
    ['maker:provider:custom:create', [connection(), { codex: 'k'.repeat(16_385) }]],
    ['maker:provider:custom:create', [connection({ id: 'Not Valid' }), { codex: KEY_2 }]],
    ['maker:provider:custom:update', [connection({
      runtimes: { codex: { ...connection().runtimes.codex, headers: { 'X-Fixture-Auth': [HEADER_2] } } },
    })]],
    ['maker:provider:custom:create', [connection(), { codex: KEY_1 }, { source: HEADER_2 }]],
  ] as Array<[string, unknown[]]>) {
    const error = await captureErrors(f.invoke(channel, ...args));
    assert.equal(error.code, 'INVALID_PARAMS', `${channel} ${JSON.stringify(args).slice(0, 80)}`);
    errors.push(error);
  }
  assert.equal(f.rows(), '[]');
  assert.deepEqual(f.files(), []);
  f.assertNoSecretIn(errors);
});

test('9. connections the Host does not change yet answer UNSUPPORTED_CAPABILITY and write nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
  const subscription = {
    id: 'fixture-sub', name: 'Fixture subscription', auth: { method: 'oauth', native: 'claude' },
    runtimes: { 'claude-code': { baseUrl: 'https://api.anthropic.com', wireProtocol: 'anthropic-messages', models: [] } },
  };
  await createCustomProvider(subscription as never);
  await f.config.list();
  assert.ok(getActiveCatalog().providers.some(provider => provider.id === 'fixture-sub'), 'the catalog shows the subscription');
  await f.groups.writeProviderGroup('fixture-a', { members: [{ kind: 'local' }] });
  const before = { rows: f.rows(), files: f.files(), order: readProviderOrder() };
  f.state.broadcasts = 0;
  f.state.codexCalls.length = 0;

  const errors: unknown[] = [];
  for (const [label, channel, args] of [
    ['managed local model', 'maker:provider:custom:create', [connection({ id: 'cindy-local-ollama' }), { codex: KEY_2 }]],
    ['native claude', 'maker:provider:custom:create', [{ ...subscription, id: 'fixture-claude' }]],
    ['native xai', 'maker:provider:custom:create', [{
      id: 'fixture-xai', name: 'Fixture xAI', auth: { method: 'oauth', native: 'xai' },
      runtimes: { codex: { baseUrl: 'https://api.x.ai/v1', wireProtocol: 'openai-responses', models: [] } },
    }]],
    ['subscription update', 'maker:provider:custom:update', [{ ...subscription, name: 'Renamed' }]],
    ['subscription delete', 'maker:provider:custom:delete', ['fixture-sub']],
    ['subscription disconnect', 'maker:provider:custom:disconnect', ['fixture-sub']],
    ['connection with a group', 'maker:provider:custom:delete', ['fixture-a']],
  ] as Array<[string, string, unknown[]]>) {
    const error = await captureErrors(f.invoke(channel, ...args));
    assert.equal(error.code, 'UNSUPPORTED_CAPABILITY', label);
    errors.push(error);
  }
  assert.deepEqual({ rows: f.rows(), files: f.files(), order: readProviderOrder() }, before);
  assert.equal(f.key(), KEY_1, 'the grouped connection keeps its key');
  assert.equal(f.state.broadcasts, 0);
  assert.deepEqual(f.state.codexCalls, []);
  f.assertNoSecretIn(errors);
});

const OLD = { row: 'Old', key: KEY_1, header: HEADER_1 };
const NEW = { row: 'New', key: KEY_2, header: HEADER_2 };
const renamed = (id: string) => connection({
  id, name: 'New', runtimes: { codex: { ...connection().runtimes.codex, headers: { 'X-Fixture-Auth': HEADER_2 } } },
});
const credentialsOf = ({ row, key, header }: { row: unknown; key: unknown; header: unknown }) => ({ row, key, header });
function assertNoMismatch(state: { row: unknown; key: unknown; header: unknown }, label: string) {
  if (state.row === null) return;
  const version = state.row === 'Old' ? OLD : NEW;
  assert.ok(state.key === null || state.key === version.key, `${label}: key of another version`);
  assert.ok(state.header === null || state.header === version.header, `${label}: header of another version`);
}
const settled = (result: any) => (result instanceof Error ? (result as Error & { code?: string }).code : 'ok');
function assertStopped(result: any, during: unknown, untouched: unknown, label: string) {
  assert.equal(settled(result), 'PRECONDITION_FAILED', label);
  if (!isDeepStrictEqual(during, untouched)) assert.equal(result.message, NOT_WRITTEN, label);
}

test('10. a hold at any write of an update leaves the old or the new row without a mismatched credential, fails the call, and nothing follows', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  await f.invoke('maker:provider:custom:create', connection({ id: 'fx-name', name: 'Old' }), { codex: KEY_1 });
  const files = f.files();
  assert.deepEqual(await f.invoke('maker:provider:custom:update', connection({ id: 'fx-name', name: 'New' })), { ok: true });
  assert.deepEqual(f.files(), files);
  const seen = new Set();
  for (let n = 1; ; n++) {
    const id = `fx-u${n}`;
    await f.invoke('maker:provider:custom:create', connection({ id, name: 'Old' }), { codex: KEY_1 });
    const broadcasts = f.state.broadcasts;
    const reached = f.holdAtAdmission(n);
    const result = await f.invoke('maker:provider:custom:update', renamed(id), { codex: KEY_2 }).catch(error => error);
    const label = `hold at check ${n}`;
    if (!reached()) {
      assert.equal(settled(result), 'ok');
      assert.deepEqual(credentialsOf(f.connection(id)), NEW);
      break;
    }
    const during = credentialsOf(f.connection(id));
    assertNoMismatch(during, label);
    assertStopped(result, during, OLD, label);
    if (result.message === NOT_WRITTEN) assert.ok(f.state.broadcasts > broadcasts, `${label}: the window refreshes`);
    seen.add(`${during.row}:${during.key === null ? 'no key' : 'key'}`);
    await f.release();
    assert.deepEqual(credentialsOf(f.connection(id)), during, `released after ${label}`);
  }
  for (const state of ['Old:key', 'Old:no key', 'New:no key']) assert.ok(seen.has(state), `a hold left ${state}`);
});

async function seedForDelete(f: Fixture, id: string) {
  await f.invoke('maker:provider:custom:create', connection({ id, name: 'Old' }), { codex: KEY_1 });
  setProviderOrder([...readProviderOrder(), id]);
  await setProviderPresentation(id, { name: 'Shown' });
  await setProviderConnectionIcon(id, 'work');
  return f.connection(id);
}
const GONE = { row: null, key: null, header: null, order: false, name: null, icon: false };

test('11. a hold at any write of a delete fails it before the row goes and lets it stand after; nothing follows, and a new connection of the id inherits nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  let rounds = 0;
  let leftovers = 0;
  for (let n = 1; ; n++) {
    const id = `fx-d${n}`;
    const full = await seedForDelete(f, id);
    assert.deepEqual(full, { ...OLD, order: true, name: 'Shown', icon: true });
    const reached = f.holdAtAdmission(n);
    const result = await f.invoke('maker:provider:custom:delete', id).catch(error => error);
    if (!reached()) {
      assert.equal(settled(result), 'ok');
      assert.deepEqual(f.connection(id), GONE);
      break;
    }
    rounds += 1;
    const label = `hold at check ${n}`;
    const during = f.connection(id);
    assertNoMismatch(during, label);
    if (during.row !== null) assertStopped(result, during, full, label);
    else assert.equal(settled(result), 'ok', `${label}: the deletion stands`);
    await f.release();
    const after = f.connection(id);
    if (during.row !== null) {
      assert.deepEqual(after, during, `released after ${label}`);
      continue;
    }
    assert.deepEqual({ ...after, name: null, icon: false }, GONE, label);
    if (after.name !== null || after.icon) leftovers += 1;
    await f.invoke('maker:provider:custom:create', connection({ id, name: 'Fresh', runtimes: {
      codex: { ...connection().runtimes.codex, headers: undefined },
    } }));
    assert.deepEqual(f.connection(id), { ...GONE, row: 'Fresh' }, label);
  }
  assert.ok(rounds >= 10, 'holds landed between every cleanup step');
  assert.ok(leftovers > 0, 'a hold stopped the cleanup after the row commit');
});

test('12. after a Host restart only missing credentials or orphans remain, the sweeps clear orphans only, and a new connection inherits none', { timeout: TEST_TIMEOUT_MS }, async t => {
  for (const kind of ['create', 'update', 'delete'] as const) await t.test(kind, async subtest => {
    const f = await createFixture(subtest);
    await f.invoke('maker:provider:custom:create', connection({ id: 'fx-keep', name: 'Kept' }), { codex: KEY_1 });
    let orphans = 0;
    for (let n = 1; ; n++) {
      const id = `fx-r${kind[0]}${n}`;
      if (kind === 'update') await f.invoke('maker:provider:custom:create', connection({ id, name: 'Old' }), { codex: KEY_1 });
      if (kind === 'delete') await seedForDelete(f, id);
      const reached = f.holdAtAdmission(n);
      const call = kind === 'create' ? f.invoke('maker:provider:custom:create', connection({ id, name: 'New' }), { codex: KEY_2 })
        : kind === 'update' ? f.invoke('maker:provider:custom:update', renamed(id), { codex: KEY_2 })
          : f.invoke('maker:provider:custom:delete', id);
      await call.catch(() => undefined);
      if (!reached()) break;
      f.restart();
      const label = `${kind} restarted after check ${n}`;
      const during = f.connection(id);
      assertNoMismatch(during, label);
      if (during.row === null && f.files().some(([name]) => name.includes(`_${id}_`))) orphans += 1;
      await f.release();
      const after = f.connection(id);
      assertNoMismatch(after, label);
      if (after.row !== null) {
        assert.deepEqual(after, during, `${label}: nothing follows`);
        continue;
      }
      assert.equal(f.files().some(([name]) => name.includes(`_${id}_`)), false, label);
      await f.invoke('maker:provider:custom:create', connection({ id, name: 'Fresh', runtimes: {
        codex: { ...connection().runtimes.codex, headers: undefined },
      } }));
      assert.deepEqual(f.connection(id), { ...GONE, row: 'Fresh' }, label);
    }
    if (kind === 'create') assert.ok(orphans > 0, 'a create stopped before its row left credentials for the sweep');
    assert.deepEqual(credentialsOf(f.connection('fx-keep')), { row: 'Kept', key: KEY_1, header: HEADER_1 });
  });
});

test('13. a call a hold stopped after it wrote is never completed later, and the desktop\'s own changes stand', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  const holdAfterCommit = (operation: string) => f.failNext(operation, () => f.hold(), { fail: false });

  await f.invoke('maker:provider:custom:create', connection({ id: 'fx-again', name: 'Old' }), { codex: KEY_1 });
  let broadcasts = f.state.broadcasts;
  let restore = holdAfterCommit('UPDATE');
  let error = await captureErrors(f.invoke('maker:provider:custom:update', renamed('fx-again'), { codex: KEY_2 }));
  restore();
  assert.deepEqual([error.code, error.message], ['PRECONDITION_FAILED', NOT_WRITTEN]);
  assert.equal(f.state.broadcasts, broadcasts + 1, 'the window refreshes the list once');
  assert.deepEqual(credentialsOf(f.connection('fx-again')), { row: 'New', key: null, header: null });
  await deleteCustomProvider('fx-again');
  await createCustomProvider(renamed('fx-again') as never);
  await f.release();
  assert.deepEqual(credentialsOf(f.connection('fx-again')), { row: 'New', key: null, header: null });

  broadcasts = f.state.broadcasts;
  restore = f.failNext('INSERT', () => f.hold());
  error = await captureErrors(f.invoke('maker:provider:custom:create', connection({ id: 'fx-orphan' }), { codex: KEY_2 }));
  restore();
  assert.deepEqual([error.code, error.message], ['PRECONDITION_FAILED', NOT_WRITTEN]);
  assert.ok(f.state.broadcasts > broadcasts);
  assert.equal(f.connection('fx-orphan').row, null);
  assert.equal(f.key('codex', 'fx-orphan'), KEY_2, 'the hold stopped the rollback');
  await f.release();
  assert.equal(f.files().some(([name]) => name.includes('_fx-orphan_')), false, 'the sweep cleared the orphan');

  await seedForDelete(f, 'fx-stands');
  restore = holdAfterCommit('DELETE');
  assert.deepEqual(await f.invoke('maker:provider:custom:delete', 'fx-stands'), { ok: true });
  restore();
  const left = f.connection('fx-stands');
  assert.deepEqual({ row: left.row, key: left.key, header: left.header, name: left.name, icon: left.icon },
    { row: null, key: null, header: null, name: 'Shown', icon: true }, 'the hold stopped the cleanup');
  await f.release();
  assert.deepEqual(f.connection('fx-stands'), left);
  await f.invoke('maker:provider:custom:create', connection({ id: 'fx-stands', name: 'Fresh', runtimes: {
    codex: { ...connection().runtimes.codex, headers: undefined },
  } }));
  assert.deepEqual(f.connection('fx-stands'), { ...GONE, row: 'Fresh' });
});

test('14. a group written while the delete waits stops it before any write', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
  setProviderOrder(['fixture-a', 'openai']);
  const before = { rows: f.rows(), files: f.files(), order: readProviderOrder() };
  const pause = f.holdAtGate();
  const call = captureErrors(f.invoke('maker:provider:custom:delete', 'fixture-a'));
  await pause.reached;
  await f.groups.writeProviderGroup('fixture-a', { members: [{ kind: 'local' }] });
  pause.release();
  const error = await call;
  assert.equal(error.code, 'UNSUPPORTED_CAPABILITY');
  assert.deepEqual({ rows: f.rows(), files: f.files(), order: readProviderOrder() }, before);
  assert.ok(f.groups.readProviderGroup('fixture-a'), 'the group stays');
});

test('15. a hold that lands while a settings write takes its file lock is refused, and the write never follows', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  const holdAtLock = (name: string) => {
    const open = fsp.open;
    t.mock.method(fsp, 'open', (file: fs.PathLike, ...rest: [flags?: string | number, mode?: fs.Mode]) => {
      if (String(file).endsWith(`${name}.lock`) && !f.state.held) f.hold();
      return open.call(fsp, file, ...rest);
    });
    return () => t.mock.restoreAll();
  };
  const bytes = (name: string) => {
    const found = fs.readdirSync(f.profileDir, { recursive: true }).map(String).find(entry => entry.endsWith(name));
    return found ? fs.readFileSync(path.join(f.profileDir, found), 'utf8') : null;
  };

  const gemini = (id: string) => connection({ id, runtimes: { codex: {
    baseUrl: GEMINI_CHAT_ENDPOINT, wireProtocol: 'openai-responses',
    models: [{ id: 'gemini-model', name: 'Gemini', contextWindow: 8192, maxOutput: 1024 }],
  } } });
  const geminiBefore = bytes('gemini-image-connection.json');
  const broadcasts = f.state.broadcasts;
  let restore = holdAtLock('gemini-image-connection.json');
  const error = await captureErrors(f.invoke('maker:provider:custom:create', gemini('fx-gemini-a'), { codex: KEY_1 }, { bindGeminiImages: true }));
  restore();
  assert.deepEqual([error.code, error.message], ['PRECONDITION_FAILED', NOT_WRITTEN]);
  assert.ok(f.state.broadcasts > broadcasts, 'the window refreshes the list');
  assert.equal(bytes('gemini-image-connection.json'), geminiBefore, 'no binding was written in the hold');
  assert.equal(f.connection('fx-gemini-a').key, KEY_1, 'the committed connection keeps its key');
  await createCustomProvider(gemini('fx-gemini-b') as never);
  await bindGeminiImageConnection('fx-gemini-b');
  await f.release();
  assert.equal(geminiImageConnectionId(), 'fx-gemini-b');

  await f.invoke('maker:provider:custom:create', connection({ id: 'fx-named', name: 'Old' }), { codex: KEY_1 });
  await setProviderPresentation('fx-named', { name: 'Shown' });
  const namesBefore = bytes('local-codex-provider-prefs.json');
  restore = holdAtLock('local-codex-provider-prefs.json');
  assert.deepEqual(await f.invoke('maker:provider:custom:delete', 'fx-named'), { ok: true });
  restore();
  assert.equal(bytes('local-codex-provider-prefs.json'), namesBefore, 'no presentation write in the hold');
  await f.release();
  assert.equal(bytes('local-codex-provider-prefs.json'), namesBefore, 'nothing follows on release');
});

test('23. deleting a connection gives back what was merged into it, and a failed delete can be retried', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  for (const id of ['fixture-a', 'fixture-b']) {
    await f.invoke('maker:provider:custom:create', connection({ id }), { codex: KEY_1 });
  }
  const account = `cindy-${'a'.repeat(12)}-11111111-1111-4111-8111-111111111111`;
  const providerId = await createSubscriptionProvider('openai', account, 'Fixture', () => '11111111');
  await placeSubscriptionAccount('openai', account, 'fixture-a');
  await saveApiKeyPoolMembers('fixture-a', [{ connectionId: 'fixture-a' }, { connectionId: 'fixture-b' }], () => {});
  const state = () => ({
    account: accountProviderId('openai', account),
    members: apiKeyPoolMembers().map(member => [member.connectionId, member.providerId]),
    keys: ['fixture-a', 'fixture-b'].map(id => f.connection(id).key),
  });

  f.hold();
  const merged = state();
  await assert.rejects(f.invoke('maker:provider:custom:delete', 'fixture-a'));
  assert.deepEqual(state(), merged, 'a held Host changes nothing');
  await f.release();

  const restore = f.failNext('DELETE', () => {});
  await assert.rejects(f.invoke('maker:provider:custom:delete', 'fixture-a'));
  restore();
  assert.deepEqual(state(), { account: providerId, members: [['fixture-b', 'fixture-b']], keys: [KEY_1, KEY_1] });

  assert.deepEqual(await f.invoke('maker:provider:custom:delete', 'fixture-a'), { ok: true });
  assert.deepEqual(state(), { account: providerId, members: [['fixture-b', 'fixture-b']], keys: [null, KEY_1] });
});

async function seedLegacy(f: Fixture) {
  await createCustomProvider(connection({ id: 'fx-legacy', name: 'Legacy' }) as never);
  f.legacyHeaders('fx-legacy');
  const stored = f.stored('fx-legacy');
  assert.equal(JSON.parse(stored.row!.runtimes).codex.headers['X-Fixture-Auth'], HEADER_1);
  assert.deepEqual(JSON.parse(stored.header!), { 'X-Fixture-Auth': HEADER_2 });
  return stored;
}

test('16. a call a hold stopped refreshes the list as a pure read: another connection\'s legacy header stays as stored, even after the hold is over', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  const legacy = () => seedLegacy(f);
  let cycle: Promise<void> | null = null;
  const holdCycle = () => { f.hold(); cycle = f.release(); };

  for (const [label, operation, fail, call, answer] of [
    ['rollback refused', 'UPDATE', true, () => f.invoke('maker:provider:custom:update', renamed('fx-a'), { codex: KEY_2 }), 'fail'],
    ['key after commit refused', 'UPDATE', false, () => f.invoke('maker:provider:custom:update', renamed('fx-a'), { codex: KEY_2 }), 'fail'],
    ['display-only update crosses hold', 'UPDATE', false, () => f.invoke('maker:provider:custom:update', connection({
      id: 'fx-a', name: 'New', runtimes: { codex: { ...connection().runtimes.codex, headers: undefined } },
    }), {}), 'ok'],
    ['delete cleanup stopped', 'DELETE', false, () => f.invoke('maker:provider:custom:delete', 'fx-a'), 'ok'],
  ] as Array<[string, string, boolean, () => Promise<any>, string]>) await t.test(label, async () => {
    await f.invoke('maker:provider:custom:create', connection({ id: 'fx-a', name: 'Old' }), { codex: KEY_1 });
    try {
      if (operation === 'DELETE') await setProviderConnectionIcon('fx-a', 'work');
      const before = await legacy();
      const broadcasts = f.state.broadcasts;
      const restore = f.failNext(operation, holdCycle, { fail, id: 'fx-a' });
      let result: any;
      try { result = answer === 'ok' ? await call() : await captureErrors(call()); } finally { restore(); }
      assert.ok(cycle, "the hold cycle ran inside A's write");
      await cycle;
      if (answer === 'ok') assert.deepEqual(result, { ok: true });
      else assert.deepEqual([result.code, result.message], ['PRECONDITION_FAILED', NOT_WRITTEN]);
      assert.equal(f.state.broadcasts, broadcasts + 1, 'one refresh, one broadcast');
      assert.ok(getActiveCatalog().providers.some(provider => provider.id === 'fx-legacy'), 'the list was refreshed');
      const after = f.stored('fx-legacy');
      assert.deepEqual(after.row, before.row, "B's row keeps its header");
      assert.deepEqual(after.slot, before.slot, "B's encrypted slot keeps H2");
      assert.equal(after.header, before.header);
    } finally {
      cycle = null;
      await deleteCustomProvider('fx-legacy').catch(() => undefined);
      await deleteCustomProvider('fx-a').catch(() => undefined);
    }
  });
});

test('18. a failed replacement write restores the previous endpoint, key and headers', { timeout: TEST_TIMEOUT_MS }, async t => {
  const fixture = await createFixture(t);
  await fixture.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
  const original = fixture.stored('fixture-a').row;
  const writeHeaders = fixture.config.mutationSecrets.writeHeaders;
  let failures = 0;
  t.mock.method(fixture.config.mutationSecrets, 'writeHeaders', (...args: Parameters<typeof writeHeaders>) => {
    if (args[2]['X-Fixture-Auth'] === HEADER_2) {
      failures += 1;
      throw new Error('injected header write failure');
    }
    writeHeaders(...args);
  });
  const error = await captureErrors(fixture.invoke('maker:provider:custom:update', connection({
    name: 'Renamed',
    runtimes: { codex: { ...connection().runtimes.codex,
      baseUrl: 'https://other.invalid/v1', headers: { 'X-Fixture-Auth': HEADER_2 } } },
  }), { codex: KEY_2 }));

  assert.equal(failures, 1);
  assert.equal(error.code, 'INTERNAL');
  assert.equal(fixture.connection('fixture-a').row, 'Fixture A');
  assert.equal(fixture.stored('fixture-a').row?.runtimes, original?.runtimes);
  assert.equal(fixture.key(), KEY_1);
  assert.deepEqual(fixture.header(), { 'X-Fixture-Auth': HEADER_1 });
  assert.deepEqual(fixture.state.codexCalls, ['prepare', 'finalize', 'prepare', 'cancel']);
  fixture.assertNoSecretIn(error);
});

function codexHostChange(begin: NonNullable<Parameters<typeof createHostDeferredCodexRestart>[0]['codex']>['beginLocalHostCredentialChange']) {
  return createHostDeferredCodexRestart({
    maker: { listActiveSessions: () => [], closeSession: async () => {} },
    codex: { beginLocalHostCredentialChange: begin, disposeLocalHostForCredentialChange: async () => {} },
    isCurrent: () => true, isSessionInTurn: () => false, wakeSession: () => {},
  }).customProviderHostChange;
}

test('19. a hold while acquiring the Codex guard releases it without retiring a host', async () => {
  const acquired = deferred();
  const resume = deferred();
  const calls: string[] = [];
  const change = codexHostChange(async () => {
    acquired.resolve();
    await resume.promise;
    return { affectedHostKeys: [], assertIdle() {}, retireActiveHost: async () => { calls.push('retire'); },
      finalize: async () => {}, release: () => { calls.push('release'); } };
  });
  let held = false;
  const prepared = change.prepare(() => { if (held) throw holdError('desktop-handover'); });
  await acquired.promise;
  held = true;
  resume.resolve();
  await assert.rejects(prepared, { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(calls, ['release']);
});

test('20. stale cancellation cannot release another Codex change guard', async () => {
  const finalizing = deferred();
  const resume = deferred();
  const released: number[] = [];
  let sequence = 0;
  const change = codexHostChange(async () => {
    const guardId = ++sequence;
    return { affectedHostKeys: [], assertIdle() {}, retireActiveHost: async () => {},
      finalize: async () => { finalizing.resolve(); await resume.promise; },
      release: () => { released.push(guardId); } };
  });
  const first = await change.prepare(() => {});
  const finalizingFirst = first.finalize();
  await finalizing.promise;
  const second = await change.prepare(() => {});
  resume.resolve();
  await finalizingFirst;
  first.cancel();
  assert.deepEqual(released, []);
  second.cancel();
  assert.deepEqual(released, [2]);
});

test('21. a stale speech reference lookup cannot migrate another connection’s legacy headers', { timeout: TEST_TIMEOUT_MS }, async t => {
  const fixture = await createFixture(t);
  await fixture.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
  const legacyBefore = await seedLegacy(fixture);
  const rowsBefore = fixture.rows();
  const pause = fixture.holdAtGate();
  const result = captureErrors(fixture.invoke('maker:provider:custom:update', connection({ name: 'Renamed' }), {}, {
    speechReferenceRefreshAgents: ['codex'],
  }));
  await pause.reached;
  fixture.hold();
  await fixture.release();
  pause.release();

  assert.equal((await result).code, 'PRECONDITION_FAILED');
  assert.deepEqual(fixture.stored('fx-legacy'), legacyBefore);
  assert.equal(fixture.rows(), rowsBefore);
});

test('17. a Gemini image binding paused at its lock across a whole hold cycle is refused, and its refresh migrates no legacy header', { timeout: TEST_TIMEOUT_MS }, async t => {
  const f = await createFixture(t);
  const before = await seedLegacy(f);
  const open = fsp.open;
  const reached = deferred();
  const resume = deferred();
  let paused = false;
  t.mock.method(fsp, 'open', async (file: fs.PathLike, ...rest: [flags?: string | number, mode?: fs.Mode]) => {
    if (String(file).endsWith('gemini-image-connection.json.lock') && !paused) {
      paused = true;
      reached.resolve();
      await resume.promise;
    }
    return open.call(fsp, file, ...rest);
  });
  const broadcasts = f.state.broadcasts;
  const gemini = captureErrors(f.invoke('maker:provider:custom:create', connection({ id: 'fx-gemini', runtimes: { codex: {
    baseUrl: GEMINI_CHAT_ENDPOINT, wireProtocol: 'openai-responses',
    models: [{ id: 'gemini-model', name: 'Gemini', contextWindow: 8192, maxOutput: 1024 }],
  } } }), { codex: KEY_1 }, { bindGeminiImages: true }));
  await reached.promise;
  f.hold();
  await f.release();
  resume.resolve();
  const error = await gemini;
  t.mock.restoreAll();
  assert.deepEqual([error.code, error.message], ['PRECONDITION_FAILED', NOT_WRITTEN]);
  assert.equal(f.state.broadcasts, broadcasts + 1, 'gemini: one refresh, one broadcast');
  const after = f.stored('fx-legacy');
  assert.deepEqual(after, before, 'gemini: B keeps its row header and its H2 slot');
});

const BOUNDARIES = {
  'owner switch': { refused: true, change: (f: Fixture) => configureHostOwner({ userDataDir: f.profileDir, ownerId: OTHER_OWNER }) },
  'owner generation (A→B→A)': {
    refused: true,
    change: (f: Fixture) => {
      configureHostOwner({ userDataDir: f.profileDir, ownerId: OTHER_OWNER });
      configureHostOwner({ userDataDir: f.profileDir, ownerId: OWNER });
    },
  },
  'database swap, same owner': { refused: true, change: (f: Fixture) => f.replaceDb() },
  'hold alone': { refused: false, change: (f: Fixture) => f.hold() },
} as const;
const REPLY_WRITES: Array<{ channel: string; seeded: boolean; args: () => unknown[]; committed: (f: Fixture) => unknown[]; expected: unknown[] }> = [
  {
    channel: 'maker:provider:custom:create', seeded: false, args: () => [connection(), { codex: KEY_1 }],
    committed: f => [f.connection('fixture-a').row, f.key()], expected: [connection().name, KEY_1],
  },
  {
    channel: 'maker:provider:custom:update', seeded: true, args: () => [renamed('fixture-a'), { codex: KEY_2 }],
    committed: f => [f.connection('fixture-a').row, f.key(), f.header()], expected: ['New', KEY_2, { 'X-Fixture-Auth': HEADER_2 }],
  },
  {
    channel: 'maker:provider:custom:disconnect', seeded: true, args: () => ['fixture-a'],
    committed: f => [f.connection('fixture-a').row, f.key()], expected: [connection().name, null],
  },
  {
    channel: 'maker:provider:custom:delete', seeded: true, args: () => ['fixture-a'],
    committed: f => [f.connection('fixture-a').row, f.key()], expected: [null, null],
  },
];
for (const [boundary, { refused, change }] of Object.entries(BOUNDARIES)) {
  test(`22. a ${boundary} after the answer, before the reply is written, ${refused ? 'refuses the receipt with 409' : 'still delivers it'}; the committed write stands, once`, { timeout: TEST_TIMEOUT_MS }, async t => {
    for (const { channel, seeded, args, committed, expected } of REPLY_WRITES) {
      await t.test(channel, async st => {
        const f = await createFixture(st);
        if (seeded) await f.invoke('maker:provider:custom:create', connection(), { codex: KEY_1 });
        const sent = f.requests.length;
        let changed = 0;
        f.setAfterRoute(answered => {
          if (answered !== channel) return;
          changed += 1;
          change(f);
        });
        const outcome = await f.invoke(channel, ...args()).then(
          () => 'delivered',
          (error: { code?: string }) => error.code,
        );
        f.setAfterRoute(null);
        assert.equal(changed, 1);
        assert.equal(outcome, refused ? 'OWNER_CHANGED' : 'delivered');
        assert.deepEqual(committed(f), expected, 'the committed write stands');
        assert.deepEqual(f.requests.slice(sent), [channel], 'the call reached the Host once');
        f.assertNoSecretIn();
      });
    }
  });
}
