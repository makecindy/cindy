import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import util from 'node:util';

import type { ProviderView } from '@cindy/model-providers';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { HOST_CONTRACT_CHANNELS } from '@cindy/maker-shared/host-channel-contract';
import { eq } from 'drizzle-orm';

import '../boot-settings.ts';
import { createHostServer } from '../server.mjs';
import { createHostService } from '../service.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createHostAutoReview } from '../agent/auto-review.ts';
import { createHostAuxiliaryModels, hostOneshotCredentials } from '../agent/auxiliary-models.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { readDefaultSubscriptionPoolView } from '../device-link-usage-plugins.ts';
import { createHostModelGroups } from '../agent/model-groups.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import { mergeHostIpcBindings } from './index.ts';
import { readHostClaudeOAuthStatus } from './maker-provider-auth.ts';
import { assembleHostFamilies, createHostReplyScopes } from '../assembly/manifest.ts';
import { makerAuxiliaryModelsFamily } from '../assembly/maker-auxiliary-models.ts';
import { makerProviderAuthFamily } from '../assembly/maker-provider-auth.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createOutboundTransport } from '../../../desktop/src/main/maker-host/outbound-fetch.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { encodeAuxiliaryRouteRef } from '../../../desktop/src/shared/auxiliaryModelChain.ts';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { clearRouteSourceFailure } from '../../../desktop/src/main/model-groups/sourceCooldown.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveCatalog, isXdGatewayPaymentRequiredRoute, setXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.ts';
import { acquireSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { readSessionBoundSubscriptionAccount } from '../../../desktop/src/main/subscription-accounts/taskAccount.ts';
import { accountDirectory, accountOwnerPrefix, readAccountBinding, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { createSessionModelChoiceStore } from '../../../desktop/src/main/localDb/sessionModelChoice.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { MODEL_GROUP_ALIGNMENT_WINDOW_MS } from '../../../desktop/src/main/model-groups/alignmentCore.ts';
import { createModelGroupAlignmentRuntime } from '../../../desktop/src/main/model-groups/alignmentSessionCore.ts';
import { bindModelGroupSession, readModelGroupRoutedAccount, readModelGroupSessionBinding } from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import type { ModelGroupCandidate } from '../../../desktop/src/shared/modelGroups.ts';
import { writeModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.ts';
import { modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.ts';
import { writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.ts';
import { readProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.ts';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.ts';
import { bindNativeProviderAuth, isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { AuxiliaryModelHealth, AuxiliaryModelHealthSnapshot } from '../../../desktop/src/shared/auxiliaryModelHealth.ts';
import type { AuxiliaryModelSettingsState } from '../../../desktop/src/shared/auxiliaryModelSettings.ts';
import type { ModelGroupTraceEntry } from '../../../desktop/src/shared/modelGroups.ts';

type Maker = ReturnType<Parameters<typeof createHostAutoReview>[0]['getMaker']>;
interface Push { channel: string; payload: any }
interface Reply { status: number; location?: string }
interface RouteEvent { channel: string; outcome: string }

const TEST_TIMEOUT_MS = 120_000;
const TOKEN = 'batch4g5c2-test-token';
const OWNER = 'owner-batch4g5c2';
const entry = (channel: string): HostIpcEntry => {
  const found = Object.values(HOST_IPC_FAMILIES).flat().find(item => item.channel === channel);
  assert.ok(found, channel);
  return found;
};
const ENTRIES = [...HOST_IPC_FAMILIES['maker-auxiliary-models'], ...HOST_IPC_FAMILIES['maker-provider-auth']];
const silent = { debug() {}, info() {}, warn() {}, error() {} };

function treeFingerprint(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      if (stat.isDirectory()) walk(file);
      else out.push(`${path.relative(root, file)}:${stat.size}:${stat.mtimeMs}:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

async function mockGateway(onCleanup: (cleanup: () => Promise<void>) => void) {
  const requests: { path: string | undefined; model: unknown }[] = [];
  let onRequest: (body: unknown, count: number) => Promise<Reply> = async () => ({ status: 200 });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      const parsed = body ? JSON.parse(body) : null;
      requests.push({ path: req.url, model: parsed?.model });
      const reply = await onRequest(parsed, requests.length);
      res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.location ? { location: reply.location } : {}) });
      res.end(reply.status === 200
        ? JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Fixture title' } }] })
        : JSON.stringify({ error: { message: 'fixture failure' } }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  onCleanup(() => closeServer(server));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests, set(fn: typeof onRequest) { onRequest = fn; } };
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function createHarness(t: TestContext, options: {
  realRoutes?: boolean; claudeBinary?: string; providers?: ProviderView[];
  rebuildForAccountChange?: (id: string, assertCurrent: () => void) => Promise<void>;
} = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch4g5c2-'));
  const cleanups: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Host auxiliary model fixture cleanup failed');
  });
  cleanups.push(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  cleanups.push(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  setXdGatewayModels([
    { id: 'fixture/first', name: 'Fixture First', contextWindow: 128_000, agents: ['claude-code', 'codex', 'pi'] },
    { id: 'fixture/second', name: 'Fixture Second', contextWindow: 128_000, agents: ['claude-code', 'codex', 'pi'] },
  ]);
  cleanups.push(() => { setXdGatewayModels([]); });
  const gateway = await mockGateway(cleanup => { cleanups.push(cleanup); });
  getModelAccessCredentialsStore().setServerCredentials(gateway.url);

  const queue = createInputQueue({ getMaker: () => null, hub: { publish() {} }, sent() {}, readSession: async () => null });
  const storeOptions = { userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 7)) };
  const credentialStore = await createCredentialStore(storeOptions);
  if (options.realRoutes) {
    const layout = hostRuntimeLayout();
    const opened = await openOwnerDatabase({
      userDataDir: profileDir, ownerId: OWNER, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
    });
    const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
    setCurrentDbClient(client, OWNER);
    cleanups.push(async () => { clearCurrentDbClient(client); await client.dispose(); });
  }
  const providerConfig = createHostProviderConfig({
    profileDir, ownerId: OWNER, credentials: credentialStore,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => queue.isHeldForDesktop(),
    profileHoldGeneration: () => queue.profileHoldGeneration(),
    ...(options.claudeBinary ? { getClaudeBinary: () => options.claudeBinary! } : {}),
  });
  cleanups.push(() => providerConfig.close());
  const pushes: Push[] = [];
  let review: ReturnType<typeof createHostAutoReview> | null = null;
  const maker: Record<string, unknown> = { listAvailableAgents: () => [] };
  const asMaker = () => maker as unknown as Maker;
  const around: { oneShot: ReturnType<typeof createHostAutoReview>['oneShot'] | null } = { oneShot: null };
  const modelGroups = { refreshes: 0 };
  const views = { reads: 0, beforeRead: null as (() => void) | null, read: Promise.withResolvers<void>() };
  const groups = options.realRoutes ? createHostModelGroups({
    listProviderViews: async () => {
      views.reads += 1;
      views.beforeRead?.();
      try { return options.providers ?? await providerConfig.publicViews(true); }
      finally { views.read.resolve(); }
    },
    listLocalAgents: () => options.providers ? ['codex'] : ['claude-code'], runningSessions: () => [], readPricing: async () => ({ gateway: null, reference: null }),
    createDbMessage: async () => undefined,
    hasLiveSession: () => false,
    rebuildForAccountChange: options.rebuildForAccountChange ?? (async () => assert.fail('Unexpected account change')),
    isProfileHeld: () => queue.isHeldForDesktop(),
    profileHoldGeneration: () => queue.profileHoldGeneration(),
  }) : null;
  if (groups) cleanups.push(() => groups.dispose());
  const aux = createHostAuxiliaryModels({
    userDataDir: profileDir,
    expandRouteRef: routeId => groups?.expandAuxiliaryRouteRef(routeId) ?? [],
    refreshModelGroups: () => {
      modelGroups.refreshes += 1;
      if (groups) return groups.refresh();
      isNativeProviderAuthBound('openai');
      return undefined;
    },
    getCatalog: () => getActiveCatalog(),
    readModelDisableOverrides: () => readModelDisableOverrides(),
    readProviderOrder: () => readProviderOrder(),
    credentials: hostOneshotCredentials({
      profileDir, providerConfig: () => providerConfig, hasCindyAiGateway: () => true, isHeld: () => queue.isHeldForDesktop(),
    }),
    isCindyAiPaymentRequired: (model, agentKind) => isXdGatewayPaymentRequiredRoute(model, agentKind as Parameters<typeof isXdGatewayPaymentRequiredRoute>[1]),
    cindyAiProviderName: () => 'Cindy AI',
    owner: { scopeKey: activeOwnerScopeKey, pushStamp: getActiveDataOwnerPushStamp, boundaryPending: isAppSessionBoundaryPending },
    hold: { reason: () => queue.profileHoldReason(), generation: () => queue.profileHoldGeneration() },
    agent: () => (review ? { oneShot: around.oneShot ?? review.oneShot, maker: asMaker() } : null),
    publish: (channel, payload) => pushes.push({ channel, payload }),
    log: silent,
  });
  review = createHostAutoReview({
    userDataDir: profileDir, getMaker: asMaker,
    gateway: { credential: 'fake-gateway-key', endpoint: gateway.url },
    providerConfig,
    bridge: () => null,
    auxiliary: aux,
    logger: silent,
  });

  const claude = { cachedLoggedIn: true, refreshes: 0 };
  const assertWritable = () => { const held = queue.profileHoldReason(); if (held) throw holdError(held); };
  const families = [makerAuxiliaryModelsFamily, makerProviderAuthFamily];
  const assembly = testAssemblyContext({
    profileDir, assertWritable,
    auxiliaryModels: aux.ipc,
    claudeOAuth: {
      isProfileHeld: () => queue.isHeldForDesktop(),
      isBound: ({ repair }: { repair: boolean }) => isNativeProviderAuthBound('anthropic', { repair }),
      cachedLoggedIn: () => claude.cachedLoggedIn,
      refresh: async () => { claude.refreshes += 1; },
    },
  });
  const bindings = mergeHostIpcBindings(assembleHostFamilies(families, assembly));
  const events: RouteEvent[] = [];
  const eventListeners = new Set<(event: RouteEvent) => void>();
  const route = createHostIpcRoute({
    instanceId: 'host-batch4g5c2',
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable,
    log: (event: RouteEvent) => { events.push(event); for (const listener of eventListeners) listener(event); },
    bindings,
    entries: ENTRIES,
    captureReplyScope: createHostReplyScopes(assembly, families, []),
  });
  let afterRoute: ((channel: string) => void | Promise<void>) | null = null;
  const server = createHostServer({
    token: TOKEN, instanceId: 'host-batch4g5c2', probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true, profileHold: queue.profileHoldReason,
    ipcRoute: {
      manifest: () => route.manifest(),
      handle: async (request: { channel: string }) => {
        const answered = await route.handle(request as Parameters<typeof route.handle>[0]);
        await afterRoute?.(request.channel);
        return answered;
      },
    },
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  });
  const hostRequests: string[] = [];
  server.on('request', (req: http.IncomingMessage) => hostRequests.push(req.url ?? ''));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => closeServer(server));
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: TOKEN, instanceId: 'host-batch4g5c2',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState: () => undefined,
  });
  const settingsFile = ownerScopedUserDataPath('auxiliary-model-settings.json');
  return {
    profileDir, gateway, queue, providerConfig, groups, aux, review, pushes, events, claude, modelGroups, views, server, hostRequests, settingsFile, maker, asMaker, around,
    invoke: <T = unknown>(channel: string, ...args: unknown[]) => proxy.invoke(entry(channel), args) as Promise<T>,
    hold: () => queue.holdForDesktop('Fixture desktop owns the profile'),
    setAfterRoute(fn: typeof afterRoute) { afterRoute = fn; },
    fingerprint: () => treeFingerprint(profileDir),
    handled: (channel: string) => new Promise<RouteEvent>(resolve => {
      const listener = (event: RouteEvent) => {
        if (event.channel !== channel) return;
        eventListeners.delete(listener);
        resolve(event);
      };
      eventListeners.add(listener);
    }),
    async pins() {
      const state = await proxy.invoke(entry('maker:auxiliary-model-settings:get'), []) as AuxiliaryModelSettingsState;
      const ids = state.options.filter(option => option.providerId === 'xd' && option.available && option.agentKind === 'claude-code')
        .map(option => option.id);
      const first = ids.find(id => id.endsWith(':fixture/first'));
      const second = ids.find(id => id.endsWith(':fixture/second'));
      assert.ok(first && second, `gateway pins listed: ${ids.join(', ')}`);
      return [first!, second!] as const;
    },
  };
}

const codeOf = (error: unknown) => (error as { code?: unknown }).code;
const rejectsWithHold = (promise: Promise<unknown>, message?: string) =>
  assert.rejects(promise, error => codeOf(error) === 'PRECONDITION_FAILED', message);

test('the window tests, saves and reads the chain through the Host, which writes the one settings file', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first, second] = await h.pins();
  assert.deepEqual(await h.invoke('maker:auxiliary-model-settings:test', { models: [first, second] }), { ok: true, tested: [first, second] });
  assert.deepEqual(h.gateway.requests.map(request => request.model), ['fixture/first', 'fixture/second']);
  assert.equal(fs.existsSync(h.settingsFile), false, 'a test saves nothing');

  const saved = await h.invoke<AuxiliaryModelSettingsState>('maker:auxiliary-model-settings:set', { models: [first] });
  assert.deepEqual(saved.models, [first]);
  assert.equal(saved.isCustomized, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.settingsFile, 'utf8')).models, [first]);
  assert.equal(h.gateway.requests.length, 3, 'the save runs its own connection test first');
  assert.deepEqual((await h.invoke<AuxiliaryModelSettingsState>('maker:auxiliary-model-settings:get')).models, [first]);
  assert.deepEqual(await h.invoke('maker:auxiliary-model-health:get'), { status: 'ok' });
  assert.deepEqual(h.events.filter(event => event.outcome === 'result_mismatch'), []);
});

for (const reader of ['a request', 'the auto-review fallback'] as const) {
test(`the one health tracker sees every one-shot outcome and the window gets its pushes (edit read by ${reader})`, { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first] = await h.pins();
  await h.invoke('maker:auxiliary-model-settings:set', { models: [first] });
  h.gateway.set(async () => ({ status: 500 }));
  const before = h.gateway.requests.length;
  let health: AuxiliaryModelHealth | undefined;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const result = await h.review.oneShot.requestUtilityText(h.asMaker(), 'Name this task', { source: 'title', sessionId: 'task-1' });
    assert.equal(result.ok, false);
    health = await h.invoke<AuxiliaryModelHealth>('maker:auxiliary-model-health:get');
    if (health.status === 'unavailable') break;
  }
  assert.ok(h.gateway.requests.length > before, 'the chain reached the gateway');
  assert.equal(health?.status, 'unavailable');
  assert.equal(health.kind, 'runtime', 'chain outcomes reach the health service');
  const routes = await h.invoke<AuxiliaryModelHealthSnapshot[]>('maker:auxiliary-model-route-health:get');
  assert.ok(routes.some(row => row.model === 'fixture/first' && row.failureCount >= 1), 'route outcomes reach the route health');
  assert.ok(h.pushes.some(push => push.channel === 'maker:auxiliary-model-health' && push.payload.model === 'fixture/first'));
  assert.ok(h.pushes.some(push => push.channel === 'app-settings:changed' && push.payload.section === 'auxiliary-model-health'
    && push.payload.ownerStamp.dataOwnerId === getActiveDataOwnerPushStamp().dataOwnerId));

  const [, second] = await h.pins();
  fs.writeFileSync(h.settingsFile, JSON.stringify({ models: [second] }));
  h.gateway.set(async () => ({ status: 200 }));
  const pushed = h.pushes.length;
  if (reader === 'a request') {
    assert.equal((await h.review.oneShot.requestUtilityText(h.asMaker(), 'Name this task', { source: 'title' })).ok, true);
  } else {
    assert.equal(typeof h.review.oneShot.createCustomAutoReviewFallback(), 'function');
  }
  assert.ok(h.pushes.slice(pushed).some(push => push.channel === 'maker:auxiliary-model-health'
    && push.payload.model === 'fixture/first' && push.payload.removed === true));
});
}

for (const smart of [false, true]) {
  test(`retesting a saved ${smart ? 'smart route' : 'pin'} clears prior failures only on commit`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await createHarness(t, { realRoutes: smart });
    const [first] = await h.pins();
    if (smart) {
      assert.ok(h.groups);
      h.groups.handlers.set({ routes: [{
        id: ROUTE_ID, name: 'Fixture route', strategy: 'order',
        candidates: ['fixture/first', 'fixture/second'].map(model => ({ agentKind: 'cc' as const, providerId: 'xd', model })),
      }] });
    }
    const models = [smart ? encodeAuxiliaryRouteRef(ROUTE_ID) : first];
    const save = () => h.invoke<AuxiliaryModelSettingsState>('maker:auxiliary-model-settings:set', { models });
    const health = () => h.invoke<AuxiliaryModelHealth>('maker:auxiliary-model-health:get');
    const routes = () => h.invoke<AuxiliaryModelHealthSnapshot[]>('maker:auxiliary-model-route-health:get');
    assert.deepEqual((await save()).models, models);
    h.gateway.set(async () => ({ status: 500 }));
    for (let i = 0; i < (smart ? 5 : 3); i++) {
      const result = await h.review.oneShot.requestUtilityText(h.asMaker(), 'Name this task', { source: 'title' });
      assert.equal(result.ok, false);
    }
    const failed = await health();
    assert.equal(failed.status, 'unavailable');
    assert.equal((await routes())[0]?.status, smart ? 'isolated' : 'warning');
    h.gateway.set(async () => ({ status: 200 }));
    assert.deepEqual(await h.invoke('maker:auxiliary-model-settings:test', { models }), { ok: true, tested: models });
    assert.deepEqual(await health(), failed);
    const pushStart = h.pushes.length;
    const before = h.gateway.requests.length;
    assert.deepEqual((await save()).models, models);
    assert.equal(h.gateway.requests.length, before + 1);
    const after = await routes();
    const tested = h.gateway.requests.at(-1)?.model;
    assert.equal(after.find(row => row.model === tested)?.status, 'recovered');
    if (smart) assert.equal(after.find(row => row.model !== tested)?.status, 'isolated');
    const updates = h.pushes.slice(pushStart);
    assert.ok(updates.some(push => push.channel === 'maker:auxiliary-model-health'
      && push.payload.model === tested && push.payload.status === 'recovered'));
    assert.ok(updates.some(push => push.channel === 'app-settings:changed'
      && push.payload.section === 'auxiliary-model-health'));
    assert.deepEqual(await health(), { status: 'ok' });
  });
}

test('while held, test and save are refused before any request and reads write nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first] = await h.pins();
  h.hold();
  const before = h.fingerprint();
  await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:test', { models: [first] }));
  await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:set', { models: [first] }));
  await rejectsWithHold(h.invoke('maker:auxiliary-model-health:dismiss', 'task-1', 1));
  await rejectsWithHold(h.aux.settings.writeAuxiliaryModelSettingsPatch({ models: [first] }));
  await rejectsWithHold(h.aux.settings.resetAuxiliaryModelSettings());
  assert.equal(h.gateway.requests.length, 0);
  assert.equal((await h.invoke<AuxiliaryModelSettingsState>('maker:auxiliary-model-settings:get')).models.length, 0);
  assert.deepEqual(await h.invoke('maker:auxiliary-model-health:get'), { status: 'ok' });
  assert.deepEqual(await h.invoke('maker:auxiliary-model-route-health:get'), []);
  assert.equal(h.modelGroups.refreshes, 1, 'only the read before the hold refreshed the model groups');
  assert.deepEqual(h.fingerprint(), before);
});

for (const release of [false, true]) {
  const crossing = release ? 'held and released again' : 'held';
  test(`a test the profile is ${crossing} during stops before its next send and reports the hold`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await createHarness(t);
    const [first, second] = await h.pins();
    h.gateway.set(async () => {
      h.hold();
      if (release) assert.equal(await h.queue.releaseDesktopHold(), true);
      return { status: 200 };
    });
    await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:test', { models: [first, second] }));
    assert.deepEqual(h.gateway.requests.map(request => request.model), ['fixture/first'], 'no send after the hold began');
  });
}

test('a hold that begins after the last asynchronous check still stops the send', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first] = await h.pins();
  let calls = 0;
  let holdAfter = Infinity;
  h.around.oneShot = { ...h.review.oneShot, requestUtilityText: (maker, prompt, opts) => h.review.oneShot.requestUtilityText(maker, prompt, {
    ...opts,
    beforeDispatch: async route => {
      assert.ok(opts?.beforeDispatch, 'the settings test admits each send');
      const admitted = await opts.beforeDispatch(route);
      if (++calls === holdAfter) h.hold();
      return admitted;
    },
  }) };
  assert.deepEqual(await h.invoke('maker:auxiliary-model-settings:test', { models: [first] }), { ok: true, tested: [first] });
  assert.equal(h.gateway.requests.length, 1);
  holdAfter = calls * 2;
  await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:test', { models: [first] }));
  assert.equal(calls, holdAfter, 'every admission said yes');
  assert.equal(h.gateway.requests.length, 1, 'the fetch port refused in the same step as the send');
});

test('on the Maker one-shot path a hold during the first test stops the second', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const dispatched: unknown[] = [];
  Object.assign(h.maker, {
    listAvailableAgents: () => ['codex'],
    getAgentAuthState: async () => ({ authenticated: true }),
    oneShot: async (_agentKind: string, _prompt: string, opts?: { model?: string; beforeDispatch?: () => Promise<boolean> }) => {
      if (opts?.beforeDispatch && !(await opts.beforeDispatch())) throw new Error('not dispatched');
      dispatched.push(opts?.model);
      if (dispatched.length === 1) h.hold();
      return 'Fixture title';
    },
  });
  await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:test', { models: ['codex-gpt-5.4-mini', 'codex-gpt-5.4-nano'] }));
  assert.equal(dispatched.length, 1, `sent: ${dispatched.join(', ')}`);
});

test('a save the profile is held and released during writes nothing and reports the hold', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first] = await h.pins();
  h.gateway.set(async () => {
    h.hold();
    assert.equal(await h.queue.releaseDesktopHold(), true);
    return { status: 200 };
  });
  await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:set', { models: [first] }));
  assert.equal(h.gateway.requests.length, 1);
  assert.equal(fs.existsSync(h.settingsFile), false, 'the crossed save wrote nothing');
});

test('an answer lost after the Host took the test is RESULT_UNKNOWN and is not sent again', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first] = await h.pins();
  h.gateway.set(async () => {
    h.server.closeAllConnections();
    return { status: 200 };
  });
  const posts = () => h.hostRequests.filter(url => url.includes('auxiliary-model-settings')).length;
  const before = posts();
  const handled = h.handled('maker:auxiliary-model-settings:test');
  await assert.rejects(h.invoke('maker:auxiliary-model-settings:test', { models: [first] }), error => codeOf(error) === 'RESULT_UNKNOWN');
  await handled;
  assert.equal(posts() - before, 1, 'the proxy did not replay the test');
  assert.equal(h.gateway.requests.length, 1, 'the model got one request');
});

test('claude-oauth:status answers from the cache while held, without the CLI or repairing the binding', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  bindNativeProviderAuth('anthropic');
  bindNativeProviderAuth('openai');
  const bindingFile = path.join(h.profileDir, 'native-provider-auth.json');
  fs.renameSync(bindingFile, `${bindingFile}.bak`);
  h.hold();
  const before = h.fingerprint();
  assert.deepEqual(await h.invoke('maker:claude-oauth:status'), { authorized: true });
  await h.invoke('maker:auxiliary-model-settings:get');
  assert.equal(h.claude.refreshes, 0, 'no CLI run while held');
  assert.equal(h.modelGroups.refreshes, 0, 'no model-group refresh while held: it reads the full provider views');
  assert.deepEqual(h.fingerprint(), before, 'the .bak binding is read in place');

  assert.equal(await h.queue.releaseDesktopHold(), true);
  assert.deepEqual(await h.invoke('maker:claude-oauth:status'), { authorized: true });
  assert.equal(h.claude.refreshes, 1, 'released: the desktop answer, refreshed CLI status');
  assert.equal(fs.existsSync(bindingFile), true, 'released: the binding is repaired as on the desktop');
  await h.invoke('maker:auxiliary-model-settings:get');
  assert.equal(h.modelGroups.refreshes, 1, 'released: the read refreshes the model groups first, as on the desktop');
  h.claude.cachedLoggedIn = false;
  assert.deepEqual(await h.invoke('maker:claude-oauth:status'), { authorized: false });
});

const ROUTE_ID = 'fixture-route';
function subscriptionThenManaged(modelId: string, modelName: string): ProviderView[] {
  return ([
    { id: 'openai', name: 'OpenAI', subscriptionAccountPool: 'openai', auth: { method: 'oauth' } },
    { id: 'xd', name: 'Cindy AI', auth: { method: 'managed' } },
  ] as const).map<ProviderView>(view => ({
    ...view, source: 'builtin', connected: true, agents: ['codex'],
    routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'none' } },
    models: { codex: [{ id: modelId, name: modelName, mode: 'chat', contextWindow: 128_000, defaultEffort: null, efforts: [] }] },
  }));
}

test('Host model-group alignment plans and persists local changes via the four local service paths', { timeout: TEST_TIMEOUT_MS }, async t => {
  const model = 'fixture/first';
  const [, template] = subscriptionThenManaged(model, 'Fixture model');
  const providers = ['first', 'second'].map(id => ({
    ...template, id, name: id, auth: { method: 'none' as const },
  }));
  const h = await createHarness(t, { realRoutes: true, providers });
  assert.ok(h.groups);
  const selection = { type: 'route' as const, id: ROUTE_ID };
  const candidates = providers.map(p => ({ agentKind: 'codex' as const, providerId: p.id, model }));
  h.groups.handlers.set({ routes: [{ id: ROUTE_ID, name: 'Alignment', strategy: 'rotate', candidates }] });
  const now = Date.now();
  const sessionIds = Array.from({ length: 4 }, (_, i) => `fixture-alignment-${i}`);
  await getDbClient().drizzle.insert(sessions).values([
    ...sessionIds.map(id => ({ id, createdAt: now, updatedAt: now, lastActivityAt: now, ...candidates[0] })),
    { id: 'old', createdAt: now, updatedAt: now, lastActivityAt: now - 86_401_000, ...candidates[0] },
    { id: 'archive', createdAt: now, updatedAt: now, lastActivityAt: now, archivedAt: now, status: 'archived' as const, ...candidates[0] },
    { id: 'remote', createdAt: now, updatedAt: now, lastActivityAt: now, remoteHostId: 'remote-fixture', ...candidates[0] },
  ]).run();
  for (const id of [...sessionIds, 'old', 'archive', 'remote']) {
    assert.equal(bindModelGroupSession(id, selection, modelGroupCandidateKey(candidates[0])), true);
  }

  const service = createHostService({ modelGroups: h.groups.handlers, profileHold: h.queue.profileHoldReason });
  const request = { routeId: ROUTE_ID };
  const plan = (await service('/api/model-groups/alignment-plan', request)).body as Awaited<ReturnType<typeof h.groups.handlers.alignmentPlan>>;
  assert.equal(plan.total, 4);
  assert.deepEqual(plan.sources.map(item => [item.actual, item.projected]), [[4, 2], [0, 2]]);
  assert.equal(plan.moves.length, 2);
  assert.equal(plan.details?.older, 1);
  assert.deepEqual(plan.details?.actualRatio, [1, 0]);
  assert.deepEqual(plan.details?.targetRatio, [1, 1]);
  assert.deepEqual(plan.details?.proposed.map(task => task.sessionId), plan.moves.map(move => move.sessionId));
  assert.equal(plan.details?.unchanged.length, 2);
  const change = { ...request, planId: plan.planId };
  assert.deepEqual((await service('/api/model-groups/alignment-apply', change)).body, { planId: plan.planId, pending: 2 });
  assert.deepEqual((await service('/api/model-groups/alignment-pending', request)).body, plan.moves.map(move => ({
    sessionId: move.sessionId, planId: plan.planId, targetKey: modelGroupCandidateKey(candidates[1]),
  })));
  const pendingPlan = (await service('/api/model-groups/alignment-plan', request)).body as typeof plan;
  assert.deepEqual(pendingPlan.details?.pending.map(task => [task.sessionId, task.planId]), plan.moves.map(move => [move.sessionId, plan.planId]));
  assert.deepEqual(pendingPlan.details?.sources.map(source => [source.actual, source.projected]), [[4, 2], [0, 2]]);
  for (const move of plan.moves) {
    assert.deepEqual(h.groups.projectBinding(move.sessionId, candidates[0])?.alignmentTarget, candidates[1]);
  }
  for (const id of ['fixture-alignment-extra-1', 'fixture-alignment-extra-2']) {
    await getDbClient().drizzle.insert(sessions).values({
      id, createdAt: now, updatedAt: now, lastActivityAt: now, ...candidates[0],
    }).run();
    assert.equal(bindModelGroupSession(id, selection, modelGroupCandidateKey(candidates[0])), true);
  }
  const additionalPlan = (await service('/api/model-groups/alignment-plan', request)).body as typeof plan;
  assert.equal(additionalPlan.moves.length, 1);
  assert.deepEqual(additionalPlan.details?.sources.map(source => [source.actual, source.projected]), [[6, 3], [0, 3]]);
  assert.deepEqual((await service('/api/model-groups/alignment-undo', change)).body, { undone: 2 });
  assert.deepEqual((await service('/api/model-groups/alignment-pending', request)).body, []);
  h.hold();
  await assert.rejects(service('/api/model-groups/alignment-apply', change), { code: 'PRECONDITION_FAILED' });
});

test('Host alignment excludes manual and pinned tasks, counts deferred route choices, and explains small windows', { timeout: TEST_TIMEOUT_MS }, async t => {
  const model = 'fixture/first';
  const [, template] = subscriptionThenManaged(model, 'Fixture model');
  const providers = [128_000, 24_000].map((contextWindow, i) => ({
    ...template, id: i ? 'second' : 'first', auth: { method: 'none' as const },
    models: { codex: template.models.codex!.map(entry => ({ ...entry, contextWindow })) },
  }));
  const h = await createHarness(t, { realRoutes: true, providers });
  assert.ok(h.groups);
  const selection = { type: 'route' as const, id: ROUTE_ID };
  const candidates = providers.map(p => ({ agentKind: 'codex' as const, providerId: p.id, model }));
  h.groups.handlers.set({ routes: [{ id: ROUTE_ID, name: 'Alignment', strategy: 'rotate', candidates }] });
  const now = Date.now();
  const settled = ['unknown-1', 'unknown-2', 'unknown-3', 'unknown-4'];
  const bound = [...settled, 'manual', 'changed-route'];
  await getDbClient().drizzle.insert(sessions).values(
    [...bound, 'deferred', 'pinned', 'remote-deferred'].map(id => ({
      id, createdAt: now, updatedAt: now, lastActivityAt: now, ...candidates[0], contextTokens: 0, contextWindow: 128_000,
      ...(id === 'remote-deferred' ? { remoteHostId: 'remote-fixture' } : {}),
    })),
  ).run();
  for (const id of bound) assert.equal(bindModelGroupSession(id, selection, modelGroupCandidateKey(candidates[0])), true);
  assert.equal(bindModelGroupSession('pinned', { ...selection, deviceId: 'pinned-device' }, modelGroupCandidateKey(candidates[0])), true);
  const choices = createSessionModelChoiceStore(getDbClient);
  await choices.write('deferred', { kind: 'route', selection, options: {} });
  await choices.write('remote-deferred', { kind: 'route', selection, options: {} });
  await choices.write('changed-route', { kind: 'route', selection: { ...selection, id: 'another-route' }, options: {} });
  await choices.write('manual', {
    kind: 'manual', intent: { targetAgentKind: 'codex', providerId: 'first', model, targetAgentDeviceId: 'specific-device' },
  });
  const plan = await h.groups.handlers.alignmentPlan({ routeId: ROUTE_ID });
  assert.equal(plan.total, 5);
  assert.equal(plan.unassigned, 1);
  assert.deepEqual(plan.sources.map(item => item.actual), [4, 0]);
  assert.deepEqual(plan.moves, []);
  assert.deepEqual(plan.blocked, ['context']);
});

test('Host alignment scopes time, archive and task ownership before computing distribution', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  const now = Date.now();
  const since = now - MODEL_GROUP_ALIGNMENT_WINDOW_MS;
  const a = { agentKind: 'codex' as const, providerId: 'boundary-a', model: 'boundary' };
  const b = { ...a, providerId: 'boundary-b' };
  const off = { ...b, providerId: 'boundary-off', off: true };
  const selection = { id: ROUTE_ID, type: 'route' as const };
  const other = { ...selection, id: 'other-alignment-route' };
  h.groups.handlers.set({ routes: [
    { id: selection.id, name: 'Boundary', strategy: 'weighted', candidates: [a, b, off] },
    { id: other.id, name: 'Other', strategy: 'weighted', candidates: [a, b] },
  ] });
  const fixture = [
    { id: 'alignment-edge', lastActivityAt: since, lastTurnEndedAt: since },
    { id: 'alignment-old', lastActivityAt: since - 1 },
    { id: 'alignment-fresh', lastActivityAt: since - 1, lastTurnEndedAt: since + 1 },
    { id: 'alignment-archived', archivedAt: now },
    { id: 'alignment-ssh', remoteHostId: 'test-host' },
    { id: 'alignment-other-device', agentDeviceId: 'test-device' },
    { id: 'alignment-other-route' },
    { id: 'alignment-off', providerId: off.providerId },
  ];
  await getDbClient().drizzle.insert(sessions).values(fixture.map(entry => ({
    ...a, createdAt: now, updatedAt: now, lastActivityAt: now - 1, ...entry,
  }))).run();
  for (const row of fixture) {
    assert.equal(bindModelGroupSession(row.id, row.id === 'alignment-other-route' ? other : selection,
      modelGroupCandidateKey(row.id === 'alignment-off' ? off : { ...a, agentDeviceId: row.agentDeviceId })), true);
  }
  const runtime = createModelGroupAlignmentRuntime({
    scope: () => 'owner', profileHeld: () => false, refresh: async () => {}, now: () => now,
    running: () => new Set(),
    candidateFacts: async route => route.candidates.map(candidate => ({
      available: true, modelName: candidate.model, sourceName: candidate.providerId, windows: null, contextWindow: 128_000,
    })),
  });
  const plan = await runtime.plan(selection.id);
  assert.equal(plan.total, 3);
  assert.equal(plan.unassigned, 1);
  assert.equal(plan.details.otherComputers, 1);
  assert.deepEqual(plan.sources.map(source => source.actual), [1, 0, 1]);
  assert.equal(plan.moves.some(move => move.sessionId === 'alignment-off'), true);
  assert.equal((await runtime.plan(other.id)).total, 1);
});

test('Host alignment refuses stale decisions and reports blocked targets without touching other routes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  const now = Date.now();
  const a = { agentKind: 'codex' as const, providerId: 'alignment-a', model: 'fixture' };
  const b = { ...a, providerId: 'alignment-b' };
  const claude = { ...a, providerId: 'alignment-claude', agentKind: 'cc' as const };
  const remote = { ...b, providerId: 'alignment-remote', agentDeviceId: 'another-device' };
  const off = { ...b, providerId: 'alignment-off', off: true };
  const selection = { id: ROUTE_ID, type: 'route' as const };
  const other = { ...selection, id: 'other-alignment-route' };
  const routes = (candidate: { agentKind: 'codex' | 'cc'; providerId: string; model: string; weight?: number }) => [
    { id: selection.id, name: 'Routing', strategy: 'weighted' as const, candidates: [a, candidate, remote, off] },
    { id: other.id, name: 'Separate', strategy: 'weighted' as const, candidates: [a, b] },
  ];
  h.groups.handlers.set({ routes: routes(b) });
  const ids = Array.from({ length: 8 }, (_, i) => `change-fixture-${i}`);
  await getDbClient().drizzle.insert(sessions).values(ids.map(id => ({
    id, ...a, contextTokens: 10, createdAt: now, updatedAt: now, lastActivityAt: now - 1,
  }))).run();
  for (const [i, id] of ids.entries()) assert.equal(bindModelGroupSession(id, i < 4 ? selection : other, modelGroupCandidateKey(a)), true);
  let limited = false;
  let manualId: string | null = null;
  const runtime = createModelGroupAlignmentRuntime({
    scope: () => 'owner', profileHeld: () => false, refresh: async () => {}, now: () => now,
    running: () => new Set(),
    pendingTarget: id => id === manualId ? { ...a, pickedKey: null } : null,
    candidateFacts: async route => route.candidates.map(candidate => ({
      available: true, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 128_000,
      windows: limited && candidate.providerId === b.providerId ? [{ usedPercent: 100, resetAtMs: now + 60_000, windowMs: 3600_000 }] : null,
    })),
  });
  const choices = await runtime.plan(selection.id);
  assert.equal(choices.moves.length, 2);
  const displaced = choices.moves[0].sessionId;
  assert.ok(ids.slice(0, 4).includes(displaced));
  assert.deepEqual(choices.sources.map(item => item.key), [modelGroupCandidateKey(a), modelGroupCandidateKey(b), modelGroupCandidateKey(remote), modelGroupCandidateKey(off)]);
  assert.ok(choices.moves.every(move => move.to !== modelGroupCandidateKey(off)));

  assert.equal(bindModelGroupSession(displaced, selection, modelGroupCandidateKey(b)), true);
  await assert.rejects(runtime.apply(selection.id, choices.planId), { code: 'PRECONDITION_FAILED' });
  assert.equal(bindModelGroupSession(displaced, selection, modelGroupCandidateKey(a)), true);
  const rebound = await runtime.plan(selection.id);
  manualId = rebound.moves[0].sessionId;
  await assert.rejects(runtime.apply(selection.id, rebound.planId), { code: 'PRECONDITION_FAILED' });
  manualId = null;

  h.groups.handlers.set({ routes: routes({ ...b, weight: 2 }) });
  await assert.rejects(runtime.apply(selection.id, rebound.planId), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await runtime.pending(selection.id), []);
  h.groups.handlers.set({ routes: routes(b) });
  limited = true;
  assert.deepEqual((await runtime.plan(selection.id)).blocked, ['unavailable']);
  limited = false;
  h.groups.handlers.set({ routes: routes(claude) });
  assert.deepEqual((await runtime.plan(selection.id)).blocked, ['engine']);

  h.groups.handlers.set({ routes: routes(b) });
  const first = await runtime.plan(selection.id);
  const second = await runtime.plan(other.id);
  await runtime.apply(selection.id, first.planId);
  await runtime.apply(other.id, second.planId);
  assert.equal(runtime.undo(selection.id, second.planId).undone, 0);
  assert.equal(runtime.undo(selection.id, first.planId).undone, 2);
  assert.equal((await runtime.pending(other.id)).length, 2);
});

const alignmentFixtureNow = Date.now();
const alignmentRoute = { type: 'route' as const, id: ROUTE_ID };
const alignmentA = { agentKind: 'codex' as const, providerId: 'fixture-align-a', model: 'fixture-model' };
const alignmentB = { ...alignmentA, providerId: 'fixture-align-b' };

function alignmentRuntime(overrides: Partial<Parameters<typeof createModelGroupAlignmentRuntime>[0]> = {}) {
  return createModelGroupAlignmentRuntime({
    scope: activeOwnerScopeKey, profileHeld: () => false, now: () => alignmentFixtureNow,
    refresh: async () => {}, running: () => new Set(),
    candidateFacts: async route => route.candidates.map(candidate => ({
      available: true, modelName: candidate.model, sourceName: candidate.providerId, windows: null, contextWindow: 128_000,
    })),
    ...overrides,
  });
}

async function insertAlignmentTasks(prefix: string, count: number, candidate: ModelGroupCandidate,
  selection = alignmentRoute, picked = candidate, window = 128_000, tokens = 20) {
  const ids = Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
  await getDbClient().drizzle.insert(sessions).values(ids.map(id => ({
    id, providerId: candidate.providerId, model: candidate.model, agentKind: candidate.agentKind,
    createdAt: alignmentFixtureNow, updatedAt: alignmentFixtureNow, lastActivityAt: alignmentFixtureNow - 1,
    contextWindow: window, contextTokens: tokens,
  }))).run();
  for (const id of ids) assert.equal(bindModelGroupSession(id, selection, modelGroupCandidateKey(picked), alignmentFixtureNow), true);
  return ids;
}

test('Desktop Host forwarding keeps the selected alignment activity and expiry window', { timeout: TEST_TIMEOUT_MS }, async t => {
  const model = 'fixture/first';
  const [, template] = subscriptionThenManaged(model, 'Fixture model');
  const providers = ['first', 'second'].map(id => ({
    ...template, id, name: id, auth: { method: 'none' as const },
  }));
  const h = await createHarness(t, { realRoutes: true, providers });
  assert.ok(h.groups);
  const candidates = providers.map(p => ({ agentKind: 'codex' as const, providerId: p.id, model }));
  h.groups.handlers.set({ routes: [{ id: ROUTE_ID, name: 'Alignment', strategy: 'rotate', candidates }] });
  const day = MODEL_GROUP_ALIGNMENT_WINDOW_MS;
  for (const days of [0.5, 2, 5]) {
    const ids = await insertAlignmentTasks(`window-${days}`, 2, candidates[0], { type: 'route', id: ROUTE_ID });
    for (const id of ids) {
      await getDbClient().drizzle.update(sessions).set({ lastActivityAt: alignmentFixtureNow - days * day })
        .where(eq(sessions.id, id)).run();
    }
  }
  const service = createHostService({ modelGroups: h.groups.handlers, profileHold: h.queue.profileHoldReason });
  const forward = (action: 'plan' | 'apply', request: object) => {
    const channel = HOST_CONTRACT_CHANNELS.find(item => item.desktopChannel === `model-groups:alignment-${action}`);
    assert.ok(channel?.body);
    const body = channel.body([request]);
    assert.ok(body && typeof body === 'object');
    return service(channel.hostPath, body);
  };
  const request = { routeId: ROUTE_ID };
  type Plan = Awaited<ReturnType<typeof h.groups.handlers.alignmentPlan>>;
  const defaultPlan = (await forward('plan', request)).body as Plan;
  const three = (await forward('plan', { ...request, activityWindow: '3' })).body as Plan;
  const seven = (await forward('plan', { ...request, activityWindow: '7' })).body as Plan;
  assert.deepEqual([defaultPlan.total, three.total, seven.total], [2, 4, 6]);
  const earliest = Date.now() + 7 * day;
  assert.deepEqual((await forward('apply', { ...request, planId: seven.planId, activityWindow: '7' })).body,
    { planId: seven.planId, pending: 3 });
  const latest = Date.now() + 7 * day;
  for (const move of seven.moves) {
    const expiresAt = readModelGroupSessionBinding(move.sessionId)?.alignment?.expiresAt;
    assert.ok(expiresAt !== undefined && earliest <= expiresAt && expiresAt <= latest);
  }
});

test('Host alignment composes an automatic parent across model children and writes only eligible child targets', { timeout: TEST_TIMEOUT_MS }, async t => {
  const model = 'fixture/shared';
  const [, template] = subscriptionThenManaged(model, 'Fixture model');
  const names = ['align-parent-a', 'align-parent-b', 'align-parent-c'];
  const providers = names.map((id, index) => ({
    ...template, id, name: id, logoKind: 'openai' as const, auth: { method: 'none' as const },
    models: { codex: [
      ...template.models.codex!,
      ...(index === 2 ? [] : template.models.codex!.map(entry => ({ ...entry, id: 'fixture/second-child' }))),
    ] },
  }));
  const h = await createHarness(t, { realRoutes: true, providers });
  assert.ok(h.groups);
  await h.groups.handlers.get({ includeSourceRoutes: true });
  writeModelGroupsConfig({ routes: [], autoStrategy: { 'auto:openai': 'rotate' } });
  const config = await h.groups.handlers.get({ includeSourceRoutes: true });
  const parent = config.sourceRoutes?.find(item => item.id === 'auto:openai');
  assert.ok(parent);
  assert.equal(parent.sources.length, 3);
  const children = config.routes.filter(item => item.parent?.id === parent.id);
  assert.equal(children.length, 2);
  for (const child of children) {
    const candidate = child.candidates.find(item => item.providerId === names[0]);
    assert.ok(candidate);
    await insertAlignmentTasks(child.id, 4, candidate, { type: 'route', id: child.id });
  }
  let reads = 0;
  const runtime = alignmentRuntime({ candidateFacts: async route => {
    reads++;
    return route.candidates.map(candidate => ({
      available: true, modelName: candidate.model, sourceName: candidate.providerId, windows: null, contextWindow: 128_000,
    }));
  } });
  const plan = await runtime.plan(parent.id);
  assert.equal(reads, 2);
  assert.equal(plan.total, 8);
  assert.deepEqual(plan.sources.map(source => source.actual).sort((a, b) => b - a), [8, 0, 0]);
  assert.equal(plan.moves.length, 5);
  for (const move of plan.moves) {
    const child = children.find(item => move.sessionId.startsWith(item.id));
    assert.ok(child?.candidates.some(item => modelGroupCandidateKey(item) === move.targetKey));
  }
  assert.equal((await runtime.apply(parent.id, plan.planId)).pending, plan.moves.length);
  assert.deepEqual((await runtime.pending(parent.id)).map(item => item.targetKey).sort(), plan.moves.map(item => item.targetKey).sort());
  assert.equal((await runtime.plan(parent.id)).aligned, true);
});

test('Host alignment accepts either whole-task distribution of three tasks across equal shares', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  h.groups.handlers.set({ routes: [{ id: ROUTE_ID, name: 'Equal shares', strategy: 'rotate', candidates: [alignmentA, alignmentB] }] });
  const [taskId] = await insertAlignmentTasks('on-a', 2, alignmentA);
  await insertAlignmentTasks('on-b', 1, alignmentB);
  const runtime = alignmentRuntime();
  const before = await runtime.plan(ROUTE_ID);
  assert.deepEqual(before.sources.map(source => source.actual), [2, 1]);
  assert.equal(before.aligned, true);
  assert.deepEqual(before.moves, []);
  await getDbClient().drizzle.update(sessions).set({ providerId: alignmentB.providerId }).where(eq(sessions.id, taskId)).run();
  assert.equal(bindModelGroupSession(taskId, alignmentRoute, modelGroupCandidateKey(alignmentB)), true);
  const after = await runtime.plan(ROUTE_ID);
  assert.deepEqual(after.sources.map(source => source.actual), [1, 2]);
  assert.equal(after.aligned, true);
  assert.deepEqual(after.moves, []);
});

test('Host alignment uses a task account override even when the stored pick was a generic route', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  const original = { ...alignmentA, providerId: 'openai' };
  const a = { ...original, accountId: 'fixture-route-account' };
  const b = { ...original, accountId: 'default' };
  h.groups.handlers.set({ routes: [{ id: ROUTE_ID, name: 'Accounts', strategy: 'rotate', candidates: [a, b] }] });
  const ids = await insertAlignmentTasks('account-override', 4, a, alignmentRoute, original);
  bindNativeProviderAuth('openai');
  await updatePool('openai', pool => pool);
  await writeAccountBindings(ids.map(id => `task:${id}`), 'openai', b.accountId);
  const throughHost = await h.groups.handlers.alignmentPlan({ routeId: ROUTE_ID });
  assert.deepEqual(throughHost.sources.map(source => source.actual), [0, 4]);
  const calls: string[] = [];
  const runtime = alignmentRuntime({ taskAccount: (id, providerId) => {
    assert.equal(providerId, 'openai');
    calls.push(id);
    return b.accountId;
  } });
  const plan = await runtime.plan(ROUTE_ID);
  assert.deepEqual(calls.sort(), ids.sort());
  assert.deepEqual(plan.sources.map(source => source.actual), [0, 4]);
  assert.deepEqual(plan.moves.map(move => move.targetKey), [modelGroupCandidateKey(a), modelGroupCandidateKey(a)]);
  assert.deepEqual(await runtime.apply(ROUTE_ID, plan.planId), { planId: plan.planId, pending: 2 });
  const pendingPlan = await runtime.plan(ROUTE_ID);
  assert.deepEqual(pendingPlan.details?.sources.map(source => [source.actual, source.projected]), [[0, 2], [4, 2]]);
});

test('a native ACP session does not change the task-account alignment plan', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  const native = { agentKind: 'acp' as const, providerId: 'acp-plugin:fixture:engine', model: 'default', accountId: 'default' };
  const pinned = { ...native, accountId: 'manual-b' };
  h.groups.handlers.set({ routes: [{ id: ROUTE_ID, name: 'Accounts', strategy: 'rotate', candidates: [native, pinned] }] });
  await insertAlignmentTasks('native-alignment', 4, pinned);
  const sdkSessionId = 'native-alignment-session';
  const runtime = alignmentRuntime({
    taskAccount: (_id, _providerId, nativeId?: string | null) => nativeId === sdkSessionId ? native.accountId : pinned.accountId,
  });
  const before = await runtime.plan(ROUTE_ID);
  assert.equal(before.moves.length, 2);
  await getDbClient().drizzle.update(sessions).set({ sdkSessionId }).where(eq(sessions.id, before.moves[0].sessionId)).run();
  assert.deepEqual(await runtime.plan(ROUTE_ID), before);
});

test('Host alignment falls back to a generic provider source and stops when the route or its owner disappears', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  const runtime = alignmentRuntime({ taskAccount: () => 'fixture-account-not-expanded' });
  h.groups.handlers.set({ routes: [{ id: ROUTE_ID, name: 'Generic account', strategy: 'rotate', candidates: [alignmentA, alignmentB] }] });
  await insertAlignmentTasks('generic-account', 4, alignmentA);
  const plan = await runtime.plan(ROUTE_ID);
  assert.deepEqual(plan.sources.map(source => source.actual), [4, 0]);
  assert.equal(plan.moves[0]?.targetKey, modelGroupCandidateKey(alignmentB));
  await assert.rejects(runtime.plan('removed-route'), { code: 'PRECONDITION_FAILED' });
  let scope = activeOwnerScopeKey();
  const interrupted = alignmentRuntime({
    scope: () => scope,
    refresh: async () => { scope = 'generation-advanced'; },
  });
  await assert.rejects(interrupted.apply(ROUTE_ID, plan.planId), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await runtime.pending(ROUTE_ID), []);
});

test('Host alignment keeps ACP in its own provider and requires a usable window', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  const a = { agentKind: 'acp' as const, providerId: 'acp-plugin:fixture:engine', model: 'large' };
  const b = { ...a, model: 'small' };
  const otherEngine = { ...a, providerId: 'acp-plugin:fixture:other' };
  const claude = { ...alignmentB, agentKind: 'cc' as const };
  const set = (candidates: ModelGroupCandidate[]) => h.groups!.handlers.set({ routes: [{
    id: ROUTE_ID, name: 'Plugin', strategy: 'rotate', candidates,
  }] });
  await insertAlignmentTasks('acp-window', 4, a, alignmentRoute, a, 128_000, 0);
  set([a, otherEngine, alignmentB, claude]);
  let targetWindow: number | undefined;
  const runtime = alignmentRuntime({ candidateFacts: async route => route.candidates.map(candidate => ({
    available: true, modelName: candidate.model, sourceName: candidate.providerId, windows: null,
    contextWindow: candidate.model === b.model ? targetWindow : undefined,
  })) });
  const incompatible = await runtime.plan(ROUTE_ID);
  assert.equal(incompatible.moves.length, 0);
  assert.deepEqual(incompatible.blocked, ['engine']);
  set([a, b]);
  assert.deepEqual((await runtime.plan(ROUTE_ID)).blocked, ['context']);
  targetWindow = 24_000;
  assert.deepEqual((await runtime.plan(ROUTE_ID)).blocked, ['context']);
  targetWindow = 128_000;
  assert.equal((await runtime.plan(ROUTE_ID)).moves[0]?.targetKey, modelGroupCandidateKey(b));
});

test('Host alignment rejects a stale owner plan and never projects another owner’s pending bindings', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  const config = { routes: [{ id: ROUTE_ID, name: 'Owner scope', strategy: 'rotate' as const, candidates: [alignmentA, alignmentB] }] };
  const runtime = alignmentRuntime();
  const layout = hostRuntimeLayout();
  const otherOwner = 'other-alignment-owner';
  const originalDb = getDbClient();
  const originalPath = ownerScopedUserDataPath('model-group-session-bindings.json');
  h.groups.handlers.set(config);
  await insertAlignmentTasks('same-ids', 6, alignmentA);
  const previous = await runtime.plan(ROUTE_ID);
  const pending = await runtime.apply(ROUTE_ID, previous.planId);
  assert.equal(pending.pending, 3);
  const originalBytes = fs.readFileSync(originalPath, 'utf8');
  const opened = await openOwnerDatabase({
    userDataDir: h.profileDir, ownerId: otherOwner, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const otherDb = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  try {
    configureHostOwner({ userDataDir: h.profileDir, ownerId: otherOwner });
    setCurrentDbClient(otherDb, otherOwner);
    assert.deepEqual(await runtime.pending(ROUTE_ID), []);
    await assert.rejects(runtime.plan(ROUTE_ID), { code: 'PRECONDITION_FAILED' });
    h.groups.handlers.set(config);
    await insertAlignmentTasks('same-ids', 6, alignmentA);
    const current = await runtime.plan(ROUTE_ID);
    assert.deepEqual(current.moves, previous.moves);
    assert.notEqual(current.planId, previous.planId);
    await assert.rejects(runtime.apply(ROUTE_ID, previous.planId), { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(await runtime.pending(ROUTE_ID), []);
    assert.equal(fs.readFileSync(originalPath, 'utf8'), originalBytes);
  } finally {
    configureHostOwner({ userDataDir: h.profileDir, ownerId: OWNER });
    setCurrentDbClient(originalDb, OWNER);
    await otherDb.dispose();
  }
  assert.equal((await runtime.pending(ROUTE_ID)).length, 3);
});

test('Host alignment persists complete batches when apply, undo, and a route change interleave', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  h.groups.handlers.set({ routes: [{ id: ROUTE_ID, name: 'Races', strategy: 'rotate', candidates: [alignmentA, alignmentB] }] });
  await insertAlignmentTasks('apply-race', 6, alignmentA);
  const file = ownerScopedUserDataPath('model-group-session-bindings.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).bindings as Record<string, { alignment?: unknown; pickedKey: string }>;
  const markings = () => Object.values(read()).filter(binding => binding.alignment).length;
  const runtime = alignmentRuntime();
  const original = await runtime.plan(ROUTE_ID);
  const results = await Promise.allSettled([runtime.apply(ROUTE_ID, original.planId), runtime.apply(ROUTE_ID, original.planId)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(markings(), 3);
  const stale = runtime.apply(ROUTE_ID, original.planId);
  const staleAssertion = assert.rejects(stale, { code: 'PRECONDITION_FAILED' });
  assert.equal(runtime.undo(ROUTE_ID, original.planId).undone, 3);
  await staleAssertion;
  assert.equal(markings(), 0);

  let liveReads = 0;
  const moved = original.moves[1].sessionId;
  const race = alignmentRuntime({ running: () => {
    if (++liveReads === 1) assert.equal(bindModelGroupSession(moved, alignmentRoute, modelGroupCandidateKey(alignmentB), alignmentFixtureNow + 1), true);
    return new Set();
  } });
  const next = await runtime.plan(ROUTE_ID);
  await assert.rejects(race.apply(ROUTE_ID, next.planId), { code: 'PRECONDITION_FAILED' });
  assert.equal(markings(), 0);
  assert.equal(read()[moved].pickedKey, modelGroupCandidateKey(alignmentB));

  let reads = 0;
  const newest = await runtime.plan(ROUTE_ID);
  const started = alignmentRuntime({ running: () => new Set(++reads === 1 ? [newest.moves[0].sessionId] : []) });
  await assert.rejects(started.apply(ROUTE_ID, newest.planId), { code: 'PRECONDITION_FAILED' });
  assert.equal(markings(), 0);
});

test('Host session reads and binding updates both project the live account for an automatic route', { timeout: TEST_TIMEOUT_MS }, async t => {
  const model = 'gpt-5.5';
  const [subscription, managed] = subscriptionThenManaged(model, 'Fixture model');
  const providers: ProviderView[] = [
    { ...subscription, logoKind: 'openai' },
    { ...managed, id: 'openai-api-fixture', logoKind: 'openai', auth: { method: 'apiKey' },
      routing: { codex: { upstream: 'https://api-fixture.example.invalid', authStrategy: 'none' } } },
  ];
  const h = await createHarness(t, { realRoutes: true, providers });
  assert.ok(h.groups);
  bindNativeProviderAuth('openai');
  await updatePool('openai', pool => pool);
  const config = await h.groups.handlers.get({ includeSourceRoutes: true });
  const route = config.routes.find(item => item.parent?.id === 'auto:openai'
    && item.candidates.some(candidate => candidate.providerId === 'openai' && candidate.model === model));
  assert.ok(route, 'fixture builds an automatic OpenAI route');
  const sessionId = 'account-projection';
  const target = { agentKind: 'codex' as const, providerId: 'openai', model };
  await getDbClient().drizzle.insert(sessions).values({ id: sessionId, createdAt: 1, updatedAt: 1, ...target }).run();
  const recorded = 'cindy-abcdef123456-12345678-1234-1234-1234-123456789abc';
  assert.equal(bindModelGroupSession(sessionId, { type: 'route', id: route.id },
    modelGroupCandidateKey({ ...target, accountId: recorded })), true);
  assert.equal(h.groups.projectBinding(sessionId, target)?.currentAccountId, recorded);

  await writeAccountBindings([`task:${sessionId}`], 'openai', 'default');
  assert.equal(h.groups.projectBinding(sessionId, target)?.currentAccountId, 'default');
  assert.equal((await h.groups.handlers.getSessionBinding({ sessionId }))?.currentAccountId, 'default');

  const sdkSessionId = 'native-account-projection';
  await getDbClient().drizzle.update(sessions).set({ sdkSessionId }).where(eq(sessions.id, sessionId)).run();
  await writeAccountBindings([`native:${sdkSessionId}`], 'openai', recorded);
  assert.equal((await h.groups.handlers.getSessionBinding({ sessionId }))?.currentAccountId, recorded);
  const resumed = { ...target, sdkSessionId };
  assert.equal(h.groups.projectBinding(sessionId, resumed)?.currentAccountId, recorded);

  assert.ok(route.parent);
  const pausedConfig = await h.groups.handlers.set({
    autoSwitchOff: [route.parent.id],
    autoSources: { [route.parent.id]: [{ providerId: 'openai', off: true }] },
  });
  const pausedRoute = pausedConfig.sourceRoutes?.find(item => item.id === route.parent?.id);
  assert.ok(pausedRoute?.sources.some(source => source.providerId === 'openai' && source.off));
  const paused = h.groups.projectBinding(sessionId, resumed);
  assert.equal(paused?.autoSwitch, false);
  assert.equal(paused?.currentAccountId, recorded);

  const switched = 'cindy-abcdef123456-22345678-1234-1234-1234-123456789abc';
  await writeAccountBindings([`native:${sdkSessionId}`], 'openai', switched);
  assert.equal(h.groups.projectBinding(sessionId, resumed)?.currentAccountId, switched);
  assert.equal((await h.groups.handlers.getSessionBinding({ sessionId }))?.currentAccountId, switched);
  assert.equal(readAccountBinding(`task:${sessionId}`, 'openai')?.accountId, 'default');
  assert.equal(readModelGroupSessionBinding(sessionId)?.pickedKey, modelGroupCandidateKey({ ...target, accountId: recorded }));
});

test('Host serializes a confirmed account bind and a later detach with task sends', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  const { handlers } = h.groups;
  bindNativeProviderAuth('openai');
  await updatePool('openai', pool => pool);
  const sessionId = 'serialized-bind';
  const target = { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.5' };
  await getDbClient().drizzle.insert(sessions).values({ id: sessionId, createdAt: 1, updatedAt: 1, ...target }).run();
  const bind = () => handlers.bindSession({
    sessionId, selection: { type: 'route', id: ROUTE_ID }, route: { ...target, accountId: 'default' }, confirmBinding: true,
  });
  const [receipt, detached] = await Promise.all([bind(), handlers.unbindSession({ sessionId })]);
  assert.equal(receipt?.deferred, false);
  assert.equal(detached.unbound, true);
  assert.equal(await readModelGroupRoutedAccount(sessionId, 'openai'), undefined);

  const release = await acquireSendToSessionLock(sessionId);
  const rejected = assert.rejects(bind(), { code: 'PRECONDITION_FAILED' });
  try {
    h.hold();
    assert.equal(await h.queue.releaseDesktopHold(), true);
  } finally {
    release();
  }
  await rejected;
  assert.equal(await readModelGroupRoutedAccount(sessionId, 'openai'), undefined);
});

for (const transition of ['bind', 'restore']) {
  test(`Host stops the account ${transition} when Desktop takes the profile during lock acquisition`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await createHarness(t, { realRoutes: true });
    assert.ok(h.groups);
    bindNativeProviderAuth('openai');
    await updatePool('openai', pool => pool);
    const sessionId = 'hold-at-write';
    const target = { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.5' };
    await getDbClient().drizzle.insert(sessions).values({ id: sessionId, createdAt: 1, updatedAt: 1, ...target }).run();
    const file = ownerScopedUserDataPath('subscription-accounts.json');
    const open = fs.promises.open;
    let locks = 0;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (args[0] === file + '.lock' && ++locks === (transition === 'bind' ? 1 : 2)) h.hold();
      return handle;
    });
    const rename = fs.renameSync;
    let writesDuringHold = 0;
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === file && h.queue.isHeldForDesktop()) writesDuringHold++;
      if (to === ownerScopedUserDataPath('model-group-session-bindings.json')) throw new Error('Route write failed');
      return rename(from, to);
    });
    await assert.rejects(h.groups.handlers.bindSession({
      sessionId, selection: { type: 'route', id: ROUTE_ID }, route: { ...target, accountId: 'default' }, confirmBinding: true,
    }), { code: 'PRECONDITION_FAILED' });
    assert.equal(h.queue.isHeldForDesktop(), true);
    assert.equal(writesDuringHold, 0);
    assert.equal(readSessionBoundSubscriptionAccount(sessionId, 'openai'), transition === 'bind' ? undefined : 'default');
    assert.equal(await readModelGroupRoutedAccount(sessionId, 'openai'), undefined);
  });
}

test('Host retires a mismatched native session before confirming the task account', { timeout: TEST_TIMEOUT_MS }, async t => {
  const sessionId = 'cold-resume';
  const sdkSessionId = 'previous-native';
  const previous = 'cindy-abcdef123456-12345678-1234-1234-1234-123456789abc';
  let attempts = 0;
  const h = await createHarness(t, { realRoutes: true, rebuildForAccountChange: async (id, assertCurrent) => {
    assertCurrent();
    assert.equal(id, sessionId);
    assert.equal(readSessionBoundSubscriptionAccount(id, 'openai'), previous);
    assert.equal(await readModelGroupRoutedAccount(id, 'openai'), undefined);
    if (++attempts === 2) await getDbClient().drizzle.update(sessions).set({ sdkSessionId: null }).where(eq(sessions.id, id)).run();
  } });
  assert.ok(h.groups);
  bindNativeProviderAuth('openai');
  await updatePool('openai', pool => pool);
  const target = { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.5' };
  await getDbClient().drizzle.insert(sessions).values({ id: sessionId, sdkSessionId, createdAt: 1, updatedAt: 1, ...target }).run();
  await writeAccountBindings([`task:${sessionId}`, `native:${sdkSessionId}`], 'openai', previous);
  const bind = () => h.groups!.handlers.bindSession({
    sessionId, selection: { type: 'route', id: ROUTE_ID }, route: { ...target, accountId: 'default' }, confirmBinding: true,
  });
  assert.equal(await bind(), undefined);
  assert.equal(readSessionBoundSubscriptionAccount(sessionId, 'openai'), previous);
  assert.equal((await bind())?.deferred, false);
  assert.equal(readSessionBoundSubscriptionAccount(sessionId, 'openai'), 'default');
  assert.equal(readAccountBinding(`native:${sdkSessionId}`, 'openai')?.accountId, previous);
});

test('Host confirms only an account applied to the task, including replacement', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  assert.ok(h.groups);
  bindNativeProviderAuth('openai');
  await updatePool('openai', pool => pool);
  const sessionId = 'account-replacement';
  const target = { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.5' };
  await getDbClient().drizzle.insert(sessions).values({ id: sessionId, createdAt: 1, updatedAt: 1, ...target }).run();
  const selection = { type: 'route' as const, id: ROUTE_ID };
  const bind = (accountId: string) => h.groups!.handlers.bindSession({
    sessionId, selection, route: { ...target, accountId }, confirmBinding: true,
  });
  assert.equal(await bind('removed'), undefined);
  assert.equal(await readModelGroupRoutedAccount(sessionId, 'openai'), undefined);
  const previous = 'cindy-abcdef123456-12345678-1234-1234-1234-123456789abc';
  const file = ownerScopedUserDataPath('model-group-session-bindings.json');
  const rename = fs.renameSync;
  const failWrite = () => t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === file) throw new Error('Route storage unavailable');
    return rename(from, to);
  });
  const first = failWrite();
  await assert.rejects(bind('default'), { code: 'PRECONDITION_FAILED' });
  first.mock.restore();
  assert.equal(readSessionBoundSubscriptionAccount(sessionId, 'openai'), undefined);
  await writeAccountBindings([`task:${sessionId}`], 'openai', previous);
  assert.equal(bindModelGroupSession(sessionId, selection, modelGroupCandidateKey({ ...target, accountId: previous })), true);
  const replacement = failWrite();
  await assert.rejects(bind('default'), { code: 'PRECONDITION_FAILED' });
  replacement.mock.restore();
  assert.equal(readSessionBoundSubscriptionAccount(sessionId, 'openai'), previous);
  assert.equal(await readModelGroupRoutedAccount(sessionId, 'openai'), previous);
  assert.deepEqual(await bind('default'), {
    deferred: false, sessionId, selection, pickedKey: modelGroupCandidateKey({ ...target, accountId: 'default' }),
  });
  assert.equal(await readModelGroupRoutedAccount(sessionId, 'openai'), 'default');
  assert.equal(await bind('removed'), undefined);
  assert.equal(await readModelGroupRoutedAccount(sessionId, 'openai'), 'default');
  assert.equal(readSessionBoundSubscriptionAccount(sessionId, 'openai'), 'default');
});

async function signInToChatgpt(profileDir: string, extra: string[] = []) {
  bindNativeProviderAuth('openai', { instanceIsolated: true });
  await updatePool('openai', pool => ({
    ...pool, legacyCodexDefault: true, accounts: [...pool.accounts, ...extra.map(id => ({ ...pool.accounts[0]!, id }))],
  }));
  for (const [index, directory] of [path.join(profileDir, 'codex-home'), ...extra.map(id => accountDirectory('openai', id))].entries()) {
    const claims = { email: `account-${index}@example.invalid`, sub: `account-${index}`, 'https://api.openai.com/auth': { chatgpt_account_id: `workspace-${index}` } };
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'auth.json'), JSON.stringify({ tokens: { access_token: 'synthetic', account_id: `workspace-${index}`,
      id_token: ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'synthetic'].join('.') } }), { mode: 0o600 });
  }
}

test('Host smart routing always reads subscription quota and uses credits fallback only with opt-in', { timeout: TEST_TIMEOUT_MS }, async t => {
  const providers = subscriptionThenManaged('fixture/first', 'Fixture First');
  const h = await createHarness(t, { realRoutes: true, providers });
  assert.ok(h.groups);
  await signInToChatgpt(h.profileDir);
  const updatedAt = Date.now();
  const primary = { usedPercent: 100, windowMinutes: 10080, resetsAt: Math.ceil(updatedAt / 1000) + 3600 };
  await writeStoredAccountUsage('openai', 'default', {
    appServerBuckets: { codex: { limitId: 'codex', primary, secondary: null, updatedAt } },
    credits: { hasCredits: true, unlimited: false, balance: '100' },
    updatedAt,
  });
  const pool = await readDefaultSubscriptionPoolView('openai', { localView: true });
  const stored = pool.accounts.find(account => account.id === 'default');
  assert.equal(stored?.status, 'ready', JSON.stringify({ configured: pool.configured, status: stored?.status }));
  assert.equal(stored.usage?.codex?.buckets.codex.primary?.usedPercent, 100);
  const route = {
    id: ROUTE_ID, name: 'Fixture route', strategy: 'order', candidates: providers.map(provider => ({
      agentKind: 'codex', providerId: provider.id, model: 'fixture/first',
    })),
  };
  const req = { selection: { type: 'route', id: ROUTE_ID }, dryRun: true } as const;
  for (const allowCredits of [undefined, true] as const) {
    const candidates = route.candidates.map(candidate => candidate.providerId === 'openai'
      ? { ...candidate, allowCredits }
      : candidate);
    h.groups.handlers.set({ routes: [{ ...route, candidates }] });
    const normal = await h.groups.handlers.resolve(req);
    assert.equal(normal.outcome, 'routed');
    if (normal.outcome === 'routed') {
      assert.equal(normal.route.providerId, 'xd', JSON.stringify(normal.trace));
      const exhausted: ModelGroupTraceEntry | undefined = normal.trace.find(entry => entry.providerId === 'openai');
      assert.equal(exhausted?.why, 'limited');
      assert.equal(exhausted.limitedUntilMs, primary.resetsAt * 1000);
    }

    h.groups.handlers.set({ routes: [{ ...route, candidates: candidates.filter(candidate => candidate.providerId === 'openai') }] });
    const fallback = await h.groups.handlers.resolve(req);
    assert.equal(fallback.outcome, allowCredits ? 'routed' : 'unavailable');
    if (fallback.outcome === 'routed') {
      assert.equal(fallback.route.providerId, 'openai');
      assert.equal(fallback.why, 'creditsFallback');
      assert.equal(fallback.trace.find(entry => entry.state === 'picked')?.limitedUntilMs, primary.resetsAt * 1000);
    } else {
      assert.equal(fallback.trace.find(entry => entry.providerId === 'openai')?.why, 'limited');
      assert.deepEqual(fallback.creditsExcludedSources, [{ providerId: 'openai', soleAccount: true }]);
    }
  }
});

test('Host keeps quota and availability for a multi-account source without offering credits fallback', { timeout: TEST_TIMEOUT_MS }, async t => {
  const providers = subscriptionThenManaged('fixture/pool', 'Fixture Pool');
  const h = await createHarness(t, { realRoutes: true, providers });
  assert.ok(h.groups);
  const second = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000001`;
  await signInToChatgpt(h.profileDir, [second]);
  const updatedAt = Date.now();
  const primary = { usedPercent: 100, windowMinutes: 10080, resetsAt: Math.ceil(updatedAt / 1000) + 3600 };
  for (const id of ['default', second]) {
    await writeStoredAccountUsage('openai', id, {
      appServerBuckets: { codex: { limitId: 'codex', primary, secondary: null, updatedAt } },
      credits: { hasCredits: true, unlimited: false, balance: '100' },
      updatedAt,
    });
  }
  const pool = await readDefaultSubscriptionPoolView('openai', { localView: true });
  assert.equal(pool.accounts.length, 2);
  assert.ok(pool.accounts.every(account => account.status === 'ready'));
  const route = {
    id: ROUTE_ID, name: 'Fixture pool route', strategy: 'order',
    candidates: providers.map(provider => ({ agentKind: 'codex', providerId: provider.id, model: 'fixture/pool' })),
  };
  const req = { selection: { type: 'route', id: ROUTE_ID }, dryRun: true } as const;
  for (const allowCredits of [undefined, true] as const) {
    const candidates = [{ ...route.candidates[0], allowCredits }, route.candidates[1]];
    h.groups.handlers.set({ routes: [{ ...route, candidates }] });
    const result = await h.groups.handlers.resolve(req);
    assert.equal(result.outcome, 'routed');
    assert.equal(result.route.providerId, 'xd');
    assert.equal(result.trace[0]?.why, 'limited');
    assert.equal(result.trace[0]?.limitedUntilMs, primary.resetsAt * 1000);
    h.groups.handlers.set({ routes: [{ ...route, candidates: candidates.slice(0, 1) }] });
    const poolOnly = await h.groups.handlers.resolve(req);
    assert.equal(poolOnly.outcome, 'routed');
    assert.equal(poolOnly.why, 'only');
  }
  await updatePool('openai', settings => ({
    ...settings, accounts: settings.accounts.map(account => ({ ...account, paused: true })),
  }));
  const paused = await h.groups.handlers.resolve(req);
  assert.equal(paused.outcome, 'unavailable');
  assert.equal(paused.trace[0]?.why, 'unavailable');
});

test('Host smart routing reads the quota of the model it would run, not the general Codex quota', { timeout: TEST_TIMEOUT_MS }, async t => {
  const providers = subscriptionThenManaged('fixture/spark', 'Fixture Spark');
  const h = await createHarness(t, { realRoutes: true, providers });
  assert.ok(h.groups);
  await signInToChatgpt(h.profileDir);
  const updatedAt = Date.now();
  const resetsAt = Math.ceil(updatedAt / 1000) + 3600;
  await writeStoredAccountUsage('openai', 'default', {
    appServerBuckets: {
      codex: { limitId: 'codex', primary: { usedPercent: 100, windowMinutes: 10080, resetsAt }, secondary: null, updatedAt },
      codex_spark: {
        limitId: 'codex_spark', limitName: 'Fixture Spark',
        primary: { usedPercent: 10, windowMinutes: 10080, resetsAt }, secondary: null, updatedAt,
      },
    },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    updatedAt,
  });
  h.groups.handlers.set({ routes: [{
    id: ROUTE_ID, name: 'Fixture route', strategy: 'order', candidates: providers.map(provider => ({
      agentKind: 'codex', providerId: provider.id, model: 'fixture/spark', off: false,
      ...(provider.id === 'openai' ? { allowCredits: true as const } : {}),
    })),
  }] });
  const picked = await h.groups.handlers.resolve({ selection: { type: 'route', id: ROUTE_ID }, dryRun: true });
  assert.equal(picked.outcome, 'routed');
  if (picked.outcome === 'routed') assert.equal(picked.route.providerId, 'openai', JSON.stringify(picked.trace));
});

function saveSmartRoute(h: Awaited<ReturnType<typeof createHarness>>) {
  fs.mkdirSync(path.dirname(h.settingsFile), { recursive: true });
  fs.writeFileSync(ownerScopedUserDataPath('model-groups.json'), JSON.stringify({ routes: [{
    id: ROUTE_ID, name: 'Fixture route', strategy: 'order', candidates: [{ agentKind: 'cc', providerId: 'xd', model: 'fixture/first' }],
  }] }));
  fs.writeFileSync(h.settingsFile, JSON.stringify({ models: [encodeAuxiliaryRouteRef(ROUTE_ID)] }));
  bindNativeProviderAuth('openai');
  const binding = path.join(h.profileDir, 'native-provider-auth.json');
  fs.renameSync(binding, `${binding}.bak`);
  const files = [h.settingsFile, ownerScopedUserDataPath('model-groups.json'), `${binding}.bak`];
  const bytes = () => files.map(file => fs.readFileSync(file, 'utf8'));
  return { binding, bytes, before: bytes() };
}

for (const channel of ['maker:auxiliary-model-settings:get', 'maker:auxiliary-model-route-health:get']) {
  test(`while held, ${channel} expands a saved smart route without reading the full provider views`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await createHarness(t, { realRoutes: true });
    const saved = saveSmartRoute(h);
    h.hold();
    const answer = await h.invoke<AuxiliaryModelSettingsState | AuxiliaryModelHealthSnapshot[]>(channel);
    if (channel === 'maker:auxiliary-model-settings:get') {
      assert.ok((answer as AuxiliaryModelSettingsState).options.some(option => option.id === encodeAuxiliaryRouteRef(ROUTE_ID)));
    }
    assert.equal(h.views.reads, 0, 'no dry-run pick while held');
    assert.equal(fs.existsSync(saved.binding), false, 'the .bak binding is read in place');
    assert.deepEqual(saved.bytes(), saved.before);
  });
}

test('a hold that begins while a route pick reads the provider views keeps that read from repairing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t, { realRoutes: true });
  const saved = saveSmartRoute(h);
  h.views.read = Promise.withResolvers<void>();
  h.views.beforeRead = () => { h.views.beforeRead = null; h.hold(); };
  await h.invoke('maker:auxiliary-model-route-health:get');
  await h.views.read.promise;
  assert.equal(h.views.reads, 1, 'the pick started before the hold');
  assert.equal(fs.existsSync(saved.binding), false, 'decided at the binding read: held, so read in place');
  assert.deepEqual(saved.bytes(), saved.before);
});

for (const boundary of ['hold', 'owner switch'] as const) {
  test(`${boundary === 'hold' ? 'a hold' : 'an owner switch'} while a one-shot request chooses its transport sends nothing`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await createHarness(t);
    const [first] = await h.pins();
    const gate = h.aux.assertDispatchAllowed.bind(h.aux);
    let armed = true;
    h.aux.assertDispatchAllowed = () => {
      gate();
      if (!armed) return;
      armed = false;
      queueMicrotask(() => {
        if (boundary === 'hold') h.hold();
        else configureHostOwner({ userDataDir: h.profileDir, ownerId: 'owner-batch4g5c2-next' });
      });
    };
    await assert.rejects(h.invoke('maker:auxiliary-model-settings:test', { models: [first] }),
      error => codeOf(error) === (boundary === 'hold' ? 'PRECONDITION_FAILED' : 'OWNER_CHANGED'));
    assert.equal(armed, false);
    assert.equal(h.gateway.requests.length, 0);
  });
}

test('a hold that begins at a redirect stops the next hop', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first] = await h.pins();
  h.gateway.set(async (_body, count) => {
    if (count > 1) return { status: 200 };
    h.hold();
    return { status: 307, location: '/v1/chat/completions?hop=2' };
  });
  await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:test', { models: [first] }));
  assert.deepEqual(h.gateway.requests.map(request => request.path), ['/v1/chat/completions']);
});

test('on the Maker one-shot path the agent gets a synchronous admission for its writes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const written: unknown[] = [];
  Object.assign(h.maker, {
    listAvailableAgents: () => ['codex'],
    getAgentAuthState: async () => ({ authenticated: true }),
    oneShot: async (_agentKind: string, _prompt: string, opts?: { model?: string; beforeDispatch?: () => Promise<boolean>; dispatchAdmitted?: () => boolean }) => {
      if (opts?.beforeDispatch && !(await opts.beforeDispatch())) throw new Error('not dispatched');
      h.hold();
      if (opts?.dispatchAdmitted && !opts.dispatchAdmitted()) throw new Error('not admitted');
      written.push(opts?.model);
      return 'Fixture title';
    },
  });
  await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:test', { models: ['codex-gpt-5.4-mini'] }));
  assert.deepEqual(written, []);
});

for (const when of ['before the first launch', 'between two launches'] as const) {
  test(`a hold ${when} of the Claude status probe launches nothing more`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch4g5c2-cli-'));
    const originalNodeOptions = process.env.NODE_OPTIONS;
    t.after(() => {
      if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = originalNodeOptions;
      fs.rmSync(bin, { recursive: true, force: true });
    });
    const marker = path.join(bin, 'launches');
    const go = path.join(bin, 'go');
    const script = path.join(bin, 'claude-status.mjs');
    fs.writeFileSync(script, `import { appendFileSync, existsSync, writeSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
appendFileSync(${JSON.stringify(marker)}, 'launch\\n');
while (!existsSync(${JSON.stringify(go)})) await setTimeout(10);
writeSync(1, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'fixture@example.invalid', orgName: 'Fixture org' }));
process.exit(0);
`);
    process.env.NODE_OPTIONS = [originalNodeOptions, `--import=${pathToFileURL(script).href}`].filter(Boolean).join(' ');
    const launches = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).length : 0);
    const h = await createHarness(t, { realRoutes: true, claudeBinary: process.execPath });
    h.providerConfig.claudeNative.resetClaudeNativeCliForTest();
    t.after(() => h.providerConfig.claudeNative.resetClaudeNativeCliForTest());
    const read = (maxAgeMs: number) => h.providerConfig.claudeNative.readClaudeCliLoginStatus({ maxAgeMs });
    const answer = await readHostClaudeOAuthStatus({
      isProfileHeld: () => h.queue.isHeldForDesktop(),
      cachedLoggedIn: () => false,
      isBound: () => {
        if (when === 'before the first launch') queueMicrotask(() => h.hold());
        return true;
      },
      refresh: async maxAgeMs => {
        const probe = read(maxAgeMs);
        try {
          if (when === 'between two launches') {
            await waitFor(() => launches() === 1);
            h.hold();
          }
        } finally {
          fs.writeFileSync(go, '');
          await probe;
        }
      },
    });
    assert.equal(h.queue.isHeldForDesktop(), true);
    assert.equal(launches(), when === 'before the first launch' ? 0 : 1);
    assert.deepEqual(answer, { authorized: false });
    if (when === 'between two launches') return;
    assert.equal(await h.queue.releaseDesktopHold(), true);
    await h.providerConfig.claudeNative.refreshClaudeCliLoginStatus({ force: true });
    assert.equal(launches(), 2);
  });
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 2_000 && !condition(); attempt += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(condition(), 'condition met');
}

const NEXT_OWNER = 'owner-batch4g5c2-next';
const sevenCalls = (first: unknown): Record<string, unknown[]> => ({
  'maker:auxiliary-model-health:dismiss': ['task-1', 1],
  'maker:auxiliary-model-health:get': [],
  'maker:auxiliary-model-route-health:get': [],
  'maker:auxiliary-model-settings:get': [],
  'maker:auxiliary-model-settings:set': [{ models: [first] }],
  'maker:auxiliary-model-settings:test': [{ models: [first] }],
  'maker:claude-oauth:status': [],
});
const signedProviderCalls = [
  'maker:provider:import:file', 'maker:provider:import:confirm',
  'maker:provider:oauth:login', 'maker:provider:oauth:cancel', 'maker:provider:oauth:logout',
];

test('the two families partition into seven regular calls and five signed window calls', () => {
  const status = 'maker:claude-oauth:status';
  const channels = (name: 'maker-auxiliary-models' | 'maker-provider-auth') =>
    HOST_IPC_FAMILIES[name].map(entry => entry.channel).sort();
  assert.deepEqual(channels('maker-auxiliary-models'), Object.keys(sevenCalls(null)).filter(key => key !== status).sort());
  assert.deepEqual(channels('maker-provider-auth'), [status, ...signedProviderCalls].sort());
});

for (const boundary of ['owner generation', 'owner switch'] as const) {
  test(`all seven contracts refuse a reply overtaken by an ${boundary} before it is written`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await createHarness(t);
    const [first] = await h.pins();
    const calls = sevenCalls(first);
    assert.deepEqual([...Object.keys(calls), ...signedProviderCalls].sort(), ENTRIES.map(item => item.channel).sort(), 'every contract of the two families');
    let owner = OWNER;
    for (const [channel, args] of Object.entries(calls)) {
      await h.invoke(channel, ...args);
      let changed = 0;
      h.setAfterRoute(answered => {
        if (answered !== channel) return;
        changed += 1;
        if (boundary === 'owner switch') owner = owner === OWNER ? NEXT_OWNER : OWNER;
        configureHostOwner({ userDataDir: h.profileDir, ownerId: owner });
      });
      await assert.rejects(h.invoke(channel, ...args), error => codeOf(error) === 'OWNER_CHANGED', channel);
      h.setAfterRoute(null);
      assert.equal(changed, 1, channel);
    }
  });
}

test('a hold that begins after the answer, same owner, still delivers all seven replies; the save is reported once', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first] = await h.pins();
  const calls = sevenCalls(first);
  for (const [channel, args] of Object.entries(calls)) {
    const posts = h.gateway.requests.length;
    let held = 0;
    h.setAfterRoute(answered => {
      if (answered !== channel) return;
      held += 1;
      h.hold();
    });
    const reply = await h.invoke<unknown>(channel, ...args);
    h.setAfterRoute(null);
    assert.equal(held, 1, channel);
    assert.equal(h.queue.isHeldForDesktop(), true, channel);
    if (channel === 'maker:auxiliary-model-settings:set') {
      assert.deepEqual((reply as AuxiliaryModelSettingsState).models, [first], 'the window gets the saved settings');
      assert.deepEqual(JSON.parse(fs.readFileSync(h.settingsFile, 'utf8')).models, [first], 'and the file has them');
      assert.equal(h.gateway.requests.length, posts + 1, 'the save tested the model once');
    }
    assert.equal(await h.queue.releaseDesktopHold(), true);
  }
  assert.deepEqual((await h.invoke<AuxiliaryModelSettingsState>('maker:auxiliary-model-settings:get')).models, [first]);
});

for (const release of [false, true]) {
test(`a hold${release ? ' cycle' : ''} that begins once the save is committed, before the handler answers, still reports the save`, { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first] = await h.pins();
  const owner = getActiveDataOwnerPushStamp();
  let notified = 0;
  const stop = h.aux.settings.getAuxiliaryModelSettingsStore().onChanged(() => {
    notified += 1;
    queueMicrotask(() => {
      h.hold();
      if (release) void h.queue.releaseDesktopHold();
    });
  });
  t.after(stop);
  const saved = await h.invoke<AuxiliaryModelSettingsState>('maker:auxiliary-model-settings:set', { models: [first] });
  assert.equal(notified, 1);
  assert.equal(h.queue.isHeldForDesktop(), !release);
  assert.deepEqual(getActiveDataOwnerPushStamp(), owner);
  assert.deepEqual(saved.models, [first], 'the window gets the saved settings');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.settingsFile, 'utf8')).models, [first]);
  assert.deepEqual((await h.invoke<AuxiliaryModelSettingsState>('maker:auxiliary-model-settings:get')).models, [first]);
  assert.equal(h.gateway.requests.length, 1, 'the model was tested once and nothing asks for a retry');
  if (!release) await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:set', { models: [first] }), 'the hold still blocks the next save');
  assert.equal(h.gateway.requests.length, 1);
});
}

for (const endsAfterFirstResponse of [false, true]) {
  test(`after a 421 the admitted fetch sends again only while still admitted (${endsAfterFirstResponse ? 'admission ends after the first response' : 'admitted throughout'})`, { timeout: TEST_TIMEOUT_MS }, async t => {
    let posts = 0;
    const proxy = http.createServer((req, res) => {
      assert.equal(req.url, 'http://transport-fixture.invalid/model');
      req.resume();
      posts += 1;
      res.writeHead(posts === 1 ? 421 : 200);
      res.end('ok');
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    t.after(async () => { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); });
    const transport = createOutboundTransport(() => `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, silent);
    let checks = 0;
    const send = transport.admittedOutboundUndiciFetch(() => {
      checks += 1;
      if (endsAfterFirstResponse && posts > 0) throw new Error('fixture admission ended');
    });
    const request = send('http://transport-fixture.invalid/model', { method: 'POST', body: 'fixture' });
    if (endsAfterFirstResponse) {
      await assert.rejects(request);
      assert.equal(posts, 1, 'the replay after the 421 is not sent');
    } else {
      const response = await request;
      await response.text();
      assert.equal(response.status, 200);
      assert.equal(posts, 2, 'admitted: the replay after the 421 is sent');
    }
    assert.equal(checks, 3, 'the check before the undici call, then the dispatcher admission for each dispatch');
  });
}

test('Host scheduled recovery offers the active scheduled route when a permanent binding matches the current model', { timeout: TEST_TIMEOUT_MS }, async t => {
  const first = { agentKind: 'codex' as const, providerId: 'openai', model: 'fixture/shared' };
  const second = { agentKind: 'codex' as const, providerId: 'xd', model: 'fixture/shared' };
  const providers = subscriptionThenManaged(second.model, 'Fixture shared');
  const h = await createHarness(t, { realRoutes: true, providers });
  assert.ok(h.groups);
  bindNativeProviderAuth('openai');
  await updatePool('openai', pool => pool);
  h.groups.handlers.set({ routes: [
    { id: 'qa-permanent', name: 'QA permanent', strategy: 'order', candidates: [first] },
    { id: 'qa-scheduled', name: 'QA scheduled', strategy: 'order', candidates: [second] },
  ] });
  const id = 'qa-scheduled-bound-offer';
  await getDbClient().drizzle.insert(sessions).values({ id, createdAt: Date.now(), updatedAt: Date.now(), ...first }).run();
  assert.equal(bindModelGroupSession(id, { type: 'route', id: 'qa-permanent' }, modelGroupCandidateKey(first)), true);
  const baseline = JSON.stringify({ scopeId: 'qa-schedule', modelGroupId: 'qa-scheduled', agentKind: 'codex',
    model: first.model, providerId: first.providerId, effort: null, fastMode: false });
  await getDbClient().drizzle.update(sessions).set({ scheduledModelBaseline: baseline }).where(eq(sessions.id, id)).run();
  const bindingFile = ownerScopedUserDataPath('model-group-session-bindings.json');
  const before = fs.readFileSync(bindingFile);
  const offer = await h.groups.readFallbackCandidate(id, { ...first, effort: null, fastMode: false },
    [modelGroupCandidateKey(first)], { accountUnavailable: true, hasImages: false }, 1);
  assert.deepEqual(fs.readFileSync(bindingFile), before, 'offering recovery must not rewrite permanent bindings');
  assert.ok(offer && 'candidate' in offer && offer.candidate, JSON.stringify(offer));
  assert.equal(offer.candidate.providerId, 'xd', JSON.stringify(offer));
  assert.equal(offer.candidate.model, second.model);
  assert.equal('scheduledModelSwitch' in offer && offer.scheduledModelSwitch, true);
});

test('Host recovery reports the first classification beside the cooldown it writes', { timeout: TEST_TIMEOUT_MS }, async t => {
  const first = { agentKind: 'codex' as const, providerId: 'openai', model: 'fixture/shared' };
  const second = { agentKind: 'codex' as const, providerId: 'xd', model: 'fixture/shared' };
  const h = await createHarness(t, { realRoutes: true, providers: subscriptionThenManaged(second.model, 'Fixture shared') });
  assert.ok(h.groups);
  bindNativeProviderAuth('openai');
  await updatePool('openai', pool => pool);
  h.groups.handlers.set({ routes: [{ id: 'qa-diagnostic', name: 'QA diagnostic', strategy: 'order', candidates: [first, second] }] });
  const id = 'qa-diagnostic-bait-session';
  await getDbClient().drizzle.insert(sessions).values({ id, createdAt: Date.now(), updatedAt: Date.now(), ...first }).run();
  assert.equal(bindModelGroupSession(id, { type: 'route', id: 'qa-diagnostic' }, modelGroupCandidateKey(first)), true);
  const logged: unknown[][] = [];
  const format = util.format;
  t.mock.method(util, 'format', (...args: [unknown, ...unknown[]]) => {
    if (String(args[0]).startsWith('model group cooldown')) logged.push(args);
    return format(...args);
  });
  t.after(() => clearRouteSourceFailure(activeOwnerScopeKey(), first));
  await h.groups.readFallbackCandidate(id, { ...first, effort: null, fastMode: false }, [],
    { accountUnavailable: true, hasImages: false, cooldownTrigger: 'auth' }, 1);
  assert.equal(logged.length, 1);
  const [message, meta] = logged[0] as [string, Record<string, unknown>];
  assert.equal(message, 'model group cooldown written');
  const { untilMs, ...fixed } = meta;
  assert.deepEqual(fixed, {
    origin: 'recovery', trigger: 'auth', kind: 'connection', scope: 'provider', strikes: 1, durationMs: 120_000,
  });
  assert.equal(typeof untilMs, 'number');
});
