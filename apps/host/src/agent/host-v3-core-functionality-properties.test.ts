import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import WebSocket from 'ws';
import {
  DeviceLinkClient,
  PROTOCOL_VERSION,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteResource,
} from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { validateGhostManifest } from '@cindy/plugin-protocol';
import {
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import {
  configurePluginHarnessRegistry,
  reconcilePluginHarnesses,
} from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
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
  recentWorkdirs,
  schedules,
  sessionImports,
  sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { admitTaskAction } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { createEventHub } from '../events.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import {
  computeDynamicReplyDigest,
  createRealLoopbackHostNode,
  startLocalTestModelServer,
  waitUntil,
} from '../test-support/loopback-host-peer.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionEntry } from './companion-entry.ts';
import { createHostCompanionSettingsService } from './companion-settings.ts';
import { createHostGroupTaskTool } from './group-task-tool.ts';
import { createHostSessionHandoff } from './session-handoff.ts';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.ts';

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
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

function makeSyntheticJpeg(seedByte: number): Buffer {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xfe, 0x00, 0x04,
    seedByte & 0xff, 0x41, 0xff, 0xd9,
  ]);
}

function openTestSqlite(ownerId: string, dbPath = ':memory:') {
  const sqlite = new Database(dbPath);
  sqlite.exec('CREATE TABLE IF NOT EXISTS migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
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
    recentWorkdirs,
    schedules,
    sessionImports,
  ]) {
    sqlite.exec(
      `CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`)
        .join(',')})`,
    );
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  return { sqlite, db };
}

async function waitFor(condition: () => boolean) {
  const deadline = Date.now() + 6_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for relay');
    await nextTurn();
  }
}

test('P1-1 property(seed=202612231): ordinary non-bot tasks and companion tasks can both dispatch Model B locally, receive replies, and continue existing local tasks while keeping default model unchanged and denying restricted callers', async t => {
  const SEED = 202612231;
  const rng = createRng(SEED);
  const modelServer = await startLocalTestModelServer();
  const host = await createRealLoopbackHostNode({
    deviceId: 'host-p11',
    deviceName: 'Host-P11',
    ownerId: 'owner-p11',
    modelServerUrl: modelServer.url,
    initialCompanion: {
      botId: 'bot-p11',
      sessionId: 'bot-origin-p11',
      name: 'Companion P11',
      agentKind: 'cc',
      model: 'claude-model-a',
      providerId: 'provider-a',
    },
    initialSessions: [
      {
        id: 'ordinary-origin-p11',
        title: 'Ordinary Origin P11',
        agentKind: 'cc',
        model: 'claude-model-a',
        providerId: 'provider-a',
      },
      {
        id: 'existing-local-target-p11',
        title: 'Existing Local Target P11',
        agentKind: 'codex',
        model: 'codex-model-b',
        providerId: 'provider-b',
      },
      {
        id: 'restricted-shared-p11',
        title: 'Restricted Shared P11',
        agentKind: 'cc',
        model: 'claude-model-a',
        providerId: 'provider-a',
      },
    ],
  });
  t.after(async () => {
    await host.close().catch(() => {});
    await modelServer.close().catch(() => {});
  });

  const acpProviderId = host.acpProviderId!;
  assert.ok(acpProviderId, 'synthetic ACP provider must be registered');

  const callers = ['ordinary-origin-p11', 'bot-origin-p11'] as const;
  const targets = [
    { agent_kind: 'codex', model: 'codex-model-b', provider_id: 'provider-b', expectedAgent: 'codex', expectedModel: 'codex-model-b' },
    { agent_kind: 'pi', model: 'pi-model-b', provider_id: 'provider-pi', expectedAgent: 'pi', expectedModel: 'pi-model-b' },
    { agent_kind: 'acp', model: 'gemini-acp-b', provider_id: acpProviderId, expectedAgent: 'acp', expectedModel: 'gemini-acp-b' },
  ] as const;

  const trials: Array<{ caller: (typeof callers)[number]; mode: 'create' | 'continue'; targetIdx: number }> = [
    { caller: 'ordinary-origin-p11', mode: 'create', targetIdx: 0 },
    { caller: 'ordinary-origin-p11', mode: 'create', targetIdx: 2 },
    { caller: 'ordinary-origin-p11', mode: 'continue', targetIdx: 0 },
    { caller: 'bot-origin-p11', mode: 'create', targetIdx: 0 },
    { caller: 'bot-origin-p11', mode: 'continue', targetIdx: 1 },
  ];
  for (let i = 0; i < 4; i++) {
    trials.push({
      caller: pick(rng, callers),
      mode: rng() < 0.65 ? 'create' : 'continue',
      targetIdx: Math.floor(rng() * targets.length),
    });
  }

  for (let i = 0; i < trials.length; i++) {
    const trial = trials[i]!;
    const nonce = `p11-${i}-${Math.floor(rng() * 100000)}`;
    if (trial.mode === 'create') {
      const target = targets[trial.targetIdx]!;
      const reqBefore = modelServer.requests.length;
      const res = await host.runMcpInRealTurn(
        'cindy_helper',
        'send_to_session',
        {
          agent_kind: target.agent_kind,
          provider_id: target.provider_id,
          model: target.model,
          title: `Local-Child-${nonce}`,
          message: `[DIRECTIVE:REPLY_BACK replyTo=${trial.caller} nonce=${nonce} useReceipt=true] compute ${nonce}`,
        },
        trial.caller,
      );
      assert.equal(
        res.ok,
        true,
        `seed=${SEED} round=${i} caller=${trial.caller} target=${target.agent_kind}/${target.model}: local create failed: ${JSON.stringify(res)}`,
      );
      const childId = String(res.target_session_id ?? '');
      assert.ok(childId.length > 0 && !childId.includes('::'));

      await waitUntil(
        () => modelServer.requests.slice(reqBefore).some(
          r => r.sessionId === childId && r.agentKind === target.expectedAgent && r.model === target.expectedModel,
        ),
        10_000,
        `seed=${SEED} round=${i} child executed on ${target.expectedAgent}/${target.expectedModel}`,
      );

      const expectedDigest = computeDynamicReplyDigest({
        nonce,
        hostId: 'host-p11',
        agentKind: target.expectedAgent,
        providerId: target.provider_id,
        model: target.expectedModel,
      });
      await waitUntil(
        () => {
          const rows = host.sqlite
            .prepare('SELECT content FROM messages WHERE session_id = ?')
            .all(trial.caller) as Array<{ content: string }>;
          return rows.some(row => row.content.includes(expectedDigest));
        },
        10_000,
        `seed=${SEED} round=${i} reply delivered back to ${trial.caller}`,
      );
    } else {
      const reqBefore = modelServer.requests.length;
      const res = await host.runMcpInRealTurn(
        'cindy_helper',
        'send_to_session',
        {
          target_session_id: 'existing-local-target-p11',
          message: `continue-local-${nonce}`,
        },
        trial.caller,
      );
      assert.equal(
        res.ok,
        true,
        `seed=${SEED} round=${i} caller=${trial.caller}: local continue failed: ${JSON.stringify(res)}`,
      );
      await waitUntil(
        () => modelServer.requests.slice(reqBefore).some(
          r => r.sessionId === 'existing-local-target-p11' && r.text.includes(`continue-local-${nonce}`),
        ),
        10_000,
        `seed=${SEED} round=${i} continued existing local session`,
      );
    }

    const callerRow = host.sqlite
      .prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?')
      .get(trial.caller) as { agent_kind: string; model: string; provider_id: string | null };
    assert.equal(callerRow.agent_kind, 'cc', `seed=${SEED} round=${i}: caller default agent_kind must stay unchanged`);
    assert.equal(callerRow.model, 'claude-model-a', `seed=${SEED} round=${i}: caller default model must stay unchanged`);
    assert.equal(callerRow.provider_id, 'provider-a', `seed=${SEED} round=${i}: caller default provider_id must stay unchanged`);
  }

  host.setBlockedStates({ sharedSessionId: 'restricted-shared-p11' });
  const blockedRes = await host.runMcpInRealTurn(
    'cindy_helper',
    'send_to_session',
    {
      agent_kind: 'codex',
      provider_id: 'provider-b',
      model: 'codex-model-b',
      message: 'must-be-denied-shared',
    },
    'restricted-shared-p11',
  );
  assert.equal(blockedRes.ok, false, `seed=${SEED}: restricted shared caller must be denied`);
  assert.equal(blockedRes.errorCode, 'PERMISSION_DENIED', `seed=${SEED}: expected PERMISSION_DENIED, got ${JSON.stringify(blockedRes)}`);
});

test('P1-4 property(seed=202612232): local task creation resolves model_group without source conflict and handles ACP omitted agent_kind inheritance and fail-closed errors', async t => {
  const SEED = 202612232;
  const rng = createRng(SEED);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p14-prop-')));
  const appDataDir = path.join(root, 'appdata');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const ownerId = 'owner-p14-prop';
  configureAppDataDir(appDataDir);
  configureUserDataDir(appDataDir);
  configureHostOwner({ userDataDir: appDataDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openTestSqlite(ownerId);

  const pluginDir = path.join(appDataDir, 'plugin-p14');
  fs.mkdirSync(pluginDir, { recursive: true });
  const parsedManifest = validateGhostManifest({
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'p14-acp-plugin',
    name: 'P14 ACP Plugin',
    version: '1.0.0',
    entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['acp.js'] },
    harnesses: [{ id: 'antigravity', name: 'Antigravity', protocol: 'acp', entry: 'acp.js' }],
  });
  assert.equal(parsedManifest.ok, true);
  const ghost = {
    manifest: parsedManifest.manifest,
    dir: pluginDir,
    enabled: true,
    approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000014' },
    approvedHarnesses: ['antigravity'],
    approvedNode: true,
  };
  configurePluginHarnessRegistry({
    listGhosts: () => [ghost] as never,
    isAvailable: () => true,
    uiLocale: () => 'en',
    readAvailability: () => ({
      harnesses: [{
        id: 'antigravity',
        available: true,
        modes: ['auto'],
        models: [
          { id: 'gemini-acp-primary', name: 'Gemini ACP Primary', efforts: ['medium', 'high'], defaultEffort: 'medium' },
          { id: 'gemini-acp-alt', name: 'Gemini ACP Alt', efforts: ['medium', 'high'], defaultEffort: 'medium' },
        ],
      }],
    }) as never,
    spawn: async () => { throw new Error('synthetic test does not spawn'); },
  });
  reconcilePluginHarnesses([ghost] as never);
  const acpProviderId = `acp-plugin:${installedGhostStoragePart(ghost as never)}:antigravity`;

  t.after(() => {
    reconcilePluginHarnesses([]);
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const providers: ProviderView[] = [
    {
      id: 'provider-a',
      name: 'Provider A',
      source: 'user',
      connected: true,
      suspended: false,
      modelDiscoveryFailure: null,
      models: {
        'claude-code': [{ id: 'claude-model-a', name: 'Claude A', efforts: ['medium', 'high'], defaultEnabled: true }],
        codex: [{ id: 'codex-model-b', name: 'Codex B', efforts: ['medium', 'high'], defaultEnabled: true }],
        pi: [{ id: 'pi-model-b', name: 'Pi B', efforts: ['medium', 'high'], defaultEnabled: true }],
      },
    } as unknown as ProviderView,
  ];

  const createdRecords: Array<{ id: string; agentKind: string; model: string; providerId: string | null }> = [];
  const fakeInput = {
    profileHoldGeneration: () => 0,
    profileHoldReason: () => null,
    enqueue: async (targetId: string) => ({
      ok: true,
      agentKind: createdRecords.find(r => r.id === targetId)?.agentKind ?? 'claude-code',
      wakeKind: 'queued',
      queuedMessageId: `q-${targetId}`,
      targetTitle: 'Created',
      targetLastUserSendAt: null,
    }),
  };

  const worktree = createHostWorktreeLifecycle(root);
  const handoff = createHostSessionHandoff({
    input: fakeInput as never,
    worktree,
    readProviders: async () => providers,
    agents: () => ['claude-code', 'codex', 'pi'],
    hasCindyAiApiKey: () => false,
    isSelfDeviceId: id => id === 'host-p14',
    assertProviderExecutionSupported: () => {},
    broadcastCreated: () => {},
    modelGroupStart: {
      prepare: async (groupId: string) => {
        if (groupId === 'group-codex') {
          return {
            route: {
              agentKind: 'codex',
              model: 'codex-model-b',
              providerId: 'provider-a',
              effort: 'high',
              fastMode: false,
              agentDeviceId: null,
            },
            binding: { groupId },
          } as never;
        }
        if (groupId === 'group-acp') {
          return {
            route: {
              agentKind: 'acp',
              model: 'gemini-acp-alt',
              providerId: acpProviderId,
              effort: 'medium',
              fastMode: false,
              agentDeviceId: null,
            },
            binding: { groupId },
          } as never;
        }
        return null;
      },
      attach: () => {},
    } as never,
  });

  const sources: Record<string, {
    title: string;
    projectDir: string | null;
    workingDir: string;
    permissionMode: string;
    agentKind: string;
    model: string;
    providerId: string | null;
  }> = {
    'src-builtin': {
      title: 'Builtin Source',
      projectDir: null,
      workingDir: workspaceDir,
      permissionMode: 'auto',
      agentKind: 'cc',
      model: 'claude-model-a',
      providerId: 'provider-a',
    },
    'src-acp': {
      title: 'ACP Source',
      projectDir: null,
      workingDir: workspaceDir,
      permissionMode: 'auto',
      agentKind: 'acp',
      model: 'gemini-acp-primary',
      providerId: acpProviderId,
    },
  };

  const rawGroupTaskTool = createHostGroupTaskTool({
    activeInput: () => undefined,
    isActiveInputAccountScoped: () => true,
    provenance: id => ({ clientId: `cid-${id}`, authoredText: 'user input', originKind: 'desktop' }),
    isTaskCardOpener: () => false,
    handoff: () => handoff,
    authority: {
      authorizeOwnerAction: async () => null,
      deny: () => new Error('denied'),
      reportTaskCreated: () => {},
    } as never,
    deviceId: () => 'host-p14',
    readSource: async id => sources[id] ?? null,
  });
  const groupTaskTool: typeof rawGroupTaskTool = async params => {
    const decision = await admitTaskAction(
      { server: 'cindy_helper', tool: 'send_to_session', sessionId: params.dispatcherSessionId, args: params },
      { key: 'k-p14', delegated: true, ownerInput: true, assertCurrent: async () => {}, assertCurrentSync: () => {} },
    );
    assert.equal(decision.ok, true);
    return decision.run!(() => rawGroupTaskTool(params));
  };

  type Scenario =
    | 'model-group-from-builtin'
    | 'model-group-from-acp'
    | 'model-group-conflict-rejected'
    | 'acp-omit-agent-explicit-provider'
    | 'acp-omit-all-inherit'
    | 'acp-omit-agent-switch-model'
    | 'acp-unavailable-model-fail-closed'
    | 'builtin-explicit-acp-provider-omit-agent';

  const scenarios: Scenario[] = [
    'model-group-from-builtin',
    'model-group-from-acp',
    'model-group-conflict-rejected',
    'acp-omit-agent-explicit-provider',
    'acp-omit-all-inherit',
    'acp-omit-agent-switch-model',
    'acp-unavailable-model-fail-closed',
    'builtin-explicit-acp-provider-omit-agent',
  ];
  for (let i = 0; i < 16; i++) {
    scenarios.push(pick(rng, scenarios));
  }

  for (let i = 0; i < scenarios.length; i++) {
    const scenario = scenarios[i]!;
    const nonce = `p14-${i}-${Math.floor(rng() * 100000)}`;
    if (scenario === 'model-group-from-builtin') {
      const res = await groupTaskTool({
        dispatcherSessionId: 'src-builtin',
        modelGroup: 'group-codex',
        message: `mg-builtin-${nonce}`,
      });
      assert.equal(res.ok, true, `seed=${SEED} round=${i} ${scenario}: expected ok, got ${JSON.stringify(res)}`);
      const row = sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(res.targetSessionId) as any;
      assert.equal(row.agent_kind, 'codex');
      assert.equal(row.model, 'codex-model-b');
    } else if (scenario === 'model-group-from-acp') {
      const res = await groupTaskTool({
        dispatcherSessionId: 'src-acp',
        modelGroup: 'group-acp',
        message: `mg-acp-${nonce}`,
      });
      assert.equal(res.ok, true, `seed=${SEED} round=${i} ${scenario}: expected ok, got ${JSON.stringify(res)}`);
      const row = sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(res.targetSessionId) as any;
      assert.equal(row.agent_kind, 'acp');
      assert.equal(row.model, 'gemini-acp-alt');
      assert.equal(row.provider_id, acpProviderId);
    } else if (scenario === 'model-group-conflict-rejected') {
      const res = await groupTaskTool({
        dispatcherSessionId: 'src-builtin',
        modelGroup: 'group-codex',
        model: 'codex-model-b',
        message: `mg-conflict-${nonce}`,
      });
      assert.equal(res.ok, false, `seed=${SEED} round=${i} ${scenario}: combining modelGroup and model must fail`);
      assert.equal(res.errorCode, 'INVALID_ARGS');
    } else if (scenario === 'acp-omit-agent-explicit-provider') {
      const res = await groupTaskTool({
        dispatcherSessionId: 'src-acp',
        providerId: acpProviderId,
        model: 'gemini-acp-alt',
        message: `acp-explicit-prov-${nonce}`,
      });
      assert.equal(res.ok, true, `seed=${SEED} round=${i} ${scenario}: expected ok, got ${JSON.stringify(res)}`);
      const row = sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(res.targetSessionId) as any;
      assert.equal(row.agent_kind, 'acp');
      assert.equal(row.model, 'gemini-acp-alt');
      assert.equal(row.provider_id, acpProviderId);
    } else if (scenario === 'acp-omit-all-inherit') {
      const res = await groupTaskTool({
        dispatcherSessionId: 'src-acp',
        message: `acp-inherit-all-${nonce}`,
      });
      assert.equal(res.ok, true, `seed=${SEED} round=${i} ${scenario}: expected ok, got ${JSON.stringify(res)}`);
      const row = sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(res.targetSessionId) as any;
      assert.equal(row.agent_kind, 'acp', `seed=${SEED} round=${i}: ACP source omitted agent_kind must inherit acp, got ${row.agent_kind}`);
      assert.equal(row.model, 'gemini-acp-primary');
      assert.equal(row.provider_id, acpProviderId);
    } else if (scenario === 'acp-omit-agent-switch-model') {
      const res = await groupTaskTool({
        dispatcherSessionId: 'src-acp',
        model: 'gemini-acp-alt',
        message: `acp-switch-model-${nonce}`,
      });
      assert.equal(res.ok, true, `seed=${SEED} round=${i} ${scenario}: expected ok, got ${JSON.stringify(res)}`);
      const row = sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(res.targetSessionId) as any;
      assert.equal(row.agent_kind, 'acp');
      assert.equal(row.model, 'gemini-acp-alt');
      assert.equal(row.provider_id, acpProviderId);
    } else if (scenario === 'acp-unavailable-model-fail-closed') {
      const res = await groupTaskTool({
        dispatcherSessionId: 'src-acp',
        model: 'nonexistent-acp-model',
        message: `acp-bad-model-${nonce}`,
      });
      assert.equal(res.ok, false, `seed=${SEED} round=${i} ${scenario}: unavailable ACP model must fail closed without silent fallback, got ${JSON.stringify(res)}`);
    } else {
      const res = await groupTaskTool({
        dispatcherSessionId: 'src-builtin',
        providerId: acpProviderId,
        model: 'gemini-acp-alt',
        message: `builtin-to-acp-${nonce}`,
      });
      assert.equal(res.ok, true, `seed=${SEED} round=${i} ${scenario}: builtin caller specifying acp providerId without agent_kind must route to acp, got ${JSON.stringify(res)}`);
      const row = sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(res.targetSessionId) as any;
      assert.equal(row.agent_kind, 'acp');
      assert.equal(row.model, 'gemini-acp-alt');
      assert.equal(row.provider_id, acpProviderId);
    }
  }
});

test('P1-2 property(seed=202612233): Mobile companion profile get(<botId>) exposes profile form, avatar entry settings:<botId>/avatar, upload/replace/restart read-back, and preserves delete action', async t => {
  const SEED = 202612233;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p12-mobile-'));
  const dbPath = path.join(profileDir, 'host.sqlite');
  const ownerId = 'owner-p12-mobile';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const initialDb = openTestSqlite(ownerId, dbPath);

  initialDb.sqlite.exec(`
    INSERT INTO sessions(id, source, title, status, agent_kind, created_at, updated_at)
    VALUES ('canon-p12', 'bot', 'Mobile Buddy', 'active', 'pi', 100, 100);
    INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, current_version, canonical_session_id, created_at, updated_at)
    VALUES ('bot-p12', 'Mobile Buddy', 'Initial Bio', '', 'violet', 'active', 1, 'canon-p12', 100, 100);
    INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
    VALUES ('bpv-p12-1', 'bot-p12', 1, 'You are Mobile Buddy', '{"projectMode":true}', 100);
    INSERT INTO bot_session_links(id, bot_id, session_id, role, created_at)
    VALUES ('bsl-p12-1', 'bot-p12', 'canon-p12', 'canonical', 100);
  `);

  const deletedBots: string[] = [];
  const startHostInstance = async (relayUrl: string, sqliteHandle: Database.Database) => {
    const db = createDbClientForHandle({ db: sqliteHandle, drizzle: drizzle(sqliteHandle) });
    setCurrentDbClient(db, ownerId);
    const hub = createEventHub();
    const settingsService = createHostCompanionSettingsService({
      profileDir,
      readEffectiveBotModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
      validateTaskModel: async () => true,
      closeSession: async () => {},
      onChanged: () => {},
      onProjectAliasesChanged: () => {},
      log: { info: () => {}, warn: () => {} },
      isBotVisible: async id => id === 'bot-p12',
      isTurnRunning: () => false,
      isProfileHeld: () => false,
      defaultModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
      setDefaultModelChain: async chain => chain,
    });
    const entry = createHostCompanionEntry({
      selfDeviceId: () => 'host',
      profileHoldGeneration: () => 0,
      profileHeld: () => false,
      deleteCompanion: async (botId) => {
        deletedBots.push(botId);
        return { cleanupPending: false };
      },
      settings: {
        read: (botId, assertAccess) => settingsService.readRemoteSettingsSource(botId, assertAccess),
        update: (input, version, assertAccess) => settingsService.updateProfile(input, version, assertAccess),
        avatar: (botId, bytes, version, expectedAvatar, assertAccess) =>
          settingsService.setAvatar(botId, bytes, version, expectedAvatar, assertAccess),
      },
      request: async <T>(route: string): Promise<T> => {
        if (route === '/me') {
          return { actor: { id: 'human-p12' }, deviceId: 'host', capabilities: { companionHome: true } } as T;
        }
        return [{
          id: 'actor-p12',
          externalId: 'bot-p12',
          kind: 'bot',
          name: 'Mobile Buddy',
          avatar: null,
          avatarSource: null,
          homeDeviceId: 'host',
          homeEpoch: 1,
          homeState: 'online',
          homeStatus: 'active',
        }] as T;
      },
    });
    const hostLink = createHostDeviceLink({
      profileDir,
      worktree: createHostWorktreeLifecycle(profileDir),
      canRegister: () => true,
      getWsUrl: () => relayUrl,
      getToken: async () => 'synthetic-host',
      version: '0.1.198',
      subscribe: hub.subscribe,
      companionEntry: entry,
      companionSettings: {
        isBotVisible: async (id: string) => id === 'bot-p12',
        ops: settingsService.toBotSettingsOps(),
      },
      invoke: async () => ({ status: 200, body: {} }),
      createWebSocket: (target: string, headers: Record<string, string>) => new WebSocket(target, { headers }) as never,
    } as never);
    await hostLink.setEnabled(true);
    await waitFor(() => hostLink.state().status === 'online');
    return {
      async stop() {
        await hostLink.stop();
        entry.dispose();
      },
    };
  };

  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'mobile'] } as never);
  let activeSqlite = initialDb.sqlite;
  let activeHost = await startHostInstance(relay.url, activeSqlite);
  const mobile = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-mobile',
    getHello: () => ({ deviceName: 'iPhone', platform: 'ios', appVersion: '0.1.198', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });

  t.after(async () => {
    mobile.stop();
    await activeHost.stop().catch(() => {});
    await relay.close().catch(() => {});
    clearCurrentDbClient();
    activeSqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  mobile.start();
  await waitFor(() => mobile.getStatus() === 'online');
  await mobile.openLink('host', { controllerName: 'iPhone', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });

  const detailResp = await mobile.invoke('host', {
    channel: REMOTE_RESOURCE_GET_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown', 'list'] },
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-p12' },
    }],
  }, 8_000);
  assert.equal(detailResp.ok, true, `seed=${SEED}: Mobile get(bot-p12) failed: ${JSON.stringify(detailResp)}`);
  const detail = detailResp.result as RemoteResource;
  assert.equal(detail.ref.id, 'bot-p12', `seed=${SEED}: Mobile parseCompanionProfileData requires ref.id === 'bot-p12'`);
  assert.equal(detail.ref.kind, 'bot');

  const profileBlock = detail.blocks?.find(b => b.id === 'profile' && b.primitive === 'form');
  assert.ok(
    profileBlock && typeof (profileBlock.data as Record<string, unknown>)?.actionId === 'string',
    `seed=${SEED}: Mobile get(bot-p12) must include 'profile' form block with actionId, got blocks=${JSON.stringify(detail.blocks?.map(b => ({ id: b.id, primitive: b.primitive })))}`,
  );
  const avatarListBlock = detail.blocks?.find(b => b.id === 'avatar' && b.primitive === 'list');
  const avatarEntry = ((avatarListBlock?.data as { entries?: Array<{ id: string; resourceId: string }> } | undefined)?.entries ?? []).find(
    e => e.id === 'avatar',
  );
  assert.equal(
    avatarEntry?.resourceId,
    'settings:bot-p12/avatar',
    `seed=${SEED}: Mobile get(bot-p12) must expose avatar list entry pointing to settings:bot-p12/avatar, got ${JSON.stringify(avatarListBlock)}`,
  );
  const deleteBlock = detail.blocks?.find(b => b.id === 'delete' && b.primitive === 'action');
  assert.ok(deleteBlock, `seed=${SEED}: Mobile get(bot-p12) must preserve delete action block`);

  let lastAvatarUrl = '';
  for (let step = 0; step < 4; step++) {
    const editorResp = await mobile.invoke('host', {
      channel: REMOTE_RESOURCE_GET_CHANNEL,
      args: [{
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown', 'list'] },
        ref: { collectionId: 'teammates', kind: 'bot', id: avatarEntry!.resourceId },
      }],
    }, 8_000);
    assert.equal(editorResp.ok, true, `seed=${SEED} step=${step}: get avatar editor failed`);
    const editor = editorResp.result as RemoteResource;
    const actionId = editor.actions?.[0]?.id;
    assert.ok(actionId, `seed=${SEED} step=${step}: missing avatar form actionId`);

    const useJpeg = step % 2 === 1;
    const bytes = useJpeg ? makeSyntheticJpeg(10 + Math.floor(rng() * 100)) : makeSyntheticPng(20 + Math.floor(rng() * 100));
    const submitResp = await mobile.invoke('host', {
      channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown', 'list'] },
        collectionId: 'teammates',
        actionId,
        resourceRef: editor.ref,
        revision: editor.revision,
        input: { avatarImageBase64: bytes.toString('base64') },
      }],
    }, 8_000);
    assert.equal(submitResp.ok, true, `seed=${SEED} step=${step}: submit avatar failed: ${JSON.stringify(submitResp)}`);

    const row = activeSqlite.prepare('SELECT avatar FROM bot_profiles WHERE id = ?').get('bot-p12') as { avatar: string };
    assert.ok(row.avatar.startsWith('cindy-media://blobs/'), `seed=${SEED} step=${step}: expected persisted blob URL, got ${row.avatar}`);
    assert.notEqual(row.avatar, lastAvatarUrl, `seed=${SEED} step=${step}: replacing avatar must update persisted URL`);
    lastAvatarUrl = row.avatar;
  }

  await activeHost.stop();
  clearCurrentDbClient();
  activeSqlite.close();

  activeSqlite = new Database(dbPath);
  activeHost = await startHostInstance(relay.url, activeSqlite);
  await mobile.openLink('host', { controllerName: 'iPhone', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });

  const afterRestartResp = await mobile.invoke('host', {
    channel: REMOTE_RESOURCE_GET_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown', 'list'] },
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-p12' },
    }],
  }, 8_000);
  assert.equal(afterRestartResp.ok, true, `seed=${SEED}: Mobile get(bot-p12) after Host restart failed`);
  const afterRestart = afterRestartResp.result as RemoteResource;
  assert.equal(
    afterRestart.display.avatar?.value,
    lastAvatarUrl,
    `seed=${SEED}: Mobile must read back persisted avatar after Host restart (${lastAvatarUrl} !== ${afterRestart.display.avatar?.value})`,
  );

  const deleteActionId = (afterRestart.blocks?.find(b => b.id === 'delete')?.data as { actionId?: string } | undefined)?.actionId;
  assert.ok(deleteActionId, `seed=${SEED}: delete actionId missing after restart`);
  const deleteResp = await mobile.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown', 'list'] },
      collectionId: 'teammates',
      actionId: deleteActionId,
      resourceRef: afterRestart.ref,
      revision: afterRestart.revision,
      input: { confirmName: 'Mobile Buddy' },
    }],
  }, 8_000);
  assert.equal(deleteResp.ok, true, `seed=${SEED}: delete action must remain functional: ${JSON.stringify(deleteResp)}`);
  assert.deepEqual(deletedBots, ['bot-p12']);
});
