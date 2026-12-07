/*
 * 测试价值
 * - 生产入口与可观察结果：真实 loopback HTTP + createHostIpcProxy + createHostIpcRoute + 生产 binding
 *   （maker-auxiliary-models / maker-provider-auth）+ 生产 createHostAuxiliaryModels、hostOneshotCredentials 与
 *   createHostAutoReview（真实 one-shot 核心，上游是本机模拟网关）+ 真实 createHostProviderConfig + 真实 input queue
 *   的 hold、临时 owner profile。断言窗口拿到的
 *   结果、上游实际收到的请求数、设置文件与 profile 逐文件指纹、Host 推给窗口的事件。
 * - 规则依据：4G-5c-2（主控）——辅助模型 6 条与 claude-oauth:status 归 Host；Host 是设置文件唯一写方，
 *   健康 tracker 只在 Host 一份并接上 one-shot 的三个健康端口；test 只在窗口显式调用时执行、hold 中拒绝；
 *   派发前的检查与派发在同一同步段（hold 开始后下一次派发不再发出）；回执丢失返回 RESULT_UNKNOWN、
 *   不自动重试；claude-oauth:status 在 hold 中只读缓存、不修复绑定、不跑 CLI；hold 中设置读取探测 OpenAI 与 xAI
 *   登录时也不修复绑定，也不先刷新模型分组（刷新读完整的供应商视图，会修复绑定）。
 *   r2（首审 P1①②④、P2）：hold 中已保存的智能路由只用已知选择展开、不跑选路试算，试算途中进入 hold 时
 *   完整视图按只读读绑定；健康探测在实际发送的同一同步段复核（HTTP 每一跳含重定向；Maker 路径每次
 *   agent 写入）；Claude 状态探测每次拉起 CLI 前复核 hold；只经自动审核 fallback 读到外部改动也撤告警。
 * - 现有覆盖缺口：ipc-route.test.mjs 只测通用准入与结果表；auto-review.test.mjs 不接健康端口与设置通道。
 * - 最小失败输入：hold 中 test/set；两格测试中第一格请求到达时进入 hold（或 hold 后立刻释放）；
 *   set 的最后一格请求期间 hold 后释放；hold 中直接写或重置设置 store；回执途中断开连接；绑定只剩 .bak 时 hold 中读取
 *   （Claude、OpenAI、xAI 三家都在同一个绑定文件里），以及读取前的模型分组刷新。
 *   r2 新增：已保存智能路由 + 绑定只剩 .bak 时 hold 中读设置/路由健康；路由试算读视图时进入 hold；
 *   请求开始的检查之后、选传输期间进入 hold 或切号；第一跳重定向时进入 hold；Maker 路径 awaited 检查与
 *   写入之间进入 hold；Claude 状态探测首次拉起前、两次拉起之间进入 hold。
 *   r4（复验 P1）：七条合同的回包在 HTTP 写出前按 owner 与 owner 代次再核一次；路由已作答、
 *   服务器写出前换代次或切号，窗口拿到 409（OWNER_CHANGED），不拿旧 200。
 *   r5（复验 r4 P1）：同一 owner、只是在作答后进入 hold 时，回包照常送达：已提交的保存报成功，
 *   设置文件是新值，模型探测只发一次；hold 前读完的结果照常返回。
 *   r6（复验 r5 P1）：提交之后、handler 作答之前进入 hold（真实 store 的 onChanged 之后），同样报成功，
 *   用户不必重试，POST 只有 1 次；提交前进入 hold 的保存仍报 hold、不写文件（上一条用例）。
 *   r4（复验 P2）：经回环正向代理先回 421 时，undici 在同一次 fetch 内重发，只有 dispatcher 层准入看得到；
 *   准入有效时 2 个 POST，首次响应后撤销准入时只有 1 个 POST（M22 可检出）。
 * - tier：integration（真实 loopback HTTP、真实临时 profile；Maker 只给 one-shot 用的最小替身；智能路由用例
 *   开临时 owner 库与生产 model groups；Claude 用例的 CLI 是只记录启动次数的合成脚本，不跑真实 CLI）。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';

// As main.ts: an unreadable settings file is kept, never deleted (boot-settings.ts).
import '../boot-settings.ts';
import { createHostServer } from '../server.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createHostAutoReview } from '../agent/auto-review.ts';
import { createHostAuxiliaryModels, hostOneshotCredentials } from '../agent/auxiliary-models.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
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
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { encodeAuxiliaryRouteRef } from '../../../desktop/src/shared/auxiliaryModelChain.ts';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveCatalog, isXdGatewayPaymentRequiredRoute, setXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.ts';
import { readProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.ts';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.ts';
import { bindNativeProviderAuth, isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { AuxiliaryModelHealth, AuxiliaryModelHealthSnapshot } from '../../../desktop/src/shared/auxiliaryModelHealth.ts';
import type { AuxiliaryModelSettingsState } from '../../../desktop/src/shared/auxiliaryModelSettings.ts';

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

/** A local Cindy AI gateway: records each chat request and answers as the scenario says. */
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

/**
 * `realRoutes`: the owner database and the production model groups (model-groups.ts), whose route
 * expansion runs the route's dry-run pick over the full provider views, as main.ts wires them.
 */
async function createHarness(t: TestContext, options: { realRoutes?: boolean; claudeBinary?: string } = {}) {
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
  // Model Access v3 always names its models (active-catalog.ts).
  setXdGatewayModels([
    { id: 'fixture/first', name: 'Fixture First', contextWindow: 128_000, agents: ['claude-code', 'codex', 'pi'] },
    { id: 'fixture/second', name: 'Fixture Second', contextWindow: 128_000, agents: ['claude-code', 'codex', 'pi'] },
  ]);
  cleanups.push(() => setXdGatewayModels([]));
  const gateway = await mockGateway(cleanup => { cleanups.push(cleanup); });
  getModelAccessCredentialsStore().setServerCredentials(gateway.url);

  const queue = createInputQueue({ getMaker: () => null, hub: { publish() {} }, sent() {}, readSession: async () => null });
  // A fixed Linux key: never the system keychain.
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
  // The Maker one-shot path (codex-responses profiles) and a wrapper around the one-shot requests.
  const maker: Record<string, unknown> = { listAvailableAgents: () => [] };
  const asMaker = () => maker as unknown as Maker;
  const around: { oneShot: ReturnType<typeof createHostAutoReview>['oneShot'] | null } = { oneShot: null };
  // Without `realRoutes` this stands in for main.ts's refresh (hostModelGroups.refresh, listProviders,
  // providerConfig.publicViews): the full provider view reads the OpenAI binding with repair
  // (provider-config.ts). The real view needs the owner database, which only `realRoutes` opens.
  const modelGroups = { refreshes: 0 };
  // Each full provider-view read of the real model groups: `beforeRead` runs as one starts, `read` settles
  // once it has finished (the dry-run pick of a route runs in the background of the read that asked).
  const views = { reads: 0, beforeRead: null as (() => void) | null, read: Promise.withResolvers<void>() };
  const groups = options.realRoutes ? createHostModelGroups({
    listProviderViews: async () => {
      views.reads += 1;
      views.beforeRead?.();
      try { return await providerConfig.publicViews(true); }
      finally { views.read.resolve(); }
    },
    listLocalAgents: () => ['claude-code'], runningSessions: () => [], readPricing: async () => ({ gateway: null, reference: null }),
    createDbMessage: async () => undefined,
    isProfileHeld: () => queue.isHeldForDesktop(),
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
  // Both families come from the assembly manifest modules, bound to the context main.ts builds.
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
    // As main.ts: the reply scopes the families register, checked again right before the reply is written.
    captureReplyScope: createHostReplyScopes(assembly, families, []),
  });
  /** Runs after the route has answered a request and before the server writes the reply. */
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
    profileDir, gateway, queue, providerConfig, aux, review, pushes, events, claude, modelGroups, views, server, hostRequests, settingsFile, maker, asMaker, around,
    // Results are typed by the caller, as the window's preload does.
    invoke: <T = unknown>(channel: string, ...args: unknown[]) => proxy.invoke(entry(channel), args) as Promise<T>,
    hold: () => queue.holdForDesktop('Fixture desktop owns the profile'),
    setAfterRoute(fn: typeof afterRoute) { afterRoute = fn; },
    fingerprint: () => treeFingerprint(profileDir),
    /** Resolves once the route has finished handling the next request on `channel`. */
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

// The external edit below is read either by a request or only by capturing the auto-review fallback, which
// reads the chain of the graph (oneShotCandidatesCore.ts): one chain per Host, so it retires the alert too
// (review 4G-5c-2 P2: a chain per graph, M11, keeps the old alert on the shorter path).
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

  // The one-shot reads the chain through the same store: an external edit it sees retires the old alert.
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

test('while held, test and save are refused before any request and reads write nothing', { timeout: TEST_TIMEOUT_MS }, async t => {
  const h = await createHarness(t);
  const [first] = await h.pins();
  h.hold();
  const before = h.fingerprint();
  await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:test', { models: [first] }));
  await rejectsWithHold(h.invoke('maker:auxiliary-model-settings:set', { models: [first] }));
  await rejectsWithHold(h.invoke('maker:auxiliary-model-health:dismiss', 'task-1', 1));
  // The settings store refuses on its own as well, for any writer besides the gated save: here the
  // store the one-shot requests read, and the reset that also seals the legacy voice migration.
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
  // Count the awaited admissions one send makes, then let the hold land right after the last one.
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
    // As maker-core: the caller's check, then the send.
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
  // The route logs once the binding's work has returned: the Host finished the test it took.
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
  // The settings options probe the OpenAI sign-in through the same binding.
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

// Review 4G-5c-2 P1-1: a saved smart route is expanded on every settings read (the chain and the route
// health). The expansion's dry-run pick reads the full provider views, which repair sign-in bindings.
const ROUTE_ID = 'fixture-route';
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
  // Same owner: the answer read before the hold is still delivered (review r4 P1/P2).
  await h.invoke('maker:auxiliary-model-route-health:get');
  await h.views.read.promise;
  assert.equal(h.views.reads, 1, 'the pick started before the hold');
  assert.equal(fs.existsSync(saved.binding), false, 'decided at the binding read: held, so read in place');
  assert.deepEqual(saved.bytes(), saved.before);
});

// Review 4G-5c-2 P1-2: the check at the start of a one-shot request is followed by awaited work (the
// transport choice, the body); the send itself checks again in the same synchronous step.
for (const boundary of ['hold', 'owner switch'] as const) {
  test(`${boundary === 'hold' ? 'a hold' : 'an owner switch'} while a one-shot request chooses its transport sends nothing`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await createHarness(t);
    const [first] = await h.pins();
    const gate = h.aux.assertDispatchAllowed.bind(h.aux);
    let armed = true;
    // The boundary lands right after the check at the start of the request, before the transport is chosen.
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
    // As CodexAgent.oneShot: the awaited check, then each app-server write checks the admission in the
    // same step (app-server/host.ts request). The hold lands between the two.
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

// Review 4G-5c-2 P1-4: the CLI core prepares the CLI environment asynchronously before it launches the
// status probe, and one probe may launch the CLI again (the plan label, the stored login). The production
// provider config refuses each launch while held. The CLI here is a synthetic script that only records its
// launches; it prints a signed-in status that makes the probe launch a second time. The status is
// process-wide, so each case starts and ends with it cleared.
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
    // Each launch records itself, then waits for `go` (an explicit latch the test opens) before answering.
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
    // No cached status from another test: the probe must decide to launch.
    h.providerConfig.claudeNative.resetClaudeNativeCliForTest();
    t.after(() => h.providerConfig.claudeNative.resetClaudeNativeCliForTest());
    const read = (maxAgeMs: number) => h.providerConfig.claudeNative.readClaudeCliLoginStatus({ maxAgeMs });
    const answer = await readHostClaudeOAuthStatus({
      isProfileHeld: () => h.queue.isHeldForDesktop(),
      cachedLoggedIn: () => false,
      isBound: () => {
        // The hold lands after the status read checked it, while the CLI environment is prepared.
        if (when === 'before the first launch') queueMicrotask(() => h.hold());
        return true;
      },
      refresh: async maxAgeMs => {
        const probe = read(maxAgeMs);
        try {
          if (when === 'between two launches') {
            // The first launch is running; the hold lands before it answers and the probe launches again.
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
    // Released, the same probe launches the CLI twice (the control for the count above).
    assert.equal(await h.queue.releaseDesktopHold(), true);
    await h.providerConfig.claudeNative.refreshClaudeCliLoginStatus({ force: true });
    assert.equal(launches(), 2);
  });
}

/** Polls a condition another process makes true (here: the CLI script has written its launch line). */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 2_000 && !condition(); attempt += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(condition(), 'condition met');
}

// Review r2 P1: the route answers, then the account or its generation changes before the server writes the
// reply (server.mjs writes routed.finalizeReply?.() ?? routed). Each of the seven contracts registers its reply
// scope on its assembly manifest entry (createHostReplyScopes); without it the old 200 is written. Every
// channel is first called once without a change as the control. Review r4 P1: a hold alone (same owner, same
// owner generation) does not refuse the reply; the next test covers it.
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
for (const boundary of ['owner generation', 'owner switch'] as const) {
  test(`all seven contracts refuse a reply overtaken by an ${boundary} before it is written`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const h = await createHarness(t);
    const [first] = await h.pins();
    const calls = sevenCalls(first);
    assert.deepEqual(Object.keys(calls).sort(), ENTRIES.map(item => item.channel).sort(), 'every contract of the two families');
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

// Review r4 P1: a hold that begins after the route answered, with the same owner and owner generation, must not
// turn a committed save into a failure (the window would show saveFailed and a retry would test the model
// again). The hold is admitted before the work commits or dispatches; the answer is delivered as it was.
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

// Review r5 P1: the settings store notifies after the rename and the cache update, before the handler
// answers. A hold that begins there (and one that is released again) blocks what comes next, not the
// committed save: the window gets the saved settings, so the user does not retry and pay a second test.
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

// Review r2 P2: after a 421 for a request with a replayable body, undici dispatches it again within the same
// fetch (undici lib/web/fetch/index.js, the 421 retry); the per-hop check before each undici call does not
// run again, only the dispatcher-level admission of admittedOutboundUndiciFetch does. A loopback forward
// proxy terminates the synthetic target, first with 421 and then 200; no DNS, no other network.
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
