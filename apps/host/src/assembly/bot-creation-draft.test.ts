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
  HOST_IPC_ENTRIES,
  HOST_IPC_FAMILIES,
  findHostIpcEntry,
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

function makeFakeWindow() {
  const ac = new AbortController();
  return {
    doc: {
      id: randomUUID(),
      signal: ac.signal,
    },
    destroy() { ac.abort(); },
  };
}

async function setupRouteFixture(t: TestContext) {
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
  setCurrentDbClient(client, 'owner-route-a');

  let held = false;
  let holdGen = 1;
  let llmCalls = 0;
  let beforeLlmReturn: (() => void) | null = null;
  const seededSkill = Promise.withResolvers<string>();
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
      resolveTaskModel: async (route: BotModelRoute) => route,
      ensureExecutionAuthority: async () => {},
      onProjectAliasesChanged() {},
      closeSession: async () => {},
      insertMessage: (async () => ({ id: 'm-welcome' })) as unknown as Parameters<typeof companionProfileFamily.bind>[0]['companionProfile']['insertMessage'],
      onChanged(botId: string) {
        const candidate = path.join(botSkillsDir(ownerRoot, botId), 'repro-steps', 'SKILL.md');
        if (fs.existsSync(candidate)) seededSkill.resolve(candidate);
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
          resolveLocale: () => 'zh-CN',
          requestUtilityText: async () => {
            llmCalls++;
            beforeLlmReturn?.();
            return {
              ok: true,
              text: JSON.stringify({
                name: 'TriageBot',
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

  const confirmations = createHostConfirmations({ current: () => true });
  const server = createHostServer({
    instanceId,
    token,
    isStartupSettled: () => true,
    getAuthState: state,
    ipcRoute,
    events: createEventHub(),
    readSessionOwnerStamp: () => (isAppSessionBoundaryPending() ? null : { ...owner() }),
    isOwnerReady: () => true,
    connectController(caller: string, send: (event: unknown) => boolean) {
      const disconnect = confirmations.connect(caller, send as never);
      return Object.assign(() => disconnect(), {
        registerDocument(document: string, deliver: (event: unknown) => boolean) {
          return disconnect.registerDocument(document, owner(), deliver as never);
        },
      });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const native = { authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId };
  const streams: AbortController[] = [];

  async function subscribe() {
    const id = randomUUID();
    const controller = new AbortController();
    streams.push(controller);
    const stamp = owner();
    const response = await fetch(`${baseUrl}/events?protocol=2&confirmations=1`, {
      signal: controller.signal,
      headers: {
        ...native,
        'x-cindy-model-connection': id,
        'x-cindy-host-owner': stamp.dataOwnerId ?? '',
        'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
      },
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await reader.read();
    void (async () => {
      try { while (!(await reader.read()).done); } catch {}
      controller.abort();
    })();
    return { id, signal: controller.signal, owner: { ...stamp }, instance: instanceId };
  }

  const stream = await subscribe();
  const proxy = createHostIpcProxy({
    baseUrl,
    token,
    instanceId,
    modelConnection: () => stream as never,
    readOwner: () => ({ ...owner(), canEnterApp: !!owner().dataOwnerId }),
    applyAuthState() {},
  });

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

  return {
    root,
    ownerRoot,
    proxy,
    seededSkill: seededSkill.promise,
    hold() { held = true; holdGen++; },
    releaseHold() { held = false; },
    setBeforeLlmReturn(fn: (() => void) | null) { beforeLlmReturn = fn; },
    get llmCalls() { return llmCalls; },
  };
}

test('contract registry mounts local-db:bots:generate-draft and keeps avatar, lifecycle action, and bot-group:get in A', () => {
  assert.deepEqual(
    HOST_IPC_FAMILIES['bot-creation-draft'].map((entry) => entry.channel),
    ['local-db:bots:generate-draft'],
  );
  assert.ok(findHostIpcEntry('local-db:bots:generate-draft'));
  assert.equal(findHostIpcEntry('local-db:bots:generate-avatar'), undefined);
  assert.equal(findHostIpcEntry('maker:bot-lifecycle:action'), undefined);
  assert.equal(findHostIpcEntry('maker:bot-group:get'), undefined);
});

test('local-db:bots:generate-draft runs end-to-end through Desktop proxy, SSE document lifetime, HTTP route, and local-db:bots:create', async (t) => {
  const f = await setupRouteFixture(t);
  const winA = makeFakeWindow();
  const winB = makeFakeWindow();
  const generateEntry = findHostIpcEntry('local-db:bots:generate-draft')!;
  const createEntry = findHostIpcEntry('local-db:bots:create')!;

  const draft = await f.proxy.invoke(generateEntry, [{
    prompt: 'Create a triage companion',
    modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
  }], winA.doc) as { token: string; name: string; description: string; skills: string[] };
  assert.equal(draft.name, 'TriageBot');
  assert.deepEqual(draft.skills, ['triage', 'repro-steps']);

  await assert.rejects(
    f.proxy.invoke(createEntry, [{
      name: draft.name,
      description: draft.description,
      creationDraftToken: draft.token,
    }], winB.doc),
    /伙伴草稿已过期/,
  );

  const profile = await f.proxy.invoke(createEntry, [{
    name: draft.name,
    description: draft.description,
    creationDraftToken: draft.token,
    prepareInvitation: true,
    locale: 'zh-CN',
  }], winA.doc) as { id: string; name: string };
  assert.equal(profile.name, 'TriageBot');

  const skillPath = await f.seededSkill;
  assert.equal(fs.existsSync(skillPath), true);

  const callsBeforeHold = f.llmCalls;
  f.hold();
  await assert.rejects(
    f.proxy.invoke(generateEntry, [{
      prompt: 'Blocked during hold',
      modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
    }], winA.doc),
    /Profile held|PRECONDITION_FAILED/,
  );
  assert.equal(f.llmCalls, callsBeforeHold);
  f.releaseHold();

  f.setBeforeLlmReturn(() => commitVolatileAppSession('cloud', 'owner-route-b', true));
  await assert.rejects(
    f.proxy.invoke(generateEntry, [{
      prompt: 'Account switched mid-flight',
      modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
    }], winB.doc),
  );

  winA.destroy();
  winB.destroy();

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some((ms) => ms > 0), 'expected positive slow-fs delay on route test');
    t.diagnostic(`slow-fs bot-draft-route ops=${trace.first.length} max=${Math.max(...trace.first)}ms`);
  }
});

test('local-db:bots:generate-draft refuses Device Link callers directly at binding level', async (t) => {
  const f = await setupRouteFixture(t);
  const binding = botCreationDraftFamily.bind(testAssemblyContext({ profileDir: f.root }))['local-db:bots:generate-draft']!;
  await runDeviceLinkInvokeContext({
    controllerDeviceId: 'peer-1',
    channel: 'local-db:bots:generate-draft',
  }, async () => {
    await assert.rejects(
      async () => binding([{ prompt: 'remote', modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' } }], {
        caller: 'local',
        owner: getActiveDataOwnerPushStamp(),
        signal: new AbortController().signal,
      }),
      /PERMISSION_DENIED|local only/,
    );
  });
});
