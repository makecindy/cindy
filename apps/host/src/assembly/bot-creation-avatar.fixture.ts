import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_ENTRIES, HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { clearModelVisibilityMirror, syncModelVisibilityMirrorForOwner } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { resetExecutableMediaModelCache } from '../../../desktop/src/main/model-access/mediaModelsCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { GatewayMediaServices } from '../agent/wave4/modelServicesCore.js';
import { defaultHostBotCreationDraftStore } from '../agent/wave4/botCreationDraftCore.js';
import { projectHostAuthState } from '../auth-state.ts';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostBlobStore } from '../media-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServerApi } from '../server-api.js';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { botCreationDraftFamily } from './bot-creation-draft.js';
import { companionProfileFamily } from './companion-profile.js';
import { assembleHostFamilies, createHostReplyScopes } from './manifest.js';
import { wireAccountsCompanions, type AccountsCompanionsServices } from './wiring/accounts-companions.js';

export const AVATAR = 'local-db:bots:generate-avatar';
const DRAFT = 'local-db:bots:generate-draft';
const CREATE = 'local-db:bots:create';
export const ownerA = 'avatar-owner-a';
export const ownerB = 'avatar-owner-b';
export const gatewayKey = 'fixture-gateway-key';
export const accessToken = 'fixture-access-token';
const imageModel = 'fixture-image';
export const modelAccessHost = 'https://model-access.fixture.invalid';

const guide = {
  modelId: imageModel,
  guide: {
    schemaVersion: 1, guideId: 'fixture-images', revision: '2026-12-18.1',
    connection: { providerId: 'xd' },
    operations: [{
      capability: 'image.generate',
      request: { method: 'POST', path: '/images/generations', bodyEncoding: 'json', bodyModelPath: ['model'],
        timeoutMs: 30_000, maxRequestBytes: 1_048_576, maxResponseBytes: 4_194_304 },
      response: { mode: 'sync', media: [{ path: ['image'], encoding: 'base64', kind: 'image' }] },
      instructions: 'fixture', exampleBody: { prompt: 'hello' },
      inputSchema: { type: 'object', additionalProperties: false, required: ['prompt'], properties: { prompt: { type: 'string' } } },
      officialDocs: 'https://docs.example.com/images',
    }],
  },
};

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: () => resolve() };
}

export async function waitFor(check: () => boolean, label: string) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

export async function openOwner(root: string, ownerId: string) {
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  const count = (sql: string) => Number(opened.db.prepare(sql).pluck().get());
  return {
    client, db: opened.db,
    invocations: () => count('SELECT COUNT(*) FROM media_invocations'),
    charges: () => Math.round(Number(opened.db.prepare('SELECT COALESCE(SUM(cost_amount), 0) FROM daily_spend').pluck().get()) / 0.25),
    bots: () => count('SELECT COUNT(*) FROM bot_profiles'),
    states: () => (opened.db.prepare('SELECT state FROM media_invocations').pluck().all() as string[]),
  };
}

export interface AvatarFixtureEnv {
  readonly root: string;
  readonly gatewayBase: string;
  readonly hold: { held: boolean; generation: number };
  assertWritable(): void;
  serverApi<T>(route: string, options: { method: 'GET' | 'POST'; signal?: AbortSignal }): Promise<T>;
}

export async function fixture(context: TestContext, options: { media?: 'none' | ((env: AvatarFixtureEnv) => GatewayMediaServices) } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-avatar-route-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const endpoints = path.join(root, 'endpoints');
  fs.mkdirSync(endpoints);
  for (const name of ['endpoint.json', 'endpoint.global.json']) {
    fs.writeFileSync(path.join(endpoints, name), JSON.stringify({
      authApiBaseUrl: 'https://auth.fixture.invalid', modelAccessApiBaseUrl: modelAccessHost,
    }));
  }
  const previousEndpoints = process.env.CINDY_HOST_ENDPOINT_DIR;
  process.env.CINDY_HOST_ENDPOINT_DIR = endpoints;
  t.after(() => {
    if (previousEndpoints === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = previousEndpoints;
  });
  configureUserDataDir(root);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: root, ownerId });
  switchOwner(ownerA);
  t.after(() => switchOwner(null));
  resetExecutableMediaModelCache();
  const stamp = getActiveDataOwnerPushStamp();
  assert.equal(syncModelVisibilityMirrorForOwner({}, stamp, stamp, isAppSessionBoundaryPending(), () => {}), true);
  t.after(() => clearModelVisibilityMirror());
  const occupancy = await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  t.after(() => occupancy.release());
  const lease = occupancy.admission!;

  const a = await openOwner(root, ownerA);
  const dbs: DbClient[] = [a.client];
  setCurrentDbClient(a.client, ownerA);
  t.after(async () => {
    for (const client of dbs) {
      defaultHostBotCreationDraftStore.clear(client);
      clearCurrentDbClient(client);
      await client.dispose?.();
    }
  });

  const png = await getSharp()({ create: { width: 40, height: 24, channels: 3, background: '#3366ff' } }).png().toBuffer();
  const gw = { held: null as null | ReturnType<typeof gate>, received: gate(), posts: 0, reply: 'ok' as 'ok' | 'drop' | 'reject',
    issuedKey: gatewayKey, acceptedKey: gatewayKey, credentialReads: 0, rotations: 0, rejected: [] as string[] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/api/model-access/models') {
      if (req.headers.authorization !== `Bearer ${accessToken}`) return json(401, { code: 'UNAUTHORIZED' });
      return json(200, { schemaVersion: 5, accountTier: 'free', models: [{ id: imageModel, name: 'Fixture Image',
        mode: 'image_generation', availability: 'available', currency: 'CNY', agents: [],
        modalities: { input: ['text'], output: ['image'] } }] });
    }
    if (url.pathname === '/api/model-access/credentials' || url.pathname === '/api/model-access/credentials/rotate') {
      if (req.headers.authorization !== `Bearer ${accessToken}`) return json(401, { code: 'UNAUTHORIZED' });
      if (req.method === 'POST') gw.rotations += 1;
      else gw.credentialReads += 1;
      return json(200, { apiKey: gw.issuedKey, endpoint: gatewayBase });
    }
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guides') return json(200, { guides: [guide] });
    if (req.method === 'GET' && url.pathname === '/api/model-access/invocation-guide') return json(200, guide);
    if (req.method === 'POST' && url.pathname === '/images/generations') {
      req.resume();
      req.on('end', async () => {
        gw.posts += 1;
        const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
        if (bearer !== gw.acceptedKey) return json(401, { error: 'bad key' });
        gw.received.open();
        if (gw.held) await gw.held.opened;
        if (gw.reply === 'reject') { gw.rejected.push(bearer); return json(401, { error: 'key revoked' }); }
        if (gw.reply === 'drop') { req.socket.destroy(); return; }
        const billing = Buffer.from(JSON.stringify({ cost: 0.25, model: imageModel })).toString('base64url');
        json(200, { image: png.toString('base64') }, { 'X-Nova-AIGateway-Billing': billing });
      });
      return;
    }
    json(404, { code: 'NOT_FOUND' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const gatewayBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const serverApi = createHostServerApi({
    token: () => accessToken, refresh: async () => false, invalidate: async () => {}, locale: () => 'zh-CN',
  });

  const hold = { held: false, generation: 1 };
  const drain = { on: false };
  const admission = {
    readOwnerStamp: () => getActiveDataOwnerPushStamp(),
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
    profileHoldGeneration: () => hold.generation,
    assertWritable() {
      lease.assertCurrent();
      if (hold.held) throw createIpcError('PRECONDITION_FAILED', 'Profile held');
      if (drain.on) throw createIpcError('PRECONDITION_FAILED', 'Owner writes are draining');
    },
  };
  const draftJson = {
    name: 'PortraitBot', description: 'I draw.', background: 'Painter.', conversationStyle: 'Short.',
    avatarPrompt: 'a calm blue fox', skillRefs: ['triage'], mcpRefs: [], toolsetRefs: [], skills: [],
  };
  const agentGraph = {
    maker: {},
    listBotCreationCapabilities: async () => ({
      skill: [{ id: 'triage', name: 'triage', description: 'Bug triage', available: true, joined: false }], mcp: [], toolset: [],
    }),
    autoReview: { oneShot: { requestUtilityText: async () => ({ ok: true, text: JSON.stringify(draftJson) }) } },
  };
  const services = {
    account: { authenticated: true, realm: 'cn' },
    get accountUser() { return { id: getActiveDataOwnerPushStamp().dataOwnerId }; },
    agentGraph,
    currentGateway: () => ({ endpoint: gatewayBase, credential: gatewayKey }),
    inputQueue: { profileHoldGeneration: () => hold.generation },
    listProviders: async () => ({ providers: [{
      id: 'cindy', name: 'Cindy', source: 'builtin', agents: ['claude-code'], auth: { method: 'managed' },
      access: { kind: 'managed' }, connected: true,
      routing: { 'claude-code': { upstream: 'https://cindy.test', authStrategy: 'api-key-header' } },
      models: { 'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', defaultEnabled: true,
        contextWindow: 200_000, defaultEffort: 'medium', efforts: ['medium'], supportsFastMode: false }], codex: [], pi: [] },
    }] }),
    gatewayMedia: options.media === 'none' ? undefined : options.media?.({
      root, gatewayBase, hold, assertWritable: () => admission.assertWritable(),
      serverApi: (route, request) => serverApi(route, { ...request, baseUrl: gatewayBase, redactErrorDetails: true }),
    }) ?? {
      captureGateway: () => ({ endpoint: gatewayBase, credential: gatewayKey,
        reportRejected: () => assert.fail('the fixture key is never rejected') }),
      billingCurrency: async () => 'CNY' as const,
    },
    runtime: { owner: ownerA },
    serverApi: <T>(route: string, options: Parameters<typeof serverApi>[1]) => serverApi<T>(route, { ...options,
      baseUrl: () => {
        assert.equal(typeof options.baseUrl === 'function' ? options.baseUrl() : options.baseUrl, modelAccessHost);
        return gatewayBase;
      } }),
    assertHostIpcWritable: () => admission.assertWritable(),
  };
  const wired = wireAccountsCompanions(services as unknown as AccountsCompanionsServices);
  const ctx = testAssemblyContext({
    profileDir: root,
    admission: {
      profile: lease.profile,
      assertCurrent() { admission.assertWritable(); },
      assertDeliveryCurrent() { lease.assertCurrent(); },
    },
    localDbAdmission: admission,
    companionProfile: {
      ...admission,
      profileDir: root,
      readEffectiveBotModelChain: async () => [{ harness: 'claude' as const, providerId: 'cindy', model: 'claude-sonnet-4-6', effort: '', fastMode: false }],
      resolveTaskModel: async (route: BotModelRoute) => route,
      ensureExecutionAuthority: async () => {},
      onProjectAliasesChanged() {},
      closeSession: async () => {},
      insertMessage: (async () => ({ id: 'm-welcome' })) as unknown as Parameters<typeof companionProfileFamily.bind>[0]['companionProfile']['insertMessage'],
      onChanged() {},
      log: { warn() {} },
    },
    botCreationDraft: wired.botCreationDraft,
  });
  const manifest = [botCreationDraftFamily, companionProfileFamily] as const;
  const bindings = Object.assign({}, ...Object.values(assembleHostFamilies(manifest, ctx)));
  const instanceId = randomUUID();
  const ipcRoute = createHostIpcRoute({
    instanceId, entries: HOST_IPC_ENTRIES, bindings,
    unsupported: HOST_IPC_ENTRIES.map(entry => entry.channel).filter(channel => !Object.hasOwn(bindings, channel)),
    captureReplyScope: createHostReplyScopes(ctx, manifest),
    readOwnerStamp: admission.readOwnerStamp, isOwnerBoundaryPending: admission.isOwnerBoundaryPending,
    assertWritable: () => admission.assertWritable(),
  });
  const token = randomUUID();
  const confirmations = createHostConfirmations({ current: () => true });
  const delivered: Array<{ channel: string; ok: boolean; avatar: boolean }> = [];
  const host = createHostServer({
    instanceId, token, isStartupSettled: () => true, events: createEventHub(),
    getAuthState: () => projectHostAuthState({ mode: 'cloud', owner: getActiveDataOwnerPushStamp().dataOwnerId,
      generation: getActiveDataOwnerPushStamp().ownerGeneration, deviceId: null,
      account: { authenticated: true, realm: 'cn' }, accountUser: null }),
    ipcRoute: { ...ipcRoute, async handle(request: Parameters<typeof ipcRoute.handle>[0]) {
      const response = await ipcRoute.handle(request);
      const result = (response.body as { result?: { avatarImageBase64?: unknown } }).result;
      delivered.push({ channel: request.channel, ok: !!response.body.ok, avatar: typeof result?.avatarImageBase64 === 'string' });
      return response;
    } },
    readSessionOwnerStamp: () => (isAppSessionBoundaryPending() ? null : { ...getActiveDataOwnerPushStamp() }),
    isOwnerReady: () => true,
    connectController(caller: string, send: (event: unknown) => boolean) {
      const disconnect = confirmations.connect(caller, send as never);
      return Object.assign(() => disconnect(), {
        registerDocument: (document: string, deliver: (event: unknown) => boolean) =>
          disconnect.registerDocument(document, getActiveDataOwnerPushStamp(), deliver as never),
      });
    },
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  t.after(() => { confirmations.close(); host.closeAllConnections(); return new Promise<void>(resolve => host.close(() => resolve())); });
  const baseUrl = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;

  const streams: AbortController[] = [];
  t.after(() => { for (const stream of streams) stream.abort(); });
  async function subscribe() {
    const id = randomUUID();
    const controller = new AbortController();
    streams.push(controller);
    const owner = getActiveDataOwnerPushStamp();
    const response = await fetch(`${baseUrl}/events?protocol=2&confirmations=1`, { signal: controller.signal, headers: {
      authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId ?? '', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    } });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await reader.read();
    void (async () => { try { while (!(await reader.read()).done); } catch {} })();
    return { id, signal: controller.signal, owner: { ...owner }, instance: instanceId };
  }
  let stream = await subscribe();
  const wire = { dropAvatarReplies: 0, avatarRequests: 0 };
  const proxy = createHostIpcProxy({
    baseUrl, token, instanceId, modelConnection: () => stream as never,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (!String(input).endsWith(hostIpcPath(AVATAR))) return response;
      wire.avatarRequests += 1;
      if (wire.dropAvatarReplies === 0) return response;
      wire.dropAvatarReplies -= 1;
      await response.arrayBuffer();
      throw new TypeError('terminated', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    },
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: !!getActiveDataOwnerPushStamp().dataOwnerId }),
    applyAuthState() {},
  });

  type Registration = Parameters<typeof registerHostIpcProxies>[0];
  type Listener = Parameters<Registration['ipcMain']['handle']>[1];
  const handlers = new Map<string, Listener>();
  const local = { calls: 0 };
  handlers.set(AVATAR, async () => { local.calls += 1; return { avatarImageBase64: 'local' }; });
  const entries = [...HOST_IPC_FAMILIES['bot-creation-draft'], findHostIpcEntry(CREATE)!];
  let track: ((sender: Parameters<Listener>[0]['sender']) => { id: string; signal: AbortSignal }) | null = null;
  const registered = registerHostIpcProxies({
    entries, proxy, trackWebContents: fn => { track = fn; },
    ipcMain: { removeHandler: name => { handlers.delete(name); }, handle: (name, fn) => { handlers.set(name, fn); } },
    admit: { 'trusted-app-renderer': () => {}, 'trusted-main-shell-renderer': () => assert.fail('unexpected sender'),
      'trusted-main-window-main-frame': () => assert.fail('unexpected sender') },
  });
  assert.ok(registered.includes(AVATAR));

  function openWindow() {
    const frame = { parent: null, frameToken: randomUUID(), isDestroyed: () => false, detached: false, url: 'file:///index.html', send() {} };
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, id: Math.random() });
    const event = { sender, senderFrame: frame } as unknown as Parameters<Listener>[0];
    const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args) as Promise<unknown>;
    return {
      document: () => track!(sender as unknown as Parameters<Listener>[0]['sender']),
      draft: async () => await invoke(DRAFT, { prompt: 'Draw me a companion',
        modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' } }) as { token: string; name: string; description: string },
      avatar: (draftToken: string) => invoke(AVATAR, draftToken) as Promise<{ avatarImageBase64: string }>,
      create: (body: Record<string, unknown>) => invoke(CREATE, body) as Promise<{ id: string; avatar?: string }>,
      navigate() {
        sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
        sender.emit('did-navigate');
      },
      close() { sender.emit('destroyed'); },
    };
  }

  async function switchAccount() {
    switchOwner(ownerB);
    const b = await openOwner(root, ownerB);
    dbs.push(b.client);
    setCurrentDbClient(b.client, ownerB);
    return b;
  }
  function switchDatabase() {
    const reopened = Object.assign(Object.create(a.client) as DbClient, {});
    setCurrentDbClient(reopened, ownerA);
  }
  function holdGateway() {
    gw.held = gate();
    gw.received = gate();
    return gw.held;
  }
  return {
    a, gw, local, delivered, proxy, wire, openWindow, switchAccount, switchDatabase, holdGateway,
    hold() { hold.held = true; hold.generation += 1; },
    release() { hold.held = false; },
    drainOwnerWrites() { drain.on = true; },
    endOwnerWriteDrain() { drain.on = false; },
    async resubscribe() { stream = await subscribe(); },
    async reconnect() {
      streams.at(-1)!.abort();
      stream = await subscribe();
    },
    async returnToFirstAccount() {
      switchOwner(ownerA);
      setCurrentDbClient(a.client, ownerA);
      stream = await subscribe();
    },
    blobFor: (avatar: string) => hostBlobStore.resolveSafe(avatar).absPath,
  };
}

export const avatarReplies = (f: Awaited<ReturnType<typeof fixture>>) => f.delivered.filter(item => item.channel === AVATAR && item.avatar).length;
export function report(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, scenario: string, other?: Awaited<ReturnType<typeof openOwner>>) {
  t.diagnostic(`avatar-ledger scenario=${scenario} gatewayPosts=${f.gw.posts} invocations=${f.a.invocations()} charges=${f.a.charges()}`
    + ` bots=${f.a.bots()} replies=${avatarReplies(f)} localCalls=${f.local.calls}`
    + (other ? ` nextOwnerInvocations=${other.invocations()} nextOwnerCharges=${other.charges()}` : ''));
}
