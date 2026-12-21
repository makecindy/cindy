import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_ENTRIES,
  HOST_IPC_FAMILIES,
  findHostIpcEntry,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botSkillsDir } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { resolveSystemLocale, type SupportedLocale } from '../../../desktop/src/shared/locale.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { defaultHostBotCreationDraftStore } from '../agent/wave4/botCreationDraftCore.js';
import { projectHostAuthState } from '../auth-state.ts';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { botCreationDraftFamily } from './bot-creation-draft.js';
import { companionProfileFamily } from './companion-profile.js';
import { assembleHostFamilies, createHostReplyScopes } from './manifest.js';

function createTables(db: Database.Database) {
  const { botProfiles, botProfileVersions, botSessionLinks, botLifecycleEvents, sessions, messages, projectAliases } = schema;
  for (const table of [botProfiles, botProfileVersions, botSessionLinks, botLifecycleEvents, sessions, messages, projectAliases]) {
    const columns = Object.values(getTableColumns(table)).map(
      (col) => `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}`,
    );
    db.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${columns.join(',')})`);
  }
}

function makeFakeWindow(id = randomUUID()) {
  const ac = new AbortController();
  return {
    doc: {
      id,
      signal: ac.signal,
    },
    destroy() { ac.abort(); },
  };
}

async function setupRouteFixture(t: TestContext, options: { systemLocale?: SupportedLocale | null } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-draft-route-')));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'owner-route-a', true);
  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const occupancy = await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  const lease = occupancy.admission!;
  const db = new Database(path.join(ownerRoot, 'bots.sqlite'));
  createTables(db);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const rawTx = client.tx.bind(client);
  let beforeCreateTx: (() => Promise<void> | void) | null = null;
  client.tx = async <R>(...args: Parameters<typeof client.tx>) => {
    if (args[0] === 'bots.createProfile' && beforeCreateTx) {
      await beforeCreateTx();
    }
    return rawTx<R>(...args);
  };
  setCurrentDbClient(client, 'owner-route-a');

  let held = false;
  let holdGen = 1;
  let llmCalls = 0;
  let draftCounter = 0;
  let beforeLlmReturn: (() => void) | null = null;
  const prompts: string[] = [];
  let onResolveModel: (() => Promise<void> | void) | null = null;
  let onReply: (() => void) | null = null;
  let onProfileChanged: ((botId: string, change?: 'created' | 'updated') => void) | null = null;
  const seededSkillWaiters = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
  const instanceId = randomUUID();
  const token = randomUUID();
  const owner = () => getActiveDataOwnerPushStamp();
  const state = () => {
    const { mode, dataOwnerId, generation } = getActiveAppSession();
    return projectHostAuthState({
      mode,
      owner: dataOwnerId,
      generation,
      deviceId: null,
      account: { authenticated: mode === 'cloud', realm: 'global' },
      accountUser: null,
    });
  };

  const admission = {
    readOwnerStamp: owner,
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
    profileHoldGeneration: () => holdGen,
    assertWritable() {
      lease.assertCurrent();
      if (held) throw createIpcError('PRECONDITION_FAILED', 'Profile held');
    },
  };

  const ctx = testAssemblyContext({
    profileDir: root,
    admission: {
      profile: lease.profile,
      assertCurrent() {
        lease.assertCurrent();
        if (held) throw createIpcError('PRECONDITION_FAILED', 'Profile held');
      },
      assertDeliveryCurrent() {
        lease.assertCurrent();
      },
    },
    localDbAdmission: admission,
    companionProfile: {
      ...admission,
      profileDir: root,
      readEffectiveBotModelChain: async () => [{ harness: 'claude' as const, providerId: 'cindy', model: 'claude-sonnet-4-6', effort: '', fastMode: false }],
      resolveTaskModel: async (route: BotModelRoute) => {
        if (onResolveModel) await onResolveModel();
        return route;
      },
      ensureExecutionAuthority: async () => {},
      onProjectAliasesChanged() {},
      closeSession: async () => {},
      insertMessage: (async () => ({ id: 'm-welcome' })) as unknown as Parameters<typeof companionProfileFamily.bind>[0]['companionProfile']['insertMessage'],
      onChanged(botId: string, change?: 'created' | 'updated') {
        onProfileChanged?.(botId, change);
        const candidate = path.join(botSkillsDir(ownerRoot, botId), 'repro-steps', 'SKILL.md');
        if (fs.existsSync(candidate)) {
          seededSkillWaiters.get(botId)?.resolve(candidate);
          seededSkillWaiters.get('*')?.resolve(candidate);
        }
      },
      log: { warn() {} },
    },
    botCreationDraft: {
      capture() {
        return {
          assertCurrent() {},
          listProviders: async () => [{
            id: 'cindy',
            name: 'Cindy',
            source: 'builtin',
            agents: ['claude-code'],
            auth: { method: 'managed' },
            access: { kind: 'managed' },
            routing: { 'claude-code': { upstream: 'https://cindy.test', authStrategy: 'api-key-header' } },
            connected: true,
            models: {
              'claude-code': [{
                id: 'claude-sonnet-4-6',
                name: 'Claude Sonnet 4.6',
                defaultEnabled: true,
                contextWindow: 200_000,
                defaultEffort: 'medium',
                efforts: ['medium'],
                supportsFastMode: false,
              }],
              codex: [],
              pi: [],
            },
          }],
          listCreationCapabilities: async () => ({
            skill: [{ id: 'triage', name: 'triage', description: 'Bug triage', available: true, joined: false }],
            mcp: [],
            toolset: [],
          }),
          waitForVisibilityMirror: async () => {},
          getVisibilityOverride: () => undefined,
          ...(options.systemLocale !== null && { resolveLocale: () => options.systemLocale ?? 'zh-CN' }),
          requestUtilityText: async (prompt: string) => {
            prompts.push(prompt);
            llmCalls++;
            const idx = ++draftCounter;
            beforeLlmReturn?.();
            return {
              ok: true,
              text: JSON.stringify({
                name: idx === 1 ? 'TriageBot' : `TriageBot${idx}`,
                description: 'I triage incoming issues.',
                background: 'Expert bug triager.',
                conversationStyle: 'Brief and accurate.',
                avatarPrompt: 'clean blue icon',
                skillRefs: ['triage'],
                mcpRefs: [],
                toolsetRefs: [],
                skills: [{ slug: 'repro-steps', name: 'repro-steps', description: 'Capture repro steps', body: '# Repro\nList steps.' }],
              }),
            };
          },
        };
      },
    },
  });

  const manifest = [botCreationDraftFamily, companionProfileFamily] as const;
  const bound = assembleHostFamilies(manifest, ctx);
  const bindings = Object.assign({}, ...Object.values(bound));
  const unsupported = HOST_IPC_ENTRIES
    .map((entry) => entry.channel)
    .filter((channel) => !Object.prototype.hasOwnProperty.call(bindings, channel));
  const ipcRoute = createHostIpcRoute({
    instanceId,
    entries: HOST_IPC_ENTRIES,
    bindings,
    unsupported,
    captureReplyScope: createHostReplyScopes(ctx, manifest),
    readOwnerStamp: owner,
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
    assertWritable: () => admission.assertWritable(),
  });

  let latestServerDisconnect: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  let lastIpcResponse: Awaited<ReturnType<typeof ipcRoute.handle>> | null = null;
  const confirmations = createHostConfirmations({ current: () => true });
  const server = createHostServer({
    instanceId,
    token,
    isStartupSettled: () => true,
    getAuthState: state,
    ipcRoute: {
      ...ipcRoute,
      async handle(request: Parameters<typeof ipcRoute.handle>[0]) {
        const res = await ipcRoute.handle(request);
        lastIpcResponse = res;
        onReply?.();
        return res;
      },
    },
    events: createEventHub(),
    readSessionOwnerStamp: () => (isAppSessionBoundaryPending() ? null : { ...owner() }),
    isOwnerReady: () => true,
    connectController(caller: string, send: (event: unknown) => boolean) {
      const disconnected = Promise.withResolvers<void>();
      latestServerDisconnect = disconnected;
      const disconnect = confirmations.connect(caller, send as never);
      return Object.assign(() => { disconnect(); disconnected.resolve(); }, {
        registerDocument(document: string, deliver: (event: unknown) => boolean) {
          return disconnect.registerDocument(document, owner(), deliver as never);
        },
      });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const nativeHeaders = { authorization: `Bearer ${token}`, [HOST_INSTANCE_HEADER]: instanceId };
  const streams: AbortController[] = [];

  async function subscribe() {
    const id = randomUUID();
    const controller = new AbortController();
    streams.push(controller);
    const stamp = owner();
    const response = await fetch(`${baseUrl}/events?protocol=2&confirmations=1`, {
      signal: controller.signal,
      headers: {
        ...nativeHeaders,
        'x-cindy-model-connection': id,
        'x-cindy-host-owner': stamp.dataOwnerId ?? '',
        'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
      },
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await reader.read();
    const serverClosed = latestServerDisconnect;
    assert.ok(serverClosed);
    void (async () => {
      try { while (!(await reader.read()).done); } catch {}
      controller.abort();
    })();
    return {
      id,
      signal: controller.signal,
      owner: { ...stamp },
      instance: instanceId,
      async closeAndWaitHost() {
        controller.abort();
        await serverClosed.promise;
      },
      close() { controller.abort(); },
    };
  }

  let activeStream = await subscribe();
  const makeProxy = (getStream: () => typeof activeStream | undefined = () => activeStream,
    readUiLocale?: () => SupportedLocale) => createHostIpcProxy({
    baseUrl,
    token,
    instanceId,
    readUiLocale,
    modelConnection: () => getStream() as never,
    readOwner: () => ({ ...owner(), canEnterApp: !!owner().dataOwnerId }),
    applyAuthState() {},
  });
  const proxy = makeProxy();

  const rawPost = async (channel: string, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) => {
    const entry = findHostIpcEntry(channel)!;
    const response = await fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
      method: 'POST',
      headers: {
        ...nativeHeaders,
        'content-type': 'application/json',
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        ...extraHeaders,
      },
      body: JSON.stringify({ owner: owner(), ...body }),
    });
    return { status: response.status, body: await response.json() as { ok: boolean; error?: { code?: string; message?: string }; result?: unknown } };
  };

  t.after(async () => {
    for (const s of streams) s.abort();
    confirmations.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    defaultHostBotCreationDraftStore.clear(client);
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const countBots = () => Number(db.prepare('SELECT COUNT(*) FROM bot_profiles').pluck().get());
  const waitSeededSkill = (botId = '*') => {
    const existing = botId !== '*' ? path.join(botSkillsDir(ownerRoot, botId), 'repro-steps', 'SKILL.md') : null;
    if (existing && fs.existsSync(existing)) return Promise.resolve(existing);
    const waiter = Promise.withResolvers<string>();
    seededSkillWaiters.set(botId, waiter);
    return waiter.promise;
  };

  return {
    root,
    ownerRoot,
    baseUrl,
    token,
    instanceId,
    db,
    ipcRoute,
    proxy,
    makeProxy,
    subscribe,
    rawPost,
    countBots,
    waitSeededSkill,
    get activeStream() { return activeStream; },
    setActiveStream(next: typeof activeStream) { activeStream = next; },
    hold() { held = true; holdGen++; },
    releaseHold() { held = false; },
    setBeforeLlmReturn(fn: (() => void) | null) { beforeLlmReturn = fn; },
    setOnResolveModel(fn: (() => Promise<void> | void) | null) { onResolveModel = fn; },
    setBeforeCreateTx(fn: (() => Promise<void> | void) | null) { beforeCreateTx = fn; },
    setOnReply(fn: (() => void) | null) { onReply = fn; },
    setOnProfileChanged(fn: ((botId: string, change?: 'created' | 'updated') => void) | null) { onProfileChanged = fn; },
    get lastIpcResponse() { return lastIpcResponse; },
    get llmCalls() { return llmCalls; },
    prompts,
  };
}

test('contract registry mounts generate-draft, generate-avatar and create:v2 with native connection scope and keeps group detail in the read-only rooms contract', () => {
  assert.deepEqual(
    HOST_IPC_FAMILIES['bot-creation-draft'].map((entry) => entry.channel),
    ['local-db:bots:create:v2', 'local-db:bots:generate-avatar', 'local-db:bots:generate-draft'],
  );
  for (const ch of ['local-db:bots:generate-draft', 'local-db:bots:generate-avatar', 'local-db:bots:create:v2']) {
    const entry = findHostIpcEntry(ch)!;
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.access, 'write');
  }
  const ordinaryCreate = findHostIpcEntry('local-db:bots:create')!;
  assert.equal(ordinaryCreate.nativeOnly, undefined);
  assert.equal(ordinaryCreate.documentScope, undefined);
  const lifecycle = findHostIpcEntry('maker:bot-lifecycle:action');
  assert.ok(lifecycle);
  assert.ok(HOST_IPC_FAMILIES['wave4-bot-records'].some(entry => entry.channel === lifecycle.channel));
  assert.equal(HOST_IPC_FAMILIES['bot-creation-draft'].some(entry => entry.channel === lifecycle.channel), false);
  assert.equal(lifecycle.access, 'write');
  assert.deepEqual(lifecycle.audience, ['local']);
  assert.equal(lifecycle.nativeOnly, true);
  assert.equal(lifecycle.documentScope, 'connection');
  const groupDetail = findHostIpcEntry('maker:bot-group:get');
  assert.ok(groupDetail);
  assert.ok(HOST_IPC_FAMILIES['wave4-group-rooms'].some(entry => entry.channel === groupDetail.channel));
  assert.equal(groupDetail.access, 'read');
  assert.equal(groupDetail.nativeOnly, true);
  assert.equal(groupDetail.documentScope, 'connection');
});

test('draft creation enforces real native window SSE document lifetime across positive, bypass, cross-window, reload, same-ID regen, mid-flight revocation, ordinary create, and post-commit hold/recovery', async (t) => {
  const f = await setupRouteFixture(t);
  const winA = makeFakeWindow();
  const winB = makeFakeWindow();
  const generateEntry = findHostIpcEntry('local-db:bots:generate-draft')!;
  const createEntry = findHostIpcEntry('local-db:bots:create')!;

  const generateFor = (doc: { id: string; signal: AbortSignal }, prompt: string, proxy = f.proxy) =>
    proxy.invoke(generateEntry, [{
      prompt,
      modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
    }], doc) as Promise<{ token: string; name: string; description: string; skills: string[] }>;

  const draft = await generateFor(winA.doc, 'Create a triage companion');
  assert.equal(draft.name, 'TriageBot');
  assert.deepEqual(draft.skills, ['triage', 'repro-steps']);
  assert.equal(f.countBots(), 0);

  const legacyBypass = await f.rawPost(
    'local-db:bots:create',
    { args: [{ name: draft.name, description: draft.description, creationDraftToken: draft.token }] },
    { [HOST_IPC_CALLER_DOCUMENT_HEADER]: winA.doc.id },
  );
  assert.equal(legacyBypass.status, 403);
  assert.equal(legacyBypass.body.error?.code, 'PERMISSION_DENIED');
  assert.equal(f.countBots(), 0);

  const noSseV2 = await f.rawPost(
    'local-db:bots:create:v2',
    { args: [{ name: draft.name, description: draft.description, creationDraftToken: draft.token }] },
    { [HOST_IPC_CALLER_DOCUMENT_HEADER]: winA.doc.id },
  );
  assert.equal(noSseV2.status, 403);
  assert.equal(noSseV2.body.error?.code, 'audience_denied');
  assert.equal(f.countBots(), 0);

  await assert.rejects(
    f.proxy.invoke(createEntry, [{ name: draft.name, creationDraftToken: draft.token }]),
    { code: 'PERMISSION_DENIED' },
  );
  const disconnectedProxy = f.makeProxy(() => undefined);
  await assert.rejects(
    disconnectedProxy.invoke(createEntry, [{ name: draft.name, creationDraftToken: draft.token }], winA.doc),
    { code: 'CONNECTION_CANCELLED' },
  );
  assert.equal(f.countBots(), 0);

  await assert.rejects(
    f.proxy.invoke(createEntry, [{ name: 'External', creationDraftToken: 'another-process' }], winA.doc),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(f.countBots(), 0);

  await assert.rejects(
    f.proxy.invoke(createEntry, [{ name: draft.name, description: draft.description, creationDraftToken: draft.token }], winB.doc),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(f.countBots(), 0);

  const streamB = await f.subscribe();
  const spoofedDoc = await f.rawPost(
    'local-db:bots:create:v2',
    { args: [{ name: draft.name, creationDraftToken: draft.token }], documentTicket: 'fake-ticket' },
    { [HOST_IPC_CALLER_DOCUMENT_HEADER]: winA.doc.id, 'x-cindy-model-connection': streamB.id },
  );
  assert.equal(spoofedDoc.status, 403);
  assert.equal(spoofedDoc.body.error?.code, 'PERMISSION_DENIED');
  assert.equal(f.countBots(), 0);

  const profile = await f.proxy.invoke(createEntry, [{
    name: draft.name,
    description: draft.description,
    creationDraftToken: draft.token,
    prepareInvitation: true,
    locale: 'zh-CN',
  }], winA.doc) as { id: string; name: string };
  assert.equal(profile.name, 'TriageBot');
  assert.equal(f.countBots(), 1);
  const skillPath = await f.waitSeededSkill(profile.id);
  assert.equal(fs.existsSync(skillPath), true);

  const plain = await disconnectedProxy.invoke(createEntry, [{
    id: 'plain-no-doc',
    name: 'Plain Companion',
    capabilities: { modelChain: [{ harness: 'claude', providerId: 'cindy', model: 'claude-sonnet-4-6', effort: '', fastMode: false }] },
  }]) as { id: string; name: string };
  assert.equal(plain.id, 'plain-no-doc');
  assert.equal(f.countBots(), 2);

  const draftBeforeReload = await generateFor(winA.doc, 'Before reload');
  winA.destroy();
  f.proxy.retireDocument?.(winA.doc.id);
  const winAReloaded = makeFakeWindow();
  await assert.rejects(
    f.proxy.invoke(createEntry, [{ name: draftBeforeReload.name, creationDraftToken: draftBeforeReload.token }], winAReloaded.doc),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(f.countBots(), 2);

  const reusedId = randomUUID();
  const winSameIdGen1 = makeFakeWindow(reusedId);
  const draftGen1 = await generateFor(winSameIdGen1.doc, 'Same ID generation 1');
  await f.activeStream.closeAndWaitHost();
  const streamGen2 = await f.subscribe();
  f.setActiveStream(streamGen2);
  const proxyGen2 = f.makeProxy(() => streamGen2);
  const winSameIdGen2 = makeFakeWindow(reusedId);
  await assert.rejects(
    proxyGen2.invoke(createEntry, [{ name: draftGen1.name, creationDraftToken: draftGen1.token }], winSameIdGen2.doc),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(f.countBots(), 2);

  const winMid = makeFakeWindow();
  const draftMidHold = await generateFor(winMid.doc, 'Mid-flight hold', proxyGen2);
  f.setOnResolveModel(() => { f.hold(); });
  await assert.rejects(
    proxyGen2.invoke(createEntry, [{
      name: draftMidHold.name,
      creationDraftToken: draftMidHold.token,
      prepareInvitation: true,
    }], winMid.doc),
    { code: 'PRECONDITION_FAILED' },
  );
  f.setOnResolveModel(null);
  f.releaseHold();
  assert.equal(f.countBots(), 2);

  const draftMidDrop = await generateFor(winMid.doc, 'Mid-flight SSE drop', proxyGen2);
  f.setOnResolveModel(async () => { await streamGen2.closeAndWaitHost(); });
  await assert.rejects(
    proxyGen2.invoke(createEntry, [{
      name: draftMidDrop.name,
      creationDraftToken: draftMidDrop.token,
      prepareInvitation: true,
    }], winMid.doc),
  );
  f.setOnResolveModel(null);
  assert.equal(f.countBots(), 2);

  const streamGen3 = await f.subscribe();
  f.setActiveStream(streamGen3);
  const proxyGen3 = f.makeProxy(() => streamGen3);
  const winPreCommit = makeFakeWindow();
  const draftPreCommit = await generateFor(winPreCommit.doc, 'Pre-commit SSE drop', proxyGen3);
  f.setBeforeCreateTx(async () => { await streamGen3.closeAndWaitHost(); });
  await assert.rejects(
    proxyGen3.invoke(createEntry, [{
      name: draftPreCommit.name,
      creationDraftToken: draftPreCommit.token,
    }], winPreCommit.doc),
  );
  f.setBeforeCreateTx(null);
  assert.equal(f.countBots(), 2);

  const streamGen4 = await f.subscribe();
  f.setActiveStream(streamGen4);
  const proxyGen4 = f.makeProxy(() => streamGen4);
  const winPost = makeFakeWindow();
  const draftHoldDelivery = await generateFor(winPost.doc, 'Post-commit pure hold delivery', proxyGen4);
  f.setOnReply(() => { f.hold(); });
  const deliveredUnderHold = await proxyGen4.invoke(createEntry, [{
    name: draftHoldDelivery.name,
    description: draftHoldDelivery.description,
    creationDraftToken: draftHoldDelivery.token,
  }], winPost.doc) as { id: string; name: string };
  f.setOnReply(null);
  f.releaseHold();
  assert.equal(deliveredUnderHold.name, draftHoldDelivery.name);
  assert.equal(f.countBots(), 3);

  const winPostCancel = makeFakeWindow();
  const draftBgRecovery = await generateFor(winPostCancel.doc, 'Post-commit bg recovery', proxyGen4);
  let committedBotId = '';
  f.setOnProfileChanged((botId, change) => {
    if (change === 'created') {
      committedBotId = botId;
      winPostCancel.destroy();
    }
  });
  await assert.rejects(
    proxyGen4.invoke(createEntry, [{
      name: draftBgRecovery.name,
      description: draftBgRecovery.description,
      creationDraftToken: draftBgRecovery.token,
      prepareInvitation: true,
      locale: 'zh-CN',
    }], winPostCancel.doc),
  );
  f.setOnProfileChanged(null);
  assert.ok(committedBotId);
  assert.equal(f.countBots(), 4);
  const bgSkillPath = await f.waitSeededSkill(committedBotId);
  assert.equal(fs.existsSync(bgSkillPath), true);

  const winSwitch = makeFakeWindow();
  const draftSwitch = await generateFor(winSwitch.doc, 'Account switch mid-flight', proxyGen4);
  f.setOnResolveModel(() => { commitVolatileAppSession('cloud', 'owner-route-b', true); });
  await assert.rejects(
    proxyGen4.invoke(createEntry, [{
      name: draftSwitch.name,
      creationDraftToken: draftSwitch.token,
      prepareInvitation: true,
    }], winSwitch.doc),
    { code: 'RESULT_UNKNOWN' },
  );
  f.setOnResolveModel(null);
  assert.equal(f.lastIpcResponse?.status, 409);
  assert.equal((f.lastIpcResponse?.body as { error?: { code?: string } } | undefined)?.error?.code, 'owner_scope_changed');
  assert.equal(f.countBots(), 4);

  const streamOwnerB = await f.subscribe();
  f.setActiveStream(streamOwnerB);
  const proxyOwnerB = f.makeProxy(() => streamOwnerB);
  const winOwnerB = makeFakeWindow();
  await assert.rejects(
    proxyOwnerB.invoke(createEntry, [{
      name: draftSwitch.name,
      creationDraftToken: draftSwitch.token,
    }], winOwnerB.doc),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(f.countBots(), 4);

  commitVolatileAppSession('cloud', 'owner-route-a', true);
  const streamFinal = await f.subscribe();
  f.setActiveStream(streamFinal);
  const proxyFinal = f.makeProxy(() => streamFinal);
  const winHoldGen = makeFakeWindow();
  const callsBeforeHold = f.llmCalls;
  f.hold();
  await assert.rejects(
    generateFor(winHoldGen.doc, 'Blocked during hold', proxyFinal),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(f.llmCalls, callsBeforeHold);
  f.releaseHold();

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some((ms) => ms > 0), 'expected positive slow-fs delay on route test');
    t.diagnostic(`slow-fs bot-draft-route ops=${trace.first.length} max=${Math.max(...trace.first)}ms`);
  }
});

const localeCases: Array<[SupportedLocale | null, SupportedLocale | undefined, string]> = [
  ['en', 'zh-CN', 'zh-CN'],
  ['zh-CN', 'en', 'en'],
  [null, undefined, resolveSystemLocale(Intl.DateTimeFormat().resolvedOptions().locale)],
  ['ja', undefined, 'ja'],
];
for (const [systemLocale, windowLocale, expected] of localeCases) {
  test(`generate-draft writes in ${expected} for Host system locale ${systemLocale ?? 'unset'} and window locale ${windowLocale ?? 'unset'}`, async (t) => {
    const f = await setupRouteFixture(t, { systemLocale });
    const proxy = f.makeProxy(undefined, windowLocale && (() => windowLocale));
    await proxy.invoke(findHostIpcEntry('local-db:bots:generate-draft')!, [{
      prompt: 'Create a triage companion',
      modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
    }], makeFakeWindow().doc);
    assert.equal(f.prompts.length, 1);
    assert.match(f.prompts[0], new RegExp(`Write in ${expected}\\.`));
  });
}

test('local-db:bots:generate-draft and local-db:bots:create:v2 refuse Device Link callers with zero writes', async (t) => {
  const f = await setupRouteFixture(t);
  const draftBindings = botCreationDraftFamily.bind(testAssemblyContext({ profileDir: f.root }));
  const before = f.countBots();
  await runDeviceLinkInvokeContext({
    controllerDeviceId: 'peer-1',
    channel: 'local-db:bots:generate-draft',
  }, async () => {
    await assert.rejects(
      async () => draftBindings['local-db:bots:generate-draft']!([{ prompt: 'remote', modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' } }], {
        caller: 'local',
        owner: getActiveDataOwnerPushStamp(),
        signal: new AbortController().signal,
      }),
      { code: 'PERMISSION_DENIED' },
    );
  });
  await runDeviceLinkInvokeContext({
    controllerDeviceId: 'peer-1',
    channel: 'local-db:bots:create:v2',
  }, async () => {
    await assert.rejects(
      async () => draftBindings['local-db:bots:create:v2']!([{ name: 'RemoteDraft', creationDraftToken: 'tok-remote' }], {
        caller: 'local',
        owner: getActiveDataOwnerPushStamp(),
        signal: new AbortController().signal,
      }),
      { code: 'PERMISSION_DENIED' },
    );
  });
  const deviceRouteReply = await f.ipcRoute.handle({
    channel: 'local-db:bots:create:v2',
    caller: 'device:peer-1',
    headers: { [HOST_INSTANCE_HEADER]: f.instanceId },
    body: { args: [{ name: 'RemoteDraft', creationDraftToken: 'tok-remote' }], owner: getActiveDataOwnerPushStamp() },
    signal: new AbortController().signal,
  });
  assert.equal(deviceRouteReply.status, 403);
  assert.equal(f.countBots(), before);
});
