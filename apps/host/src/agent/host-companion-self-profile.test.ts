import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ProviderView } from '@cindy/model-providers';
import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import {
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  clearCurrentDbClient,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  botProfiles,
  botProfileVersions,
  botRuntimeSnapshots,
  botSessionLinks,
  mediaBlobs,
  mediaRefs,
  messages,
  projectAliases,
  schedules,
  sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { companionHomes } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { hostBlobStore } from '../media-store.ts';
import { configureHostOwner } from './claude-auth.mjs';
import {
  createHostCompanionRuntimeRefresher,
  createHostCompanionSettingsService,
  validateHostBotModelRoute,
} from './companion-settings.ts';
import { createHostToolService } from './host-tools.ts';
import { HOST_PROFILE_IN_USE_BY_DESKTOP } from './profile-coexistence.ts';
import type { ProfileHold } from './profile-hold.ts';

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeSyntheticPng(seedByte: number): Buffer {
  const header = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const payload = Buffer.from([
    0x00, 0x00, 0x00, 0x04, 0x74, 0x45, 0x58, 0x74,
    seedByte & 0xff, 0x61, 0x62, 0x63, 0x00, 0x00, 0x00, 0x00,
  ]);
  const end = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([header, payload, end]);
}

function openTestSqlite(ownerId: string) {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [
    sessions,
    messages,
    botProfiles,
    botProfileVersions,
    botRuntimeSnapshots,
    botSessionLinks,
    mediaBlobs,
    mediaRefs,
    projectAliases,
    schedules,
  ]) {
    sqlite.exec(
      `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`)
        .join(',')})`,
    );
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  return { sqlite, db };
}

function parseMcpText(result: unknown): Record<string, any> {
  const content = (result as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  const block = content.find(item => item.type === 'text' && typeof item.text === 'string');
  assert.ok(block && typeof block.text === 'string', `expected text MCP result: ${JSON.stringify(result)}`);
  return JSON.parse(block.text) as Record<string, any>;
}

function buildTestProviders(): ProviderView[] {
  return [
    {
      id: 'openai-main',
      name: 'OpenAI Main',
      source: 'user',
      connected: true,
      suspended: false,
      modelDiscoveryFailure: null,
      agents: ['codex', 'pi'],
      routing: {
        codex: { protocol: 'openai-responses', baseUrl: 'https://api.example.test/v1' },
        pi: { protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1' },
      },
      models: {
        codex: [
          {
            id: 'gpt-5.4',
            displayName: 'GPT-5.4',
            mode: 'chat',
            defaultEnabled: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            supportsFastMode: true,
            supportsUltrafastMode: false,
          },
          {
            id: 'gpt-5.4-mini',
            displayName: 'GPT-5.4 Mini',
            mode: 'chat',
            defaultEnabled: true,
            efforts: ['low', 'medium'],
            defaultEffort: 'low',
            supportsFastMode: false,
            supportsUltrafastMode: false,
          },
        ],
        pi: [
          {
            id: 'pi-model-1',
            displayName: 'Pi Model 1',
            mode: 'chat',
            defaultEnabled: true,
            efforts: ['low', 'medium'],
            defaultEffort: 'medium',
            supportsFastMode: false,
            supportsUltrafastMode: false,
          },
        ],
      },
    } as unknown as ProviderView,
  ];
}

interface Harness {
  profileDir: string;
  ownerId: string;
  sqlite: Database.Database;
  db: ReturnType<typeof createDbClientForHandle>;
  tools: ReturnType<typeof createHostToolService>;
  settings: ReturnType<typeof createHostCompanionSettingsService>;
  alphaWorkspace: string;
  confirmRequests: Array<{ sessionId: string; request: InteractionRequest }>;
  onChangedCalls: string[];
  refreshCalls: Array<{ sessionId: string; reason: 'model' | 'profile' }>;
  setConfirmHandler(fn: (sessionId: string, request: InteractionRequest) => Promise<InteractionDecision>): void;
  setHold(hold: ProfileHold | null): void;
  setTurnInput(sessionId: string, patch: Partial<{ ownerInput: boolean; key: string; boundary: string; permissionMode: string; planModeEnabled: boolean }>): void;
  setCallerBlocked(fn: (sessionId: string) => boolean): void;
  setCurrent(value: boolean): void;
  connectMcp(sessionId: string, agentKind?: 'codex' | 'pi'): Promise<{ client: Client; close(): Promise<void> }>;
  close(): Promise<void>;
}

function createSelfProfileHarness(
  ownerId = 'owner-self-profile-1',
  options?: {
    modelGroupState?: () => 'active' | 'deleted' | 'preview-null' | 'preview-throw';
    customRefresh?: (sessionId: string, reason: 'model' | 'profile') => void;
  },
): Harness {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-self-profile-'));
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  companionHomes.reset();
  const { sqlite, db } = openTestSqlite(ownerId);

  const ownerRoot = ownerScopedUserDataPath();
  const alphaWorkspace = path.join(ownerRoot, 'bots', 'bot_alpha', 'workspace');
  fs.mkdirSync(path.join(alphaWorkspace, '.cindy', 'settings'), { recursive: true });
  const otherWorkspace = path.join(ownerRoot, 'bots', 'bot_other', 'workspace');
  fs.mkdirSync(path.join(otherWorkspace, '.cindy', 'settings'), { recursive: true });

  const defaultRoute = {
    harness: 'codex' as const,
    providerId: 'openai-main',
    model: 'gpt-5.4',
    effort: 'medium',
    fastMode: false as const,
  };
  const providers = buildTestProviders();
  const availableAgents = () => new Set<'cc' | 'codex' | 'pi'>(['codex', 'pi']);

  sqlite.exec(`
    INSERT INTO sessions(id, source, title, status, agent_kind, working_dir, permission_mode, plan_mode_enabled, created_at, updated_at)
    VALUES
      ('sess_alpha_main', 'bot', 'Alpha', 'active', 'codex', '${alphaWorkspace.replace(/\\/g, '\\\\')}', 'auto', 0, 100, 100),
      ('sess_alpha_group', 'bot', 'Group', 'active', 'codex', '${alphaWorkspace.replace(/\\/g, '\\\\')}', 'auto', 0, 100, 100),
      ('sess_alpha_thread', 'bot', 'Thread', 'active', 'codex', '${alphaWorkspace.replace(/\\/g, '\\\\')}', 'auto', 0, 100, 100),
      ('sess_alpha_remote', 'bot', 'Remote', 'active', 'codex', '${alphaWorkspace.replace(/\\/g, '\\\\')}', 'auto', 0, 100, 100),
      ('sess_other_main', 'bot', 'Other', 'active', 'codex', '${otherWorkspace.replace(/\\/g, '\\\\')}', 'auto', 0, 100, 100),
      ('sess_ordinary', 'manual', 'Ordinary', 'active', 'codex', '${profileDir.replace(/\\/g, '\\\\')}', 'auto', 0, 100, 100);
    UPDATE sessions SET remote_host_id = 'ssh-remote-1' WHERE id = 'sess_alpha_remote';
    INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, current_version, canonical_session_id, created_at, updated_at)
    VALUES
      ('bot_alpha', 'Alpha', 'Initial bio', '🦊', 'violet', 'active', 1, 'sess_alpha_main', 100, 100),
      ('bot_other', 'OtherBuddy', 'Other bio', '🐻', 'blue', 'active', 1, 'sess_other_main', 100, 100);
    INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
    VALUES
      ('v_alpha_1', 'bot_alpha', 1, 'Alpha initial identity', '${JSON.stringify({ projectMode: true, userContextSource: 'Initial about user', memory: true, permissions: 'auto' })}', 100),
      ('v_other_1', 'bot_other', 1, 'Other identity', '${JSON.stringify({ projectMode: true, userContextSource: 'Other about user', memory: true, permissions: 'auto' })}', 100);
    INSERT INTO bot_session_links(id, bot_id, session_id, role, created_at)
    VALUES
      ('l_alpha_main', 'bot_alpha', 'sess_alpha_main', 'canonical', 100),
      ('l_alpha_group', 'bot_alpha', 'sess_alpha_group', 'group', 100),
      ('l_alpha_thread', 'bot_alpha', 'sess_alpha_thread', 'thread', 100),
      ('l_alpha_remote', 'bot_alpha', 'sess_alpha_remote', 'canonical', 100),
      ('l_other_main', 'bot_other', 'sess_other_main', 'canonical', 100);
  `);

  let activeCurrent = true;
  let activeHold: ProfileHold | null = null;
  let holdGeneration = 0;
  let blockedPredicate: (sessionId: string) => boolean = () => false;
  let confirmHandler: (sessionId: string, request: InteractionRequest) => Promise<InteractionDecision> = async () => ({
    kind: 'permission',
    behavior: 'allow',
  });
  const confirmRequests: Array<{ sessionId: string; request: InteractionRequest }> = [];
  const onChangedCalls: string[] = [];
  const refreshCalls: Array<{ sessionId: string; reason: 'model' | 'profile' }> = [];

  const turnStates = new Map<string, {
    ownerInput: boolean;
    key: string;
    boundary: string;
    permissionMode: string;
    planModeEnabled: boolean;
  }>();
  const readTurnState = (sessionId: string) => turnStates.get(sessionId) ?? {
    ownerInput: true,
    key: `turn:${sessionId}:1`,
    boundary: `inst:${sessionId}:1`,
    permissionMode: 'auto',
    planModeEnabled: false,
  };

  const fakeSessionFor = (sessionId: string) => ({
    id: sessionId,
    instanceId: `inst:${sessionId}`,
    isTurnRunning: () => true,
    stablePermissionModeState: {
      mode: readTurnState(sessionId).permissionMode,
      generation: 1,
    },
    stablePlanModeState: {
      enabled: readTurnState(sessionId).planModeEnabled,
      generation: 1,
    },
    getCurrentTurnOrigin: () => ({ kind: 'user' }),
    onStatusChange: () => () => {},
    runHostInteraction: async (request: InteractionRequest) => {
      confirmRequests.push({ sessionId, request });
      return confirmHandler(sessionId, request);
    },
    reviewHostPermissionAction: async () => ({ verdict: 'ask' as const }),
  });

  const readEffectiveBotModelChain = async (config: Record<string, unknown>) => {
    const override = config.modelChainOverride;
    if (Array.isArray(override) && override.length > 0) return override as typeof defaultRoute[];
    return [defaultRoute];
  };

  const readModelGroups = () => {
    const state = options?.modelGroupState?.() ?? 'deleted';
    if (state === 'deleted') return { routes: [] };
    return {
      routes: [{
        id: 'smart1',
        name: 'Smart Route 1',
        strategy: 'priority' as const,
        candidates: [{ agentKind: 'codex' as const, providerId: 'openai-main', model: 'gpt-5.4-mini', effort: 'low' }],
      }],
    };
  };
  const previewModelGroup = async (groupId: string) => {
    if (groupId !== 'smart1') return null;
    const state = options?.modelGroupState?.() ?? 'deleted';
    if (state === 'preview-throw') throw new Error('model group resolver failed');
    if (state !== 'active') return null;
    return {
      harness: 'codex' as const,
      providerId: 'openai-main',
      model: 'gpt-5.4-mini',
      effort: 'low',
      fastMode: false as const,
      modelGroup: 'smart1',
    };
  };

  const settings = createHostCompanionSettingsService({
    profileDir,
    readEffectiveBotModelChain,
    validateTaskModel: route => validateHostBotModelRoute(route, {
      readProviders: async () => providers,
      availableAgents,
      listPluginEngines: () => [],
      readModelDisableOverrides: () => ({}),
      defaultModelGroups: readModelGroups as never,
      previewModelGroup,
    }),
    closeSession: async () => {},
    onChanged: botId => { onChangedCalls.push(botId); },
    onProjectAliasesChanged: () => {},
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    isBotVisible: async () => true,
    isTurnRunning: () => false,
    isProfileHeld: () => activeHold !== null,
    requestRuntimeRefresh: (sessionId, reason) => {
      refreshCalls.push({ sessionId, reason });
      options?.customRefresh?.(sessionId, reason);
    },
    defaultModelChain: async () => [defaultRoute],
    setDefaultModelChain: async chain => chain,
    defaultModelGroups: readModelGroups as never,
  });

  const confirmations = createHostConfirmations({ current: () => activeCurrent });
  const tools = createHostToolService({
    profileDir,
    ownerId,
    owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
    current: () => activeCurrent,
    profileHold: () => activeHold,
    deviceId: () => 'host-self-test',
    getGhost: () => null,
    getSession: (sessionId: string) => fakeSessionFor(sessionId) as never,
    confirmations,
    isSessionCallerBlocked: (sessionId: string) => blockedPredicate(sessionId),
    taskActions: {
      input: (sessionId: string) => {
        const state = readTurnState(sessionId);
        return {
          key: state.key,
          ownerInput: state.ownerInput,
          automatic: !state.ownerInput,
          boundary: state.boundary,
          permission: {
            permissionMode: state.permissionMode,
            planModeEnabled: state.planModeEnabled,
            isCurrent: () => true,
          },
        };
      },
    },
    companionSelfProfile: {
      settings: () => settings,
      readEffectiveBotModelChain,
      readProviders: async () => providers,
      availableAgents,
      listPluginEngines: () => [],
      readModelDisableOverrides: () => ({}),
      defaultModelGroups: readModelGroups as never,
      previewModelGroup,
      profileHoldGeneration: () => holdGeneration,
    },
    t: (key: string) => key,
  });

  const openClients: Array<() => Promise<void>> = [];

  return {
    profileDir,
    ownerId,
    sqlite,
    db,
    tools,
    settings,
    alphaWorkspace,
    confirmRequests,
    onChangedCalls,
    refreshCalls,
    setConfirmHandler(fn) { confirmHandler = fn; },
    setHold(hold) {
      activeHold = hold;
      holdGeneration += 1;
    },
    setTurnInput(sessionId, patch) {
      turnStates.set(sessionId, { ...readTurnState(sessionId), ...patch });
    },
    setCallerBlocked(fn) { blockedPredicate = fn; },
    setCurrent(value) { activeCurrent = value; },
    async connectMcp(sessionId, agentKind = 'codex') {
      const provider = tools.providers.find(item => item.name === 'cindy_helper');
      assert.ok(provider?.toClaudeSdkConfig, 'cindy_helper provider must expose toClaudeSdkConfig');
      const sdkConfig = provider.toClaudeSdkConfig({
        agentKind,
        workingDir: alphaWorkspace,
        sessionId,
        sessionInstanceId: `inst:${sessionId}`,
      }) as { instance: { connect(transport: unknown): Promise<void>; close(): Promise<void> } };
      const server = sdkConfig.instance;
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      await client.connect(clientTransport);
      const close = async () => {
        await client.close().catch(() => {});
        await server.close().catch(() => {});
      };
      openClients.push(close);
      return { client, close };
    },
    async close() {
      for (const close of openClients.splice(0)) await close();
      tools.close();
      confirmations.close();
      companionHomes.reset();
      clearCurrentDbClient(db);
      sqlite.close();
      fs.rmSync(profileDir, { recursive: true, force: true });
    },
  };
}

test('E2E main-chat discovery, read, confirmed update, model override/reset, and read-back on headless Host without exposing unrelated management tools', async t => {
  const h = createSelfProfileHarness('owner-e2e-alpha');
  t.after(() => h.close());

  const { client } = await h.connectMcp('sess_alpha_main', 'codex');
  const piConn = await h.connectMcp('sess_alpha_main', 'pi');

  for (const conn of [client, piConn.client]) {
    const descState = parseMcpText(await conn.callTool({ name: 'list_tools', arguments: { name: 'get_teammate_state' } }));
    assert.equal(descState.ok, true, `list_tools(get_teammate_state) failed: ${JSON.stringify(descState)}`);
    const descUpdate = parseMcpText(await conn.callTool({ name: 'list_tools', arguments: { name: 'update_teammate_profile' } }));
    assert.equal(descUpdate.ok, true, `list_tools(update_teammate_profile) failed: ${JSON.stringify(descUpdate)}`);
  }

  const directList = await client.listTools();
  const directNames = directList.tools.map(item => item.name);
  assert.ok(directNames.includes('get_teammate_state'), `expected get_teammate_state in direct MCP tools: ${directNames.join(',')}`);
  assert.ok(directNames.includes('update_teammate_profile'), `expected update_teammate_profile in direct MCP tools: ${directNames.join(',')}`);
  assert.ok(directNames.includes('get_app_default_model'), `expected get_app_default_model in direct MCP tools: ${directNames.join(',')}`);
  for (const forbidden of [
    'manage_teammate_profile',
    'create_teammate',
    'delete_teammate',
    'set_app_default_model',
    'find_teammate_capabilities',
    'set_teammate_capability',
  ]) {
    assert.ok(!directNames.includes(forbidden), `must not expose unrelated tool ${forbidden}`);
  }

  const botsCategory = parseMcpText(await piConn.client.callTool({ name: 'list_tools', arguments: { category: 'bots' } }));
  assert.equal(botsCategory.ok, true);
  const botToolNames = (botsCategory.tools as Array<{ name: string }>).map(item => item.name);
  assert.ok(botToolNames.includes('get_teammate_state'));
  assert.ok(botToolNames.includes('update_teammate_profile'));
  assert.ok(botToolNames.includes('get_app_default_model'));

  const initial = parseMcpText(await piConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'get_teammate_state', args: {} },
  }));
  assert.equal(initial.ok, true, JSON.stringify(initial));
  assert.equal(initial.state.profile.id, 'bot_alpha');
  assert.equal(initial.state.profile.name, 'Alpha');
  assert.equal(initial.state.profile.version, 1);
  assert.equal(initial.state.profile.avatar, '🦊');
  assert.equal(initial.state.profile.userContextSource, 'Initial about user');
  assert.equal(initial.state.settings.directory, '.cindy/settings');
  assert.equal(initial.state.model.source, 'default');

  const updated = parseMcpText(await piConn.client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: {
        expectedVersion: 1,
        name: '星羽',
        description: '冷静可靠的宿主管家',
        identitySource: '我是星羽，专注清晰与可靠。',
        userContextSource: '偏好简洁结论',
        avatar: '🌙',
        expectedAvatar: '🦊',
      },
    },
  }));
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.effective, 'next-turn');
  assert.equal(h.confirmRequests.length, 1);
  assert.equal(h.confirmRequests[0]!.request.kind, 'permission');
  assert.equal(h.confirmRequests[0]!.request.toolName, 'mcp__cindy_helper__update_teammate_profile');
  assert.ok(h.onChangedCalls.includes('bot_alpha'));
  assert.ok(h.refreshCalls.some(entry => entry.sessionId === 'sess_alpha_main' && entry.reason === 'profile'));

  const readBack = parseMcpText(await client.callTool({
    name: 'get_teammate_state',
    arguments: {},
  }));
  assert.equal(readBack.ok, true);
  assert.equal(readBack.state.profile.name, '星羽');
  assert.equal(readBack.state.profile.description, '冷静可靠的宿主管家');
  assert.equal(readBack.state.profile.identitySource, '我是星羽，专注清晰与可靠。');
  assert.equal(readBack.state.profile.userContextSource, '偏好简洁结论');
  assert.equal(readBack.state.profile.avatar, '🌙');
  assert.equal(readBack.state.profile.version, 2);

  const modelsRes = parseMcpText(await piConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'get_app_default_model', args: {} },
  }));
  assert.equal(modelsRes.ok, true, JSON.stringify(modelsRes));
  const miniChoice = (modelsRes.available as Array<{ id: string; route: { model: string } }>)
    .find(choice => choice.route.model === 'gpt-5.4-mini');
  assert.ok(miniChoice, `expected gpt-5.4-mini in available models: ${JSON.stringify(modelsRes.available)}`);

  const badEffort = parseMcpText(await piConn.client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: 2, modelChain: [{ id: miniChoice.id, effort: 'high' }] },
    },
  }));
  assert.equal(badEffort.ok, false);
  assert.equal(h.confirmRequests.length, 1);

  const modelUpdate = parseMcpText(await piConn.client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: 2, modelChain: [{ id: miniChoice.id, effort: 'low', fastMode: false }] },
    },
  }));
  assert.equal(modelUpdate.ok, true, JSON.stringify(modelUpdate));
  assert.ok(h.refreshCalls.some(entry => entry.sessionId === 'sess_alpha_main' && entry.reason === 'model'));

  const afterModel = parseMcpText(await piConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'get_bot_state', args: {} },
  }));
  assert.equal(afterModel.ok, true);
  assert.equal(afterModel.state.model.source, 'override');
  assert.equal(afterModel.state.model.candidates[0].model, 'gpt-5.4-mini');
  assert.equal(afterModel.state.profile.version, 3);

  const resetModel = parseMcpText(await piConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_bot_profile', args: { expectedVersion: 3, modelChain: null } },
  }));
  assert.equal(resetModel.ok, true, JSON.stringify(resetModel));
  const afterReset = parseMcpText(await client.callTool({ name: 'get_teammate_state', arguments: {} }));
  assert.equal(afterReset.state.model.source, 'default');
  assert.equal(afterReset.state.profile.version, 4);

  const [otherRow] = await h.db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot_other')).limit(1);
  assert.equal(otherRow?.displayName, 'OtherBuddy');
  assert.equal(otherRow?.currentVersion, 1);
});

test('confirmation denial, mid-confirmation hold/owner/turn invalidation, stale version, and unauthorized scopes never mutate profiles', async t => {
  const h = createSelfProfileHarness('owner-security-alpha');
  t.after(() => h.close());

  const mainConn = await h.connectMcp('sess_alpha_main', 'pi');
  const groupConn = await h.connectMcp('sess_alpha_group', 'pi');
  const threadConn = await h.connectMcp('sess_alpha_thread', 'pi');
  const remoteConn = await h.connectMcp('sess_alpha_remote', 'pi');
  const ordinaryConn = await h.connectMcp('sess_ordinary', 'pi');

  const ordDiscover = parseMcpText(await ordinaryConn.client.callTool({
    name: 'list_tools',
    arguments: { name: 'update_teammate_profile' },
  }));
  assert.equal(ordDiscover.ok, false);
  assert.equal(ordDiscover.errorCode, 'CAPABILITY_NOT_AVAILABLE');
  const ordCall = parseMcpText(await ordinaryConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'Hijack' } },
  }));
  assert.equal(ordCall.ok, false);
  assert.equal(ordCall.errorCode, 'CAPABILITY_NOT_AVAILABLE');

  for (const conn of [groupConn.client, threadConn.client, remoteConn.client]) {
    const readRes = parseMcpText(await conn.callTool({
      name: 'call_tool',
      arguments: { name: 'get_teammate_state', args: {} },
    }));
    assert.equal(readRes.ok, false);
    const writeRes = parseMcpText(await conn.callTool({
      name: 'call_tool',
      arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'CrossScope' } },
    }));
    assert.equal(writeRes.ok, false);
  }
  assert.equal(h.confirmRequests.length, 0);

  const foreignTarget = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'Spoof', botId: 'bot_other' } },
  }));
  assert.equal(foreignTarget.ok, false);

  h.setTurnInput('sess_alpha_main', { ownerInput: false });
  const nonOwnerRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'AutoTurn' } },
  }));
  assert.equal(nonOwnerRes.ok, false);
  assert.equal(nonOwnerRes.errorCode, 'PERMISSION_DENIED');

  h.setTurnInput('sess_alpha_main', { ownerInput: true, planModeEnabled: true, permissionMode: 'plan' });
  const planRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'PlanTurn' } },
  }));
  assert.equal(planRes.ok, false);
  assert.equal(planRes.errorCode, 'PERMISSION_DENIED');

  h.setTurnInput('sess_alpha_main', { ownerInput: true, planModeEnabled: false, permissionMode: 'auto' });
  h.setCallerBlocked(() => true);
  const blockedRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'GuestTurn' } },
  }));
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.errorCode, 'PERMISSION_DENIED');
  h.setCallerBlocked(() => false);

  companionHomes.setPersistedShadows(['bot_alpha']);
  const shadowedRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'Shadowed' } },
  }));
  assert.equal(shadowedRes.ok, false);
  assert.equal(shadowedRes.errorCode, 'HOME_CONFLICT');
  companionHomes.reset();

  const staleRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 99, name: 'Stale' } },
  }));
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.errorCode, 'BOT_PROFILE_UPDATE_FAILED');
  assert.equal(h.confirmRequests.length, 0);

  h.setConfirmHandler(async () => ({ kind: 'permission', behavior: 'deny' }));
  const deniedRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'Denied' } },
  }));
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.errorCode, 'USER_CANCELLED');
  assert.equal(h.confirmRequests.length, 1);

  h.setHold(HOST_PROFILE_IN_USE_BY_DESKTOP);
  const heldRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'Held' } },
  }));
  assert.equal(heldRes.ok, false);
  assert.equal(heldRes.errorCode, 'PRECONDITION_FAILED');
  h.setHold(null);

  h.setConfirmHandler(async () => {
    h.setHold(HOST_PROFILE_IN_USE_BY_DESKTOP);
    return { kind: 'permission', behavior: 'allow' };
  });
  const midHoldRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'MidHold' } },
  }));
  assert.equal(midHoldRes.ok, false);
  h.setHold(null);

  h.setConfirmHandler(async () => {
    h.setTurnInput('sess_alpha_main', { key: 'turn:sess_alpha_main:2' });
    return { kind: 'permission', behavior: 'allow' };
  });
  const midTurnRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'MidTurn' } },
  }));
  assert.equal(midTurnRes.ok, false);

  h.setConfirmHandler(async () => {
    commitVolatileAppSession('cloud', 'owner-other-account', true);
    return { kind: 'permission', behavior: 'allow' };
  });
  const midAccountRes = parseMcpText(await mainConn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion: 1, name: 'MidAccount' } },
  }));
  assert.equal(midAccountRes.ok, false);
  commitVolatileAppSession('cloud', h.ownerId, true);

  const [alphaRow] = await h.db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot_alpha')).limit(1);
  assert.equal(alphaRow?.displayName, 'Alpha');
  assert.equal(alphaRow?.currentVersion, 1);
  assert.equal(h.onChangedCalls.length, 0);
});

test('controlled avatarFile, fromProject TOCTOU protection, traversal/symlink rejection, and concurrent profile lock CAS', async t => {
  const h = createSelfProfileHarness('owner-avatar-project');
  t.after(() => h.close());

  const { client } = await h.connectMcp('sess_alpha_main', 'pi');
  const settingsDir = path.join(h.alphaWorkspace, '.cindy', 'settings');
  const pngBytes = makeSyntheticPng(42);
  fs.writeFileSync(path.join(settingsDir, 'avatar.png'), pngBytes);

  const badTraverse = parseMcpText(await client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: 1, expectedAvatar: '🦊', avatarFile: '../outside.png' },
    },
  }));
  assert.equal(badTraverse.ok, false);

  const badMixed = parseMcpText(await client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: 1, expectedAvatar: '🦊', avatarFile: 'avatar.png', name: 'Mixed' },
    },
  }));
  assert.equal(badMixed.ok, false);

  const badMediaSpoof = parseMcpText(await client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: 1, expectedAvatar: '🦊', avatar: `cindy-media://blobs/${'f'.repeat(64)}.png` },
    },
  }));
  assert.equal(badMediaSpoof.ok, false);

  const avatarRes = parseMcpText(await client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: 1, expectedAvatar: '🦊', avatarFile: 'avatar.png' },
    },
  }));
  assert.equal(avatarRes.ok, true, JSON.stringify(avatarRes));

  const afterAvatar = parseMcpText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'get_teammate_state', args: {} },
  }));
  assert.equal(afterAvatar.ok, true);
  assert.match(afterAvatar.state.profile.avatar, /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.png$/);
  const storedBlob = await hostBlobStore.readFile(afterAvatar.state.profile.avatar);
  assert.ok(storedBlob && storedBlob.buffer.equals(pngBytes));

  const staleAvatarRes = parseMcpText(await client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: afterAvatar.state.profile.version, expectedAvatar: '🦊', avatar: '🌟' },
    },
  }));
  assert.equal(staleAvatarRes.ok, false);

  const profileJsonPath = path.join(settingsDir, 'profile.json');
  fs.writeFileSync(profileJsonPath, JSON.stringify({
    expectedVersion: afterAvatar.state.profile.version,
    description: 'Confirmed from project',
  }));
  h.setConfirmHandler(async () => {
    fs.writeFileSync(profileJsonPath, JSON.stringify({
      expectedVersion: afterAvatar.state.profile.version,
      description: 'UNCONFIRMED TOCTOU MUTATION',
      identitySource: 'TAMPERED',
    }));
    return { kind: 'permission', behavior: 'allow' };
  });
  const fromProjectRes = parseMcpText(await client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: afterAvatar.state.profile.version, fromProject: true },
    },
  }));
  assert.equal(fromProjectRes.ok, true, JSON.stringify(fromProjectRes));
  const afterProject = parseMcpText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'get_teammate_state', args: {} },
  }));
  assert.equal(afterProject.state.profile.description, 'Confirmed from project');
  assert.equal(afterProject.state.profile.identitySource, 'Alpha initial identity');

  const outsideSecret = path.join(h.profileDir, 'outside-secret.png');
  fs.writeFileSync(outsideSecret, makeSyntheticPng(99));
  const symlinkPath = path.join(settingsDir, 'avatar.webp');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideSecret, symlinkPath);
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    h.setConfirmHandler(async () => ({ kind: 'permission', behavior: 'allow' }));
    const symRes = parseMcpText(await client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'update_teammate_profile',
        args: {
          expectedVersion: afterProject.state.profile.version,
          expectedAvatar: afterProject.state.profile.avatar,
          avatarFile: 'avatar.webp',
        },
      },
    }));
    assert.equal(symRes.ok, false);
  }

  let releaseConfirm!: () => void;
  const confirmGate = new Promise<void>(resolve => { releaseConfirm = resolve; });
  let confirmArrived = 0;
  h.setConfirmHandler(async () => {
    confirmArrived += 1;
    if (confirmArrived === 2) releaseConfirm();
    await confirmGate;
    return { kind: 'permission', behavior: 'allow' };
  });
  const ver = afterProject.state.profile.version;
  const [raceA, raceB] = await Promise.all([
    client.callTool({
      name: 'call_tool',
      arguments: { name: 'update_teammate_profile', args: { expectedVersion: ver, description: 'Race A' } },
    }).then(parseMcpText),
    client.callTool({
      name: 'call_tool',
      arguments: { name: 'update_teammate_profile', args: { expectedVersion: ver, description: 'Race B' } },
    }).then(parseMcpText),
  ]);
  assert.equal(Number(raceA.ok === true) + Number(raceB.ok === true), 1, `expected exactly one winner: ${JSON.stringify({ raceA, raceB })}`);
  const afterRace = parseMcpText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'get_teammate_state', args: {} },
  }));
  assert.equal(afterRace.state.profile.version, ver + 1);
  assert.ok(afterRace.state.profile.description === 'Race A' || afterRace.state.profile.description === 'Race B');
});

test('property(seed=2026122301): randomized self-profile sequence preserves version CAS, confirmation, scope isolation, and read-back invariants', async t => {
  const SEED = 2026122301;
  const rng = createRng(SEED);
  const h = createSelfProfileHarness('owner-prop-2026122301');
  t.after(() => h.close());

  const mainConn = await h.connectMcp('sess_alpha_main', 'pi');
  const groupConn = await h.connectMcp('sess_alpha_group', 'pi');
  const ordinaryConn = await h.connectMcp('sess_ordinary', 'pi');
  const settingsDir = path.join(h.alphaWorkspace, '.cindy', 'settings');

  const expected = {
    name: 'Alpha',
    description: 'Initial bio',
    identitySource: 'Alpha initial identity',
    userContextSource: 'Initial about user',
    avatar: '🦊',
    version: 1,
    modelSource: 'default' as 'default' | 'override',
  };

  const emojis = ['🦊', '🌙', '⭐', '🌿', '🎧'];
  const ops = [
    'update_text',
    'update_emoji',
    'update_avatar_file',
    'update_from_project',
    'update_model_override',
    'update_model_reset',
    'deny_confirm',
    'stale_version',
    'group_attempt',
    'ordinary_attempt',
    'non_owner_attempt',
    'held_attempt',
  ] as const;

  for (let step = 0; step < 24; step++) {
    const op = step < ops.length ? ops[step]! : ops[Math.floor(rng() * ops.length)]!;
    h.setConfirmHandler(async () => ({ kind: 'permission', behavior: 'allow' }));
    h.setHold(null);
    h.setTurnInput('sess_alpha_main', { ownerInput: true, planModeEnabled: false, permissionMode: 'auto' });

    if (op === 'update_text') {
      const nextName = `Alpha-${step}`;
      const nextDesc = `Desc-${step}`;
      const nextId = `Identity-${step}`;
      const nextAbout = `About-${step}`;
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: {
            expectedVersion: expected.version,
            name: nextName,
            description: nextDesc,
            identitySource: nextId,
            userContextSource: nextAbout,
          },
        },
      }));
      assert.equal(res.ok, true, `seed=${SEED} step=${step} op=${op}: ${JSON.stringify(res)}`);
      expected.name = nextName;
      expected.description = nextDesc;
      expected.identitySource = nextId;
      expected.userContextSource = nextAbout;
      expected.version += 1;
    } else if (op === 'update_emoji') {
      const nextAvatar = emojis[Math.floor(rng() * emojis.length)]!;
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version, avatar: nextAvatar, expectedAvatar: expected.avatar },
        },
      }));
      assert.equal(res.ok, true, `seed=${SEED} step=${step} op=${op}: ${JSON.stringify(res)}`);
      expected.avatar = nextAvatar;
    } else if (op === 'update_avatar_file') {
      fs.writeFileSync(path.join(settingsDir, 'avatar.png'), makeSyntheticPng(step + 1));
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version, avatarFile: 'avatar.png', expectedAvatar: expected.avatar },
        },
      }));
      assert.equal(res.ok, true, `seed=${SEED} step=${step} op=${op}: ${JSON.stringify(res)}`);
      const state = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: { name: 'get_teammate_state', args: {} },
      }));
      assert.match(state.state.profile.avatar, /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.png$/);
      expected.avatar = state.state.profile.avatar;
    } else if (op === 'update_from_project') {
      const nextDesc = `ProjDesc-${step}`;
      fs.writeFileSync(path.join(settingsDir, 'profile.json'), JSON.stringify({
        expectedVersion: expected.version,
        description: nextDesc,
      }));
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version, fromProject: true },
        },
      }));
      assert.equal(res.ok, true, `seed=${SEED} step=${step} op=${op}: ${JSON.stringify(res)}`);
      expected.description = nextDesc;
      expected.version += 1;
    } else if (op === 'update_model_override') {
      const prevSource = expected.modelSource;
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: {
            expectedVersion: expected.version,
            modelChain: [{ id: JSON.stringify(['codex', 'openai-main', 'gpt-5.4-mini']), effort: 'low' }],
          },
        },
      }));
      assert.equal(res.ok, true, `seed=${SEED} step=${step} op=${op}: ${JSON.stringify(res)}`);
      expected.modelSource = 'override';
      if (prevSource !== 'override') {
        expected.version += 1;
      } else {
        const after = parseMcpText(await mainConn.client.callTool({
          name: 'call_tool',
          arguments: { name: 'get_teammate_state', args: {} },
        }));
        assert.ok(after.state.profile.version === expected.version || after.state.profile.version === expected.version + 1);
        expected.version = after.state.profile.version;
      }
    } else if (op === 'update_model_reset') {
      const prevSource = expected.modelSource;
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version, modelChain: null },
        },
      }));
      assert.equal(res.ok, true, `seed=${SEED} step=${step} op=${op}: ${JSON.stringify(res)}`);
      expected.modelSource = 'default';
      if (prevSource !== 'default') {
        expected.version += 1;
      } else {
        const after = parseMcpText(await mainConn.client.callTool({
          name: 'call_tool',
          arguments: { name: 'get_teammate_state', args: {} },
        }));
        assert.ok(after.state.profile.version === expected.version || after.state.profile.version === expected.version + 1);
        expected.version = after.state.profile.version;
      }
    } else if (op === 'deny_confirm') {
      h.setConfirmHandler(async () => ({ kind: 'permission', behavior: 'deny' }));
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version, description: `Denied-${step}` },
        },
      }));
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, 'USER_CANCELLED');
    } else if (op === 'stale_version') {
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version + 5, description: `Stale-${step}` },
        },
      }));
      assert.equal(res.ok, false);
    } else if (op === 'group_attempt') {
      const res = parseMcpText(await groupConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version, description: `Group-${step}` },
        },
      }));
      assert.equal(res.ok, false);
    } else if (op === 'ordinary_attempt') {
      const res = parseMcpText(await ordinaryConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version, description: `Ord-${step}` },
        },
      }));
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, 'CAPABILITY_NOT_AVAILABLE');
    } else if (op === 'non_owner_attempt') {
      h.setTurnInput('sess_alpha_main', { ownerInput: false });
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version, description: `Auto-${step}` },
        },
      }));
      assert.equal(res.ok, false);
      h.setTurnInput('sess_alpha_main', { ownerInput: true });
    } else if (op === 'held_attempt') {
      h.setHold(HOST_PROFILE_IN_USE_BY_DESKTOP);
      const res = parseMcpText(await mainConn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: { expectedVersion: expected.version, description: `Held-${step}` },
        },
      }));
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, 'PRECONDITION_FAILED');
      h.setHold(null);
    }

    const readBack = parseMcpText(await mainConn.client.callTool({
      name: 'call_tool',
      arguments: { name: 'get_teammate_state', args: {} },
    }));
    assert.equal(readBack.ok, true, `seed=${SEED} step=${step} readBack failed: ${JSON.stringify(readBack)}`);
    assert.equal(readBack.state.profile.name, expected.name, `seed=${SEED} step=${step} name drift`);
    assert.equal(readBack.state.profile.description, expected.description, `seed=${SEED} step=${step} description drift`);
    assert.equal(readBack.state.profile.identitySource, expected.identitySource, `seed=${SEED} step=${step} identity drift`);
    assert.equal(readBack.state.profile.userContextSource, expected.userContextSource, `seed=${SEED} step=${step} userContext drift`);
    assert.equal(readBack.state.profile.avatar, expected.avatar, `seed=${SEED} step=${step} avatar drift`);
    assert.equal(readBack.state.profile.version, expected.version, `seed=${SEED} step=${step} version drift`);
    assert.equal(readBack.state.model.source, expected.modelSource, `seed=${SEED} step=${step} modelSource drift`);
  }

  const [otherRow] = await h.db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot_other')).limit(1);
  assert.equal(otherRow?.displayName, 'OtherBuddy');
  assert.equal(otherRow?.currentVersion, 1);
});

test('property(seed=2026122302): B1 mid-confirmation and pre-commit state transitions never mutate DB or leave avatar blobs', async t => {
  const SEED = 2026122302;
  const rng = createRng(SEED);
  const transitions = [
    {
      label: 'paused',
      apply: "UPDATE bot_profiles SET status = 'paused' WHERE id = 'bot_alpha'",
      restore: "UPDATE bot_profiles SET status = 'active' WHERE id = 'bot_alpha'",
    },
    {
      label: 'hidden',
      apply: "UPDATE bot_profiles SET hidden_at = 999999 WHERE id = 'bot_alpha'",
      restore: "UPDATE bot_profiles SET hidden_at = NULL WHERE id = 'bot_alpha'",
    },
    {
      label: 'deleting',
      apply: "UPDATE bot_profiles SET status = 'deleting' WHERE id = 'bot_alpha'",
      restore: "UPDATE bot_profiles SET status = 'active' WHERE id = 'bot_alpha'",
    },
    {
      label: 'archived',
      apply: "UPDATE bot_profiles SET status = 'archived' WHERE id = 'bot_alpha'",
      restore: "UPDATE bot_profiles SET status = 'active' WHERE id = 'bot_alpha'",
    },
    {
      label: 'link_archived',
      apply: "UPDATE bot_session_links SET archived_at = 999999 WHERE session_id = 'sess_alpha_main'",
      restore: "UPDATE bot_session_links SET archived_at = NULL WHERE session_id = 'sess_alpha_main'",
    },
    {
      label: 'canonical_rotated',
      apply: "UPDATE bot_profiles SET canonical_session_id = 'sess_other_main' WHERE id = 'bot_alpha'",
      restore: "UPDATE bot_profiles SET canonical_session_id = 'sess_alpha_main' WHERE id = 'bot_alpha'",
    },
    {
      label: 'session_archived',
      apply: "UPDATE sessions SET status = 'archived' WHERE id = 'sess_alpha_main'",
      restore: "UPDATE sessions SET status = 'active' WHERE id = 'sess_alpha_main'",
    },
    {
      label: 'session_remote',
      apply: "UPDATE sessions SET remote_host_id = 'ssh-remote-mid' WHERE id = 'sess_alpha_main'",
      restore: "UPDATE sessions SET remote_host_id = NULL WHERE id = 'sess_alpha_main'",
    },
  ] as const;

  const h = createSelfProfileHarness('owner-b1-toctou');
  t.after(() => h.close());
  const conn = await h.connectMcp('sess_alpha_main', 'pi');
  const settingsDir = path.join(h.alphaWorkspace, '.cindy', 'settings');
  const listDiskBlobs = () => {
    const blobsRoot = hostBlobStore.getBlobsRoot('blobs');
    if (!fs.existsSync(blobsRoot)) return [];
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else out.push(path.relative(blobsRoot, full));
      }
    };
    walk(blobsRoot);
    return out.sort();
  };

  let expectedVersion = 1;
  let expectedAvatar = '🦊';
  let expectedDescription = 'Initial bio';

  const schedule: Array<{ transition: (typeof transitions)[number]; kind: 'text' | 'avatarFile' | 'avatarPreCommit' }> = [];
  for (const transition of transitions) {
    schedule.push({ transition, kind: 'text' });
    schedule.push({ transition, kind: 'avatarFile' });
  }
  for (let i = 0; i < 6; i++) {
    const transition = transitions[Math.floor(rng() * transitions.length)]!;
    const kind = i % 2 === 0 ? 'avatarPreCommit' : (rng() < 0.5 ? 'text' : 'avatarFile');
    schedule.push({ transition, kind });
  }

  for (let i = 0; i < schedule.length; i++) {
    const { transition, kind } = schedule[i]!;
    const blobsBefore = listDiskBlobs();
    const blobRowsBefore = (h.sqlite.prepare('SELECT COUNT(*) AS c FROM media_blobs').get() as { c: number }).c;
    const refRowsBefore = (h.sqlite.prepare('SELECT COUNT(*) AS c FROM media_refs').get() as { c: number }).c;
    const verRowsBefore = (h.sqlite.prepare("SELECT COUNT(*) AS c FROM bot_profile_versions WHERE bot_id = 'bot_alpha'").get() as { c: number }).c;

    if (kind === 'avatarFile' || kind === 'avatarPreCommit') {
      fs.writeFileSync(path.join(settingsDir, 'avatar.png'), makeSyntheticPng(100 + i));
    }

    const origWriteBlob = hostBlobStore.writeBlob;
    if (kind === 'avatarPreCommit') {
      h.setConfirmHandler(async () => ({ kind: 'permission', behavior: 'allow' }));
      (hostBlobStore as unknown as { writeBlob: typeof origWriteBlob }).writeBlob = async (...args) => {
        const written = await origWriteBlob(...args);
        h.sqlite.exec(transition.apply);
        return written;
      };
    } else {
      h.setConfirmHandler(async () => {
        h.sqlite.exec(transition.apply);
        return { kind: 'permission', behavior: 'allow' };
      });
    }

    let res: Record<string, any>;
    try {
      res = parseMcpText(await conn.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'update_teammate_profile',
          args: kind === 'text'
            ? { expectedVersion, description: `Illegal-${i}-${transition.label}` }
            : { expectedVersion, expectedAvatar, avatarFile: 'avatar.png' },
        },
      }));
    } finally {
      (hostBlobStore as unknown as { writeBlob: typeof origWriteBlob }).writeBlob = origWriteBlob;
    }

    const row = h.sqlite.prepare(
      "SELECT description, avatar, current_version FROM bot_profiles WHERE id = 'bot_alpha'",
    ).get() as { description: string; avatar: string; current_version: number };
    const blobRowsAfter = (h.sqlite.prepare('SELECT COUNT(*) AS c FROM media_blobs').get() as { c: number }).c;
    const refRowsAfter = (h.sqlite.prepare('SELECT COUNT(*) AS c FROM media_refs').get() as { c: number }).c;
    const verRowsAfter = (h.sqlite.prepare("SELECT COUNT(*) AS c FROM bot_profile_versions WHERE bot_id = 'bot_alpha'").get() as { c: number }).c;
    const blobsAfter = listDiskBlobs();

    assert.equal(res.ok, false, `seed=${SEED} step=${i} ${kind}/${transition.label} must fail`);
    assert.equal(row.description, expectedDescription, `seed=${SEED} step=${i} ${kind}/${transition.label} mutated description`);
    assert.equal(row.avatar, expectedAvatar, `seed=${SEED} step=${i} ${kind}/${transition.label} mutated avatar`);
    assert.equal(row.current_version, expectedVersion, `seed=${SEED} step=${i} ${kind}/${transition.label} mutated version`);
    assert.equal(verRowsAfter, verRowsBefore, `seed=${SEED} step=${i} ${kind}/${transition.label} inserted version row`);
    assert.equal(blobRowsAfter, blobRowsBefore, `seed=${SEED} step=${i} ${kind}/${transition.label} inserted media_blobs row`);
    assert.equal(refRowsAfter, refRowsBefore, `seed=${SEED} step=${i} ${kind}/${transition.label} inserted media_refs row`);
    assert.deepEqual(blobsAfter, blobsBefore, `seed=${SEED} step=${i} ${kind}/${transition.label} leaked disk blob`);

    h.sqlite.exec(transition.restore);
  }

  h.setConfirmHandler(async () => ({ kind: 'permission', behavior: 'allow' }));
  const textOk = parseMcpText(await conn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion, description: 'Recovered bio' } },
  }));
  assert.equal(textOk.ok, true, JSON.stringify(textOk));
  expectedVersion += 1;
  expectedDescription = 'Recovered bio';

  fs.writeFileSync(path.join(settingsDir, 'avatar.png'), makeSyntheticPng(201));
  const avatarOk = parseMcpText(await conn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'update_teammate_profile', args: { expectedVersion, expectedAvatar, avatarFile: 'avatar.png' } },
  }));
  assert.equal(avatarOk.ok, true, JSON.stringify(avatarOk));
  const finalState = parseMcpText(await conn.client.callTool({
    name: 'call_tool',
    arguments: { name: 'get_teammate_state', args: {} },
  }));
  assert.equal(finalState.ok, true);
  assert.equal(finalState.state.profile.description, 'Recovered bio');
  assert.match(finalState.state.profile.avatar, /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.png$/);
});

test('property(seed=2026122303): B2 deleted/disabled/unresolvable model group during confirmation or settings write is rejected without fallback', async t => {
  const SEED = 2026122303;
  const rng = createRng(SEED);
  let groupState: 'active' | 'deleted' | 'preview-null' | 'preview-throw' = 'active';
  const h = createSelfProfileHarness('owner-b2-modelgroup', { modelGroupState: () => groupState });
  t.after(() => h.close());

  const conn = await h.connectMcp('sess_alpha_main', 'pi');
  const failModes = ['deleted', 'preview-null', 'preview-throw'] as const;

  for (let i = 0; i < 9; i++) {
    groupState = 'active';
    const mode = i < failModes.length ? failModes[i]! : failModes[Math.floor(rng() * failModes.length)]!;
    const models = parseMcpText(await conn.client.callTool({
      name: 'call_tool',
      arguments: { name: 'get_app_default_model', args: {} },
    }));
    assert.equal(models.ok, true);
    assert.ok((models.available as Array<{ id: string }>).some(item => item.id === 'model-group:smart1'));

    h.setConfirmHandler(async () => {
      groupState = mode;
      return { kind: 'permission', behavior: 'allow' };
    });
    const res = parseMcpText(await conn.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'update_teammate_profile',
        args: { expectedVersion: 1, modelChain: [{ id: 'model-group:smart1' }] },
      },
    }));
    assert.equal(res.ok, false, `seed=${SEED} step=${i} mode=${mode} must reject deleted/disabled/failed model group`);
    const row = h.sqlite.prepare("SELECT current_version FROM bot_profiles WHERE id = 'bot_alpha'").get() as { current_version: number };
    assert.equal(row.current_version, 1, `seed=${SEED} step=${i} mode=${mode} must not bump version`);
    const ver = h.sqlite.prepare(
      "SELECT capabilities_json FROM bot_profile_versions WHERE bot_id = 'bot_alpha' ORDER BY version DESC LIMIT 1",
    ).get() as { capabilities_json: string };
    assert.equal(JSON.parse(ver.capabilities_json).modelChainOverride ?? null, null, `seed=${SEED} step=${i} mode=${mode} must not persist override`);
  }

  groupState = 'deleted';
  const ops = h.settings.toBotSettingsOps();
  await assert.rejects(
    () => ops['profile.update']!({
      botId: 'bot_alpha',
      args: {
        patch: {
          capabilities: {
            modelChainOverride: [{
              harness: 'codex',
              providerId: 'openai-main',
              model: 'gpt-5.4-mini',
              effort: 'low',
              fastMode: false,
              modelGroup: 'smart1',
            }],
          },
        },
      },
      assertCurrent: () => {},
    } as never),
    /Model route unavailable|INVALID_PARAMS/,
  );

  groupState = 'active';
  h.setConfirmHandler(async () => ({ kind: 'permission', behavior: 'allow' }));
  const okRes = parseMcpText(await conn.client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: 1, modelChain: [{ id: 'model-group:smart1' }] },
    },
  }));
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  const afterVer = h.sqlite.prepare(
    "SELECT version, capabilities_json FROM bot_profile_versions WHERE bot_id = 'bot_alpha' ORDER BY version DESC LIMIT 1",
  ).get() as { version: number; capabilities_json: string };
  assert.equal(afterVer.version, 2);
  assert.equal(JSON.parse(afterVer.capabilities_json).modelChainOverride?.[0]?.modelGroup, 'smart1');
});

test('B3 combined profile + model updates refresh companion resources even when model route is unchanged or reset to default', async t => {
  const refreshedResources: string[] = [];
  const refreshedModels: string[] = [];
  const h = createSelfProfileHarness('owner-b3-refresh', {
    customRefresh: (sessionId, reason) => {
      if (reason === 'profile') refreshedResources.push(sessionId);
      else refreshedModels.push(sessionId);
    },
  });
  t.after(() => h.close());

  const conn = await h.connectMcp('sess_alpha_main', 'pi');

  const sameModelCombo = parseMcpText(await conn.client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: {
        expectedVersion: 1,
        description: 'Same model + bio',
        identitySource: 'Same model + identity',
        modelChain: [{ id: JSON.stringify(['codex', 'openai-main', 'gpt-5.4']), effort: 'medium' }],
      },
    },
  }));
  assert.equal(sameModelCombo.ok, true, JSON.stringify(sameModelCombo));
  assert.ok(h.refreshCalls.some(c => c.sessionId === 'sess_alpha_main' && c.reason === 'model'), 'must emit model refresh');
  assert.ok(h.refreshCalls.some(c => c.sessionId === 'sess_alpha_main' && c.reason === 'profile'), 'must also emit profile refresh on combined same-model edit');
  assert.equal(refreshedResources.filter(id => id === 'sess_alpha_main').length, 1);
  assert.equal(refreshedModels.filter(id => id === 'sess_alpha_main').length, 1);

  h.refreshCalls.length = 0;
  refreshedResources.length = 0;
  refreshedModels.length = 0;
  const resetModelCombo = parseMcpText(await conn.client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: {
        expectedVersion: 2,
        description: 'Reset model + bio',
        modelChain: null,
      },
    },
  }));
  assert.equal(resetModelCombo.ok, true, JSON.stringify(resetModelCombo));
  assert.ok(h.refreshCalls.some(c => c.sessionId === 'sess_alpha_main' && c.reason === 'model'));
  assert.ok(h.refreshCalls.some(c => c.sessionId === 'sess_alpha_main' && c.reason === 'profile'));

  h.refreshCalls.length = 0;
  const changedModelCombo = parseMcpText(await conn.client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: {
        expectedVersion: 3,
        name: 'Alpha Renamed',
        modelChain: [{ id: JSON.stringify(['codex', 'openai-main', 'gpt-5.4-mini']), effort: 'low' }],
      },
    },
  }));
  assert.equal(changedModelCombo.ok, true, JSON.stringify(changedModelCombo));
  assert.ok(h.refreshCalls.some(c => c.sessionId === 'sess_alpha_main' && c.reason === 'model'));
  assert.ok(h.refreshCalls.some(c => c.sessionId === 'sess_alpha_main' && c.reason === 'profile'));

  h.refreshCalls.length = 0;
  const profileOnly = parseMcpText(await conn.client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'update_teammate_profile',
      args: { expectedVersion: 4, description: 'Profile only edit' },
    },
  }));
  assert.equal(profileOnly.ok, true, JSON.stringify(profileOnly));
  assert.deepEqual(
    h.refreshCalls.filter(c => c.sessionId === 'sess_alpha_main'),
    [{ sessionId: 'sess_alpha_main', reason: 'profile' }],
  );
  assert.equal(h.refreshCalls.some(c => c.reason === 'model'), false);

  const mainResRefreshes: string[] = [];
  const mainModelRefreshes: string[] = [];
  const mainRefresher = createHostCompanionRuntimeRefresher({
    refreshBotModelRoute: async sessionId => { mainModelRefreshes.push(sessionId); },
    refreshCompanionResources: sessionId => { mainResRefreshes.push(sessionId); },
    warn: () => {},
  });
  mainRefresher('sess_alpha_main', 'model');
  assert.deepEqual(mainResRefreshes, ['sess_alpha_main']);
  assert.deepEqual(mainModelRefreshes, ['sess_alpha_main']);
  mainRefresher('sess_alpha_main', 'profile');
  assert.deepEqual(mainResRefreshes, ['sess_alpha_main', 'sess_alpha_main']);
  assert.deepEqual(mainModelRefreshes, ['sess_alpha_main']);
});

test('non-main conversations hide Host self-profile tools and aliases from discovery while main chat exposes them', async t => {
  const h = createSelfProfileHarness('owner-discovery-tight');
  t.after(() => h.close());

  const selfTools = ['get_teammate_state', 'update_teammate_profile', 'get_bot_state', 'update_bot_profile', 'get_app_default_model'];
  const mainCodex = await h.connectMcp('sess_alpha_main', 'codex');
  const mainPi = await h.connectMcp('sess_alpha_main', 'pi');
  const mainDirect = (await mainCodex.client.listTools()).tools.map(item => item.name);
  assert.ok(mainDirect.includes('get_teammate_state'));
  assert.ok(mainDirect.includes('update_teammate_profile'));
  assert.ok(mainDirect.includes('get_app_default_model'));
  const mainBots = parseMcpText(await mainPi.client.callTool({ name: 'list_tools', arguments: { category: 'bots' } }));
  assert.equal(mainBots.ok, true);
  const mainBotNames = (mainBots.tools as Array<{ name: string }>).map(item => item.name);
  assert.ok(mainBotNames.includes('get_teammate_state'));
  assert.ok(mainBotNames.includes('update_teammate_profile'));
  assert.ok(mainBotNames.includes('get_app_default_model'));

  for (const sid of ['sess_alpha_group', 'sess_alpha_thread', 'sess_alpha_remote', 'sess_ordinary']) {
    const codex = await h.connectMcp(sid, 'codex');
    const pi = await h.connectMcp(sid, 'pi');
    const directNames = (await codex.client.listTools()).tools.map(item => item.name);
    for (const toolName of selfTools) {
      assert.equal(directNames.includes(toolName), false, `${sid} direct tools/list must hide ${toolName}`);
      const named = parseMcpText(await pi.client.callTool({ name: 'list_tools', arguments: { name: toolName } }));
      assert.equal(named.ok, false, `${sid} list_tools(name=${toolName}) must reject`);
      assert.equal(named.errorCode, 'CAPABILITY_NOT_AVAILABLE', `${sid} list_tools(name=${toolName}) errorCode`);
    }
    const botsCat = parseMcpText(await pi.client.callTool({ name: 'list_tools', arguments: { category: 'bots' } }));
    const catNames = botsCat.ok ? (botsCat.tools as Array<{ name: string }>).map(item => item.name) : [];
    for (const toolName of selfTools) {
      assert.equal(catNames.includes(toolName), false, `${sid} list_tools(category=bots) must hide ${toolName}`);
    }
  }
});
