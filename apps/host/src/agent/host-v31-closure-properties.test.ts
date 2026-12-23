import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import WebSocket from 'ws';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkClient,
  DeviceLinkError,
  DL_SESSION_HANDOFF_CHANNEL,
  PROTOCOL_VERSION,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type InvokePayload,
  type InvokeResultPayload,
  type RemoteResource,
} from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import {
  clearCurrentDbClient,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  agentInputQueueSnapshots,
  botDelegations,
  botProfiles,
  botProfileVersions,
  botRuntimeSnapshots,
  botSessionLinks,
  mediaBlobs,
  mediaRefs,
  messages,
  orcaTeams,
  orcaWorkers,
  projectAliases,
  recentWorkdirs,
  scheduleRuns,
  schedules,
  scheduleSessionLatestRuns,
  sessionImports,
  sessions,
  sessionTaskTags,
  taskTags,
} from '../../../desktop/src/main/localDb/schema.ts';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.ts';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.ts';
import { getSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { createAgentHandoffPendingRegistry } from '../../../desktop/src/main/maker-ipc/agentHandoff.ts';
import type { GroupTaskCreated } from '../../../desktop/src/main/maker-ipc/botGroupToolAuthorizationCore.ts';
import { readTaskResponsibilities } from '../../../desktop/src/main/maker-ipc/botTaskResponsibility.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { BOT_SETTINGS_ACTION_ID, BOT_SETTINGS_PROTOCOL_VERSION } from '../../../desktop/src/shared/botRemoteSettings.ts';
import { SESSION_STATUS_PROJECTION } from '../../../desktop/src/shared/pluginObserve.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { createEventHub } from '../events.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionEntry } from './companion-entry.ts';
import { createHostCompanionSettingsService, HOST_REMOTE_AVATAR_BASE64_MAX_CHARS } from './companion-settings.ts';
import { createHostGroupToolAuthority } from './group-execution-local.ts';
import { createHostGroupTaskTool } from './group-task-tool.ts';
import { createHostToolService } from './host-tools.ts';
import { createHostRuntimeSelection } from './runtime-selection.ts';
import { createHostSessionControl } from './session-control.ts';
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await nextTurn();
  }
}

function openTestSqlite(ownerId: string, dbPath: string) {
  const sqlite = new Database(dbPath);
  sqlite.exec('CREATE TABLE IF NOT EXISTS migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [
    sessions,
    messages,
    botDelegations,
    botProfiles,
    botProfileVersions,
    botRuntimeSnapshots,
    botSessionLinks,
    mediaBlobs,
    mediaRefs,
    orcaTeams,
    orcaWorkers,
    projectAliases,
    recentWorkdirs,
    schedules,
    scheduleRuns,
    scheduleSessionLatestRuns,
    sessionImports,
    agentInputQueueSnapshots,
    taskTags,
    sessionTaskTags,
  ]) {
    const cols = Object.values(getTableColumns(table));
    const pkCols = cols.filter(col => col.primary);
    const colDefs = cols.map(col => `"${col.name}" ${col.getSQLType()}${pkCols.length === 1 && col.primary ? ' PRIMARY KEY' : ''}`);
    if (pkCols.length > 1) {
      colDefs.push(`PRIMARY KEY (${pkCols.map(col => `"${col.name}"`).join(',')})`);
    }
    sqlite.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${colDefs.join(', ')})`);
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  return { sqlite, db };
}

function buildSwitchProviders(flags: {
  xdConnected: boolean;
  openaiConnected: boolean;
  anthropicAltConnected: boolean;
  openaiAltConnected: boolean;
}): ProviderView[] {
  return [
    {
      id: 'xd',
      name: 'Cindy Default Gateway',
      source: 'builtin',
      connected: flags.xdConnected,
      agents: ['claude-code', 'codex', 'pi'],
      routing: { 'claude-code': { kind: 'api' }, codex: { kind: 'api' }, pi: { kind: 'api' } },
      models: {
        'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
        codex: [{ id: 'gpt-5.4', name: 'GPT 5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true }],
        pi: [{ id: 'pi-default-1', name: 'Pi Default', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
      },
    } as unknown as ProviderView,
    {
      id: 'openai',
      name: 'OpenAI Builtin',
      source: 'builtin',
      connected: flags.openaiConnected,
      agents: ['codex'],
      routing: { codex: { kind: 'api' } },
      models: {
        codex: [{ id: 'gpt-5.4', name: 'GPT 5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true }],
      },
    } as unknown as ProviderView,
    {
      id: 'anthropic-alt',
      name: 'Anthropic Custom',
      source: 'user',
      connected: flags.anthropicAltConnected,
      agents: ['claude-code', 'pi'],
      routing: { 'claude-code': { kind: 'api' }, pi: { kind: 'api' } },
      models: {
        'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet Custom', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
        pi: [{ id: 'pi-custom-1', name: 'Pi Custom', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
      },
    } as unknown as ProviderView,
    {
      id: 'openai-alt',
      name: 'OpenAI Custom',
      source: 'user',
      connected: flags.openaiAltConnected,
      agents: ['codex', 'pi'],
      routing: { codex: { kind: 'api' }, pi: { kind: 'api' } },
      models: {
        codex: [{ id: 'gpt-5.4', name: 'GPT 5.4 Custom', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true }],
        pi: [{ id: 'pi-custom-1', name: 'Pi Custom', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
      },
    } as unknown as ProviderView,
  ];
}

test('P2-1 property(seed=202612251): Host cross-framework switch distinguishes omitted vs explicit default (providerId: null) vs named provider vs companion route across real disk SQLite restart and next-turn apply', async t => {
  const SEED = 202612251;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-v31-p21-'));
  const dbPath = path.join(profileDir, 'local.db');
  const ownerId = 'owner-v31-p21';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);

  let activeDb = openTestSqlite(ownerId, dbPath);
  const providerFlags = {
    xdConnected: true,
    openaiConnected: true,
    anthropicAltConnected: true,
    openaiAltConnected: true,
  };

  let botRouteChain: Array<{ harness: 'claude' | 'codex' | 'pi'; model: string; providerId: string | null; effort: string; fastMode: boolean }> = [
    { harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic-alt', effort: 'medium', fastMode: false },
  ];

  const bootHostRuntime = (sqlite: Database.Database) => {
    const pendingHandoff = createAgentHandoffPendingRegistry(async () => null);
    const bootstrapped: Array<{ sessionId: string; agentKind: string; model: string; providerId: string | null | undefined }> = [];
    const liveSessions = new Map<string, {
      id: string;
      agentKind: string;
      model: string;
      isTurnRunning: () => boolean;
      getUsageSnapshot: () => { tokenUsage: number; contextTokens: number; contextWindow: number; costUsd: number };
    }>();
    const runtime = createHostRuntimeSelection({
      getMaker: () => ({
        getSession: (id: string) => liveSessions.get(id),
        getSessionMeta: async (id: string) => {
          const row = sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, any> | undefined;
          if (!row) return null;
          return {
            id: row.id,
            agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind,
            model: row.model,
            workDir: row.working_dir,
            title: row.title,
            permissionMode: row.permission_mode ?? 'ask',
          };
        },
        listActiveSessions: () => [],
        closeSession: async (id: string) => { liveSessions.delete(id); },
        closeSessionIfCurrent: async (id: string) => { liveSessions.delete(id); },
        getCapabilities: () => ({ permissionModes: [{ id: 'ask' }, { id: 'auto' }] }),
      }) as never,
      getMakerIfReady: () => null,
      publish: () => {},
      createDbMessage: async (sessionId, body: { clientId?: string; role: string; content: unknown }) => {
        const id = body.clientId ?? `msg-b-${Date.now()}-${Math.floor(rng() * 100000)}`;
        sqlite.prepare(
          'INSERT INTO messages(id,session_id,role,content,created_at) VALUES (?,?,?,?,?)',
        ).run(id, sessionId, body.role, typeof body.content === 'string' ? body.content : JSON.stringify(body.content), Date.now());
        return { id };
      },
      pendingHandoff,
      listProviderViews: async () => buildSwitchProviders(providerFlags),
      userDataDir: profileDir,
      resolveConfiguredContextWindow: () => 200_000,
      readStoredSessionContextWindowBudget: async () => null,
      contextWindowBudgetChangesEffectiveWindow: () => false,
      codexProxyAuthInjectionState: () => null,
      inputQueue: {
        canSettleTurnControls: () => true,
        isTurnRunning: () => false,
        retryTurnSettlement: () => {},
        cancelDeferredQuietArchive: () => {},
        discardWorkingDirectoryRecovery: () => {},
        refreshQueuedRoute: () => {},
        wakeSession: () => {},
        sessionDbAgentKind: () => null,
        startPorts: () => ({
          buildCreateOptsWithStderr: (opts: Record<string, unknown>) => opts,
          synthesizeOrcaVendorOptionsFromDb: async (_id: string, opts: Record<string, unknown>) => opts,
          readSessionExtraDirsFromDb: async () => [],
          readSessionWritableDirsFromDb: async () => [],
          checkWorkDirExists: async () => ({ exists: true }),
          ensureRemoteReadyForSessionStart: async () => undefined,
          bootstrapSession: async (opts: { id: string; agentKind: string; model: string; providerId?: string | null }) => {
            bootstrapped.push({
              sessionId: opts.id,
              agentKind: opts.agentKind,
              model: opts.model,
              providerId: opts.providerId,
            });
            const session = {
              id: opts.id,
              agentKind: opts.agentKind,
              model: opts.model,
              isTurnRunning: () => false,
              getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 200_000, costUsd: 0 }),
            };
            liveSessions.set(opts.id, session);
            return { session };
          },
          broadcastSessionCreated: () => {},
        }) as never,
        contextRecoveryRollover: () => null,
        profileRouteStartupSignal: () => new AbortController().signal,
        accountSelectionReplay: () => undefined,
        recordRuntimeControlError: () => {},
        isHeldForDesktop: () => false,
        profileHoldReason: () => null,
        profileHoldGeneration: () => 1,
        cancelUsageLimitWait: () => {},
        orcaCoordinator: () => ({ getVisibleQueueBlock: () => undefined }),
        assertOrcaDispatchAllowed: () => {},
      } as never,
      readProviderGroupBinding: () => null,
      readProviderGroup: () => null,
      botModelChain: {
        readEffectiveBotModelSelection: async () => ({
          followsCindyDefault: false,
          chain: botRouteChain,
        }),
        isShadowed: () => false,
      },
      log: { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {} },
    });
    const sessionControl = createHostSessionControl({
      input: {
        profileHoldReason: () => null,
        profileHoldGeneration: () => 1,
        orcaCoordinator: () => ({ getVisibleQueueBlock: () => undefined }) as never,
        assertOrcaDispatchAllowed: () => {},
      } as never,
      runtime,
      getMaker: () => ({
        getSession: (id: string) => liveSessions.get(id),
        getSessionMeta: async (id: string) => {
          const row = sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, any> | undefined;
          if (!row) return null;
          return {
            id: row.id,
            agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind,
            model: row.model,
            workDir: row.working_dir,
            title: row.title,
            permissionMode: row.permission_mode ?? 'ask',
          };
        },
      }) as never,
      getLiveActivity: () => null,
      isSelfDeviceId: () => true,
      getKnownDeviceName: () => 'host',
      readProviderGroupBinding: () => null,
      readSessionContextWindow: async () => ({ ok: true, effectiveWindow: 200_000, modelWindow: 200_000, configuredWindow: null }) as never,
      commitSessionContextWindowBudget: async () => ({ ok: true }) as never,
      detachSessionModelGroup: async () => true,
    });
    return { runtime, sessionControl, pendingHandoff, bootstrapped };
  };

  const restartHostFromDisk = () => {
    clearCurrentDbClient();
    activeDb.sqlite.close();
    activeDb = openTestSqlite(ownerId, dbPath);
    return bootHostRuntime(activeDb.sqlite);
  };

  t.after(() => {
    clearCurrentDbClient();
    try { activeDb.sqlite.close(); } catch {}
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const seedSession = (params: {
    id: string;
    dbAgentKind: 'cc' | 'codex' | 'pi';
    model: string;
    providerId: string | null;
    source?: 'desktop' | 'bot';
    turnText: string;
  }) => {
    const now = Date.now();
    activeDb.sqlite.prepare(
      'INSERT INTO sessions(id,title,status,source,agent_kind,model,provider_id,working_dir,permission_mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      params.id,
      `Task ${params.id}`,
      'active',
      params.source ?? 'desktop',
      params.dbAgentKind,
      params.model,
      params.providerId,
      profileDir,
      'ask',
      now,
      now,
    );
    activeDb.sqlite.prepare(
      'INSERT INTO messages(id,session_id,role,content,created_at) VALUES (?,?,?,?,?)',
    ).run(`msg-u-${params.id}`, params.id, 'user', JSON.stringify(params.turnText), now - 20);
    activeDb.sqlite.prepare(
      'INSERT INTO messages(id,session_id,role,content,created_at) VALUES (?,?,?,?,?)',
    ).run(`msg-a-${params.id}`, params.id, 'assistant', JSON.stringify(`Ack ${params.turnText}`), now - 10);
    setSessionProvider(params.id, params.providerId);
  };

  const crossFrameworkPairs: Array<{
    fromDb: 'cc' | 'codex' | 'pi';
    fromModel: string;
    fromProvider: string;
    toAgent: 'claude-code' | 'codex' | 'pi';
    toDb: 'cc' | 'codex' | 'pi';
    defaultModel: string;
    namedProvider: string;
    namedModel: string;
  }> = [
    {
      fromDb: 'cc',
      fromModel: 'claude-sonnet-4-6',
      fromProvider: 'anthropic-alt',
      toAgent: 'codex',
      toDb: 'codex',
      defaultModel: 'gpt-5.4',
      namedProvider: 'openai-alt',
      namedModel: 'gpt-5.4',
    },
    {
      fromDb: 'codex',
      fromModel: 'gpt-5.4',
      fromProvider: 'openai-alt',
      toAgent: 'claude-code',
      toDb: 'cc',
      defaultModel: 'claude-sonnet-4-6',
      namedProvider: 'anthropic-alt',
      namedModel: 'claude-sonnet-4-6',
    },
    {
      fromDb: 'cc',
      fromModel: 'claude-sonnet-4-6',
      fromProvider: 'anthropic-alt',
      toAgent: 'pi',
      toDb: 'pi',
      defaultModel: 'pi-default-1',
      namedProvider: 'openai-alt',
      namedModel: 'pi-custom-1',
    },
  ];

  for (let round = 0; round < 6; round++) {
    const pair = crossFrameworkPairs[round % crossFrameworkPairs.length]!;
    const mode = pick(rng, ['explicit-null', 'omitted-undefined', 'explicit-named'] as const);
    const sid = `p21-r${round}-${mode}`;
    const priorText = `prior-handoff-context-${SEED}-${round}-${mode}`;
    seedSession({
      id: sid,
      dbAgentKind: pair.fromDb,
      model: pair.fromModel,
      providerId: pair.fromProvider,
      turnText: priorText,
    });

    const beforeRestart = bootHostRuntime(activeDb.sqlite);
    const targetModel = mode === 'explicit-named' ? pair.namedModel : pair.defaultModel;
    const requestedProvider = mode === 'explicit-null'
      ? null
      : mode === 'explicit-named'
        ? pair.namedProvider
        : undefined;

    await beforeRestart.runtime.switchAgent({
      sessionId: sid,
      targetAgentKind: pair.toAgent,
      model: targetModel,
      ...(requestedProvider !== undefined ? { providerId: requestedProvider } : {}),
      agentDeviceId: null,
    });

    const rawPersisted = (
      activeDb.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null }
    ).pending_model_choice;

    if (mode === 'omitted-undefined') {
      assert.equal(rawPersisted, null, `round=${round}: omitted providerId must not persist as manual default choice`);
      const afterRestart = restartHostFromDisk();
      const restored = await afterRestart.runtime.restoreAndProjectIntent(sid);
      assert.equal(restored, null, `round=${round}: omitted providerId must not fabricate a persisted intent after restart`);
      continue;
    }

    if (mode === 'explicit-null') {
      assert.equal(rawPersisted, null, `round=${round} mode=explicit-null: shared SQLite pending_model_choice must stay null without relaxing Desktop contract`);
    } else {
      assert.ok(rawPersisted, `round=${round} mode=${mode}: pending_model_choice must be persisted to disk SQLite`);
      const parsed = JSON.parse(rawPersisted) as { kind: string; intent: { providerId: string | null; targetAgentKind: string; model: string } };
      assert.equal(parsed.kind, 'manual');
      assert.equal(parsed.intent.targetAgentKind, pair.toAgent);
      assert.equal(parsed.intent.model, targetModel);
      assert.equal(parsed.intent.providerId, requestedProvider, `round=${round}: persisted providerId must preserve ${String(requestedProvider)}`);
    }

    const afterRestart = restartHostFromDisk();
    const restoredIntent = await afterRestart.runtime.restoreAndProjectIntent(sid);
    assert.ok(restoredIntent, `round=${round} mode=${mode}: restarted Host must restore pending intent from disk`);
    assert.equal(restoredIntent.targetAgentKind, pair.toAgent);
    assert.equal(restoredIntent.model, targetModel);
    assert.equal(restoredIntent.providerId, requestedProvider);

    const details = await afterRestart.sessionControl.getSessionRuntime({ targetSessionId: sid });
    assert.equal(details.ok, true);
    const projectedAfterDetails = afterRestart.runtime.projectIntent(sid);
    assert.equal(projectedAfterDetails?.targetAgentKind, pair.toAgent);
    assert.equal(projectedAfterDetails?.providerId, requestedProvider);

    await afterRestart.runtime.applyPendingAgentSwitch(sid);

    const landedRow = activeDb.sqlite.prepare(
      'SELECT agent_kind, model, provider_id, pending_model_choice FROM sessions WHERE id = ?',
    ).get(sid) as { agent_kind: string; model: string; provider_id: string | null; pending_model_choice: string | null };
    assert.equal(landedRow.agent_kind, pair.toDb, `round=${round} mode=${mode}: landed agent_kind`);
    assert.equal(landedRow.model, targetModel, `round=${round} mode=${mode}: landed model`);
    assert.equal(landedRow.provider_id, requestedProvider, `round=${round} mode=${mode}: landed provider_id must be ${String(requestedProvider)}`);
    assert.ok(
      landedRow.pending_model_choice === null || JSON.parse(landedRow.pending_model_choice).kind === 'applied',
      `round=${round} mode=${mode}: pending_model_choice must be cleared or marked applied after apply, got ${landedRow.pending_model_choice}`,
    );
    assert.equal(getSessionProvider(sid), requestedProvider, `round=${round} mode=${mode}: in-memory session provider updated`);

    const profilesAfterLand = await afterRestart.runtime.readSessionRuntimeProfiles(sid);
    assert.ok(profilesAfterLand, `round=${round} mode=${mode}: readSessionRuntimeProfiles after apply must resolve`);
    assert.equal(profilesAfterLand.effective.agentKind, pair.toAgent);
    assert.equal(profilesAfterLand.effective.model, targetModel);
    assert.equal(profilesAfterLand.effective.providerId ?? null, requestedProvider);
    assert.equal(profilesAfterLand.baseline.agentKind, pair.toAgent);
    assert.equal(profilesAfterLand.baseline.providerId ?? null, requestedProvider);

    const handoffPrompt = await afterRestart.pendingHandoff.peek(sid);
    assert.ok(
      typeof handoffPrompt === 'string' && handoffPrompt.includes(priorText),
      `round=${round} mode=${mode}: handoff context must include prior conversation, got ${String(handoffPrompt).slice(0, 200)}`,
    );

    const boundaryRows = activeDb.sqlite.prepare(
      "SELECT content FROM messages WHERE session_id = ? AND role = 'agent_switch'",
    ).all(sid) as Array<{ content: string }>;
    assert.ok(boundaryRows.length >= 1, `round=${round} mode=${mode}: agent_switch boundary message must be recorded`);
    const boundaryParsed = JSON.parse(boundaryRows[boundaryRows.length - 1]!.content) as {
      toAgentKind?: string;
      toModel?: string;
      toProviderId?: string | null;
    };
    assert.equal(boundaryParsed.toAgentKind, pair.toDb, `round=${round} mode=${mode}: boundary toAgentKind`);
    assert.equal(boundaryParsed.toModel, targetModel, `round=${round} mode=${mode}: boundary toModel`);
    assert.equal(boundaryParsed.toProviderId ?? null, requestedProvider, `round=${round} mode=${mode}: boundary toProviderId`);

    const afterSecondRestart = restartHostFromDisk();
    assert.equal(
      await afterSecondRestart.runtime.restoreAndProjectIntent(sid),
      null,
      `round=${round} mode=${mode}: applied choice must not replay after another restart`,
    );
  }

  const dynamicDefaultSid = 'p21-dynamic-default-not-frozen';
  seedSession({
    id: dynamicDefaultSid,
    dbAgentKind: 'cc',
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic-alt',
    turnText: 'dynamic-default-not-frozen-check',
  });
  const rtDynamic1 = bootHostRuntime(activeDb.sqlite);
  await rtDynamic1.runtime.switchAgent({
    sessionId: dynamicDefaultSid,
    targetAgentKind: 'codex',
    model: 'gpt-5.4',
    providerId: null,
    agentDeviceId: null,
  });
  providerFlags.openaiConnected = false;
  providerFlags.xdConnected = true;
  const rtDynamic2 = restartHostFromDisk();
  await rtDynamic2.runtime.applyPendingAgentSwitch(dynamicDefaultSid);
  const dynamicLanded = activeDb.sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(dynamicDefaultSid) as { agent_kind: string; model: string; provider_id: string | null };
  assert.equal(dynamicLanded.agent_kind, 'codex', 'explicit default switch must stay dynamic (xd) when openai disconnects instead of freezing to openai');
  assert.equal(dynamicLanded.model, 'gpt-5.4');
  assert.equal(dynamicLanded.provider_id, null);
  providerFlags.openaiConnected = true;

  const coexistSid = 'p21-desktop-coexistence-discard';
  seedSession({
    id: coexistSid,
    dbAgentKind: 'cc',
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic-alt',
    turnText: 'desktop-coexistence-check',
  });
  const rtCoexist1 = bootHostRuntime(activeDb.sqlite);
  await rtCoexist1.runtime.switchAgent({
    sessionId: coexistSid,
    targetAgentKind: 'codex',
    model: 'gpt-5.4',
    providerId: null,
    agentDeviceId: null,
  });
  activeDb.sqlite.prepare('UPDATE sessions SET model = ?, updated_at = updated_at + 5000 WHERE id = ?').run('claude-sonnet-4-6', coexistSid);
  const rtCoexist2 = restartHostFromDisk();
  assert.equal(
    await rtCoexist2.runtime.restoreAndProjectIntent(coexistSid),
    null,
    'Host-private default switch sidecar must safely discard stale entry if Desktop updated the session row',
  );

  const explicitDefaultFailSid = 'p21-explicit-null-unavailable';
  seedSession({
    id: explicitDefaultFailSid,
    dbAgentKind: 'cc',
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic-alt',
    turnText: 'default-unavailable-check',
  });
  const rtFailDefault1 = bootHostRuntime(activeDb.sqlite);
  await rtFailDefault1.runtime.switchAgent({
    sessionId: explicitDefaultFailSid,
    targetAgentKind: 'codex',
    model: 'gpt-5.4',
    providerId: null,
    agentDeviceId: null,
  });
  providerFlags.xdConnected = false;
  providerFlags.openaiConnected = false;
  providerFlags.openaiAltConnected = false;
  const rtFailDefault2 = restartHostFromDisk();
  await assert.rejects(
    () => rtFailDefault2.runtime.applyPendingAgentSwitch(explicitDefaultFailSid),
    (err: unknown) => (err as { code?: string })?.code === 'MODEL_SELECTION_UNAVAILABLE',
    'explicit default providerId: null must fail closed with MODEL_SELECTION_UNAVAILABLE when no default provider serves the model after restart',
  );
  const unchangedDefaultRow = activeDb.sqlite.prepare('SELECT agent_kind, provider_id FROM sessions WHERE id = ?').get(explicitDefaultFailSid) as { agent_kind: string; provider_id: string | null };
  assert.equal(unchangedDefaultRow.agent_kind, 'cc');
  assert.equal(unchangedDefaultRow.provider_id, 'anthropic-alt');

  providerFlags.xdConnected = true;
  providerFlags.openaiConnected = true;
  providerFlags.openaiAltConnected = true;

  const namedNoFallbackSid = 'p21-named-no-silent-fallback';
  seedSession({
    id: namedNoFallbackSid,
    dbAgentKind: 'cc',
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic-alt',
    turnText: 'named-provider-strict-check',
  });
  const rtNamed1 = bootHostRuntime(activeDb.sqlite);
  await rtNamed1.runtime.switchAgent({
    sessionId: namedNoFallbackSid,
    targetAgentKind: 'codex',
    model: 'gpt-5.4',
    providerId: 'openai-alt',
    agentDeviceId: null,
  });
  providerFlags.openaiAltConnected = false;
  const rtNamed2 = restartHostFromDisk();
  await assert.rejects(
    () => rtNamed2.runtime.applyPendingAgentSwitch(namedNoFallbackSid),
    (err: unknown) => (err as { code?: string })?.code === 'MODEL_SELECTION_UNAVAILABLE',
    'named provider must NOT silently fall back to connected default openai provider when disconnected after restart',
  );
  providerFlags.openaiAltConnected = true;

  const botConfigSid = 'p21-bot-config-staged';
  const botManualSid = 'p21-bot-manual-default';
  const now = Date.now();
  activeDb.sqlite.prepare(
    'INSERT INTO bot_profiles(id,display_name,description,avatar,avatar_color,status,hidden_at,current_version,canonical_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run('bot-p21', 'Bot P21', '', '🤖', 'violet', 'active', null, 1, botConfigSid, now, now);
  activeDb.sqlite.prepare(
    'INSERT INTO bot_profile_versions(id,bot_id,version,identity_source,capabilities_json,created_at) VALUES (?,?,?,?,?,?)',
  ).run('ver-bot-p21', 'bot-p21', 1, '', '{}', now);
  seedSession({
    id: botConfigSid,
    dbAgentKind: 'cc',
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic-alt',
    source: 'bot',
    turnText: 'bot-config-route-sync',
  });
  seedSession({
    id: botManualSid,
    dbAgentKind: 'cc',
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic-alt',
    source: 'bot',
    turnText: 'bot-manual-default-choice',
  });
  activeDb.sqlite.prepare(
    'INSERT INTO bot_session_links(id,bot_id,session_id,profile_version,role,archived_at,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run('link-p21-cfg', 'bot-p21', botConfigSid, 1, 'canonical', null, now);
  activeDb.sqlite.prepare(
    'INSERT INTO bot_session_links(id,bot_id,session_id,profile_version,role,archived_at,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run('link-p21-man', 'bot-p21', botManualSid, 1, 'thread', null, now);

  const rtBot1 = bootHostRuntime(activeDb.sqlite);
  botRouteChain = [{ harness: 'codex', model: 'gpt-5.4', providerId: null, effort: 'medium', fastMode: false }];
  await rtBot1.runtime.refreshBotModelRoute(botConfigSid);
  const botConfigChoice = (
    activeDb.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(botConfigSid) as { pending_model_choice: string | null }
  ).pending_model_choice;
  assert.equal(botConfigChoice, null, 'companion route sync (configStaged) must not persist as a manual user choice');

  botRouteChain = [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic-alt', effort: 'medium', fastMode: false }];
  await rtBot1.runtime.switchAgent({
    sessionId: botManualSid,
    targetAgentKind: 'codex',
    model: 'gpt-5.4',
    providerId: null,
    agentDeviceId: null,
  });
  const rtBot2 = restartHostFromDisk();
  await rtBot2.runtime.refreshBotModelRoute(botManualSid);
  const botManualAfterRefresh = await rtBot2.runtime.restoreAndProjectIntent(botManualSid);
  assert.ok(botManualAfterRefresh, 'companion refreshBotModelRoute after restart must preserve user manual providerId: null choice');
  assert.equal(botManualAfterRefresh.targetAgentKind, 'codex');
  assert.equal(botManualAfterRefresh.providerId, null);
  await rtBot2.runtime.applyPendingAgentSwitch(botManualSid);
  const botManualLanded = activeDb.sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(botManualSid) as { agent_kind: string; model: string; provider_id: string | null };
  assert.equal(botManualLanded.agent_kind, 'codex');
  assert.equal(botManualLanded.model, 'gpt-5.4');
  assert.equal(botManualLanded.provider_id, null);
});

test('P2-4a property(seed=202612252): Host cross-device ordinary task create/resume reports group cards and records companion task responsibility with strict isolation, TASK_MOVED tracking, idempotency, and bounded remote status lookup', async t => {
  const SEED = 202612252;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-v31-p24a-'));
  const dbPath = path.join(profileDir, 'local.db');
  const ownerId = 'owner-v31-p24a';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openTestSqlite(ownerId, dbPath);

  const now = Date.now();
  sqlite.prepare(
    'INSERT INTO bot_profiles(id,display_name,description,avatar,avatar_color,status,hidden_at,current_version,canonical_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run('bot-room-a', 'Bot Room A', '', '🤖', 'violet', 'active', null, 1, 'sess-bot-group-a', now, now);
  sqlite.prepare(
    'INSERT INTO bot_profiles(id,display_name,description,avatar,avatar_color,status,hidden_at,current_version,canonical_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run('bot-room-b', 'Bot Room B', '', '🤖', 'blue', 'active', null, 1, 'sess-bot-group-b', now, now);

  const insertSession = (id: string, title: string, source: 'desktop' | 'bot', botLink?: { botId: string; role: string }) => {
    sqlite.prepare(
      'INSERT INTO sessions(id,title,status,source,agent_kind,model,working_dir,permission_mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ).run(id, title, 'active', source, 'codex', 'gpt-5.4', profileDir, 'ask', now, now);
    if (botLink) {
      sqlite.prepare(
        'INSERT INTO bot_session_links(id,bot_id,session_id,profile_version,role,archived_at,created_at) VALUES (?,?,?,?,?,?,?)',
      ).run(`link-${id}`, botLink.botId, id, 1, botLink.role, null, now);
    }
  };

  insertSession('sess-bot-group-a', 'Room A Companion', 'bot', { botId: 'bot-room-a', role: 'group' });
  insertSession('sess-bot-group-b', 'Room B Companion', 'bot', { botId: 'bot-room-b', role: 'group' });
  insertSession('sess-ordinary-group', 'Ordinary Group Task', 'desktop');
  insertSession('sess-non-owner-group', 'Non-Owner Group Task', 'bot', { botId: 'bot-room-a', role: 'group' });
  insertSession('sess-shared-blocked', 'Shared Blocked Task', 'desktop');
  insertSession('sess-local-moved-target', 'Local Returned Task', 'desktop');

  const hostGroupTools = createHostGroupToolAuthority((key: string) => key);
  const activeGroupInputs = new Map<string, string>();
  const cardsByBucket = new Map<string, GroupTaskCreated[]>();
  const registerGroupTurn = (
    sessionId: string,
    clientId: string,
    opts: { botId: string; mode: 'owner' | 'chat' | 'tools'; groupId: string; groupName: string; bucket: string },
  ) => {
    activeGroupInputs.set(sessionId, clientId);
    cardsByBucket.set(opts.bucket, cardsByBucket.get(opts.bucket) ?? []);
    return hostGroupTools.registerGroupToolAuthority(sessionId, {
      botId: opts.botId,
      mode: opts.mode,
      sourceGroup: { groupId: opts.groupId, name: opts.groupName },
      validate: async () => {},
      isCurrent: () => activeGroupInputs.get(sessionId) === clientId,
      onTaskCreated: task => {
        cardsByBucket.get(opts.bucket)!.push(task);
      },
    }, clientId);
  };

  registerGroupTurn('sess-bot-group-a', 'turn-a-1', {
    botId: 'bot-room-a',
    mode: 'owner',
    groupId: 'room-a',
    groupName: 'Alpha Room',
    bucket: 'room-a',
  });
  registerGroupTurn('sess-bot-group-b', 'turn-b-1', {
    botId: 'bot-room-b',
    mode: 'owner',
    groupId: 'room-b',
    groupName: 'Beta Room',
    bucket: 'room-b',
  });
  registerGroupTurn('sess-ordinary-group', 'turn-ord-1', {
    botId: 'bot-room-a',
    mode: 'owner',
    groupId: 'room-ord',
    groupName: 'Ordinary Room',
    bucket: 'room-ord',
  });
  registerGroupTurn('sess-non-owner-group', 'turn-chat-1', {
    botId: 'bot-room-a',
    mode: 'chat',
    groupId: 'room-chat',
    groupName: 'Chat Only Room',
    bucket: 'room-chat',
  });

  const remoteOrdinaryTasks = new Map<string, { title: string }>([
    ['peer-b::remote-ord-1', { title: 'Remote Ordinary One' }],
    ['peer-c::remote-moved-final', { title: 'Moved Remote Task' }],
  ]);
  const remoteBotTasks = new Set<string>(['peer-b::remote-bot-1']);
  const movedRoutes = new Map<string, { deviceId: string; sessionId: string; deviceName: string }>([
    ['peer-b::moved-to-c', { deviceId: 'peer-c', sessionId: 'remote-moved-final', deviceName: 'Peer C' }],
    ['peer-b::moved-to-self', { deviceId: 'self-host', sessionId: 'sess-local-moved-target', deviceName: 'Self Host' }],
  ]);

  let nextCreateBehavior: 'ok' | 'delivery-unknown' | 'created-not-delivered' | 'offline' | 'switch-turn' = 'ok';
  const remoteCreateInvocations: Array<{ peer: string; sessionId: string; sender: Record<string, unknown> }> = [];
  const statusLookupCalls: Array<{ peer: string; args: unknown[] }> = [];
  let remoteInvokeCount = 0;

  const isSessionBlocked = (id: string) => {
    if (id === 'sess-shared-blocked') return true;
    const groupInput = activeGroupInputs.get(id);
    return Boolean(groupInput && !hostGroupTools.readOwnerSource(id, groupInput));
  };

  const localHandoffStub = {
    send: async (params: { targetSessionId: string }) => ({
      ok: true as const,
      agentKind: 'codex' as const,
      wakeKind: 'already-active' as const,
      targetTitle: 'Local Returned Task',
      targetLastUserSendAt: null,
      targetSessionId: params.targetSessionId,
    }),
  };

  const groupTasks = createHostGroupTaskTool({
    activeInput: id => activeGroupInputs.get(id),
    provenance: id => (activeGroupInputs.has(id) ? { clientId: activeGroupInputs.get(id)!, source: { kind: 'group' as const } } as never : null),
    isActiveInputAccountScoped: id => !isSessionBlocked(id),
    isTaskCardOpener: () => false,
    handoff: () => localHandoffStub as never,
    authority: hostGroupTools,
    deviceId: () => 'self-host',
    readSource: async id => {
      const row = sqlite.prepare('SELECT title, working_dir, permission_mode, agent_kind, model, provider_id FROM sessions WHERE id = ?').get(id) as Record<string, any> | undefined;
      return row ? { title: row.title, workingDir: row.working_dir, permissionMode: row.permission_mode, agentKind: row.agent_kind, model: row.model, providerId: row.provider_id } : null;
    },
  });

  const tools = createHostToolService({
    profileDir,
    ownerId,
    owner: () => getActiveDataOwnerPushStamp(),
    current: () => true,
    deviceId: () => 'self-host',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations: { cancelPlugin: () => {}, ask: async () => true } as never,
    taskActions: {
      input: (id: string) => ({ key: activeGroupInputs.get(id) ?? `k-${id}`, ownerInput: true, boundary: 'b' }),
      getUiLocale: () => 'en',
    } as never,
    isSessionCallerBlocked: isSessionBlocked,
    groupTasks,
    groupTaskReporting: {
      activeGroupInput: id => activeGroupInputs.get(id),
      reportTaskCreated: (sessionId, clientId, task) => hostGroupTools.reportTaskCreated(sessionId, clientId, task),
      readOwnerSource: (sessionId, clientId) => hostGroupTools.readOwnerSource(sessionId, clientId),
    },
    crossDevice: {
      canUseDeviceLink: () => true,
      listDeviceDirectory: async () => ({
        devices: [
          { deviceId: 'self-host', name: 'Self Host', platform: 'linux', online: true, isSelf: true, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-b', name: 'Peer B', platform: 'darwin', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-c', name: 'Peer C', platform: 'win32', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
        ] as never,
      }),
      captureAccess: () => () => {},
      invokeTool: async (peer, channel, args, request): Promise<InvokeResultPayload> => {
        request?.preSend?.();
        remoteInvokeCount += 1;
        if (channel === 'local-db:sessions:get-many') {
          statusLookupCalls.push({ peer, args });
          const req = args[0] as { projection?: string; ids?: string[] };
          assert.equal(req.projection, SESSION_STATUS_PROJECTION);
          assert.equal(req.ids?.length, 1);
          const id = req.ids![0]!;
          const key = `${peer}::${id}`;
          if (remoteOrdinaryTasks.has(key)) {
            return { ok: true, result: { sessions: [{ id, status: 'idle' }] } };
          }
          return { ok: true, result: { sessions: [] } };
        }
        if (channel === DL_SESSION_HANDOFF_CHANNEL) {
          const payload = args[0] as {
            action?: string;
            sessionId?: string;
            targetSessionId?: string;
            create?: { title?: string };
            sender?: Record<string, unknown>;
          };
          if (payload.action === 'task-action-capability') {
            return {
              ok: true,
              result: {
                taskActionVersion: 1,
                taskActionLease: 1,
                ordinaryCreateVersion: 1,
                silentDelivery: 1,
                plainRequestBody: 1,
              },
            };
          }
          if (payload.action === 'issue-task-action-lease') {
            return {
              ok: true,
              result: { ok: true, lease: { token: 'lease-p24a', expiresAt: Date.now() + 60_000 } },
            };
          }
          const targetId = payload.targetSessionId ?? payload.sessionId ?? '';
          if (payload.create) {
            remoteCreateInvocations.push({
              peer,
              sessionId: targetId,
              sender: payload.sender ?? {},
            });
            if (nextCreateBehavior === 'delivery-unknown') {
              request?.onRequestWritten?.();
              throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out after write');
            }
            if (nextCreateBehavior === 'created-not-delivered') {
              return { ok: true, result: { ok: false, errorCode: 'CREATED_NOT_DELIVERED', message: 'created but not delivered' } };
            }
            if (nextCreateBehavior === 'offline') {
              throw new DeviceLinkError('DEVICE_OFFLINE', 'peer offline');
            }
            if (nextCreateBehavior === 'switch-turn') {
              registerGroupTurn('sess-bot-group-a', 'turn-a-2', {
                botId: 'bot-room-a',
                mode: 'owner',
                groupId: 'room-a-next',
                groupName: 'Next Alpha Room',
                bucket: 'room-a-next',
              });
            }
            const title = payload.create.title || 'Remote Created Task';
            remoteOrdinaryTasks.set(`${peer}::${targetId}`, { title });
            return {
              ok: true,
              result: {
                ok: true,
                targetSessionId: targetId,
                agentKind: 'codex',
                wakeKind: 'created',
                targetTitle: title,
                targetLastUserSendAt: null,
              },
            };
          }
          const key = `${peer}::${targetId}`;
          const moved = movedRoutes.get(key);
          if (moved) {
            return {
              ok: true,
              result: {
                ok: false,
                errorCode: 'TASK_MOVED',
                message: 'moved',
                movedTo: moved,
              },
            };
          }
          if (remoteOrdinaryTasks.has(key)) {
            return {
              ok: true,
              result: {
                ok: true,
                agentKind: 'codex',
                wakeKind: 'already-active',
                targetTitle: remoteOrdinaryTasks.get(key)!.title,
                targetLastUserSendAt: null,
              },
            };
          }
          if (remoteBotTasks.has(key)) {
            return {
              ok: true,
              result: {
                ok: true,
                agentKind: 'codex',
                wakeKind: 'already-active',
                targetTitle: 'Remote Bot Session',
                targetLastUserSendAt: null,
              },
            };
          }
          return { ok: true, result: { ok: false, errorCode: 'NOT_FOUND', message: 'not found' } };
        }
        return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unexpected channel' } };
      },
    },
    t: key => key,
  });

  const helper = tools.providers.find(p => p.name === 'cindy_helper')!;
  const callSend = async (sessionId: string, args: Record<string, unknown>) => {
    const hostTools = helper.toHostTools!({
      agentKind: 'codex',
      workingDir: profileDir,
      sessionId,
      sessionInstanceId: `inst-${sessionId}`,
    });
    const res = await hostTools.call('send_to_session', args);
    const first = res.content[0];
    return JSON.parse(first && first.type === 'text' ? String(first.text ?? '{}') : '{}') as Record<string, any>;
  };

  const ownerRoot = ownerScopedUserDataPath();

  const peerChoices = ['peer-b', 'peer-c'] as const;
  for (let round = 0; round < 4; round++) {
    const peer = pick(rng, peerChoices);
    const silent = round % 2 === 1;
    const isBotCaller = round < 2;
    const callerSession = isBotCaller
      ? (round === 0 ? 'sess-bot-group-a' : 'sess-bot-group-b')
      : 'sess-ordinary-group';
    const bucket = isBotCaller ? (round === 0 ? 'room-a' : 'room-b') : 'room-ord';
    const cardsBefore = cardsByBucket.get(bucket)!.length;
    const idemKey = `idem-p24a-${SEED}-${round}`;
    const title = `Remote Card ${round}`;

    const first = await callSend(callerSession, {
      device: peer,
      title,
      message: `Execute remote task ${round}`,
      silent,
      idempotency_key: idemKey,
    });
    assert.equal(first.ok, true, `round=${round}: remote create must succeed, got ${JSON.stringify(first)}`);
    const qualifiedId = first.target_session_id as string;
    assert.ok(qualifiedId.startsWith(`${peer}::`), `round=${round}: target_session_id must be qualified with ${peer}`);
    const rawId = qualifiedId.slice(`${peer}::`.length);

    const cardsAfterFirst = cardsByBucket.get(bucket)!;
    assert.equal(cardsAfterFirst.length, cardsBefore + 1, `round=${round}: remote create must report exactly one group task card`);
    const card = cardsAfterFirst[cardsAfterFirst.length - 1]!;
    assert.equal(card.taskId, rawId);
    assert.equal(card.deviceId, peer);
    assert.equal(card.title, title);
    assert.equal(card.resumed, undefined);
    assert.equal(card.silent, silent ? true : undefined);

    const retry = await callSend(callerSession, {
      device: peer,
      title,
      message: `Execute remote task ${round}`,
      silent,
      idempotency_key: idemKey,
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.target_session_id, qualifiedId);
    assert.equal(cardsByBucket.get(bucket)!.length, cardsBefore + 1, `round=${round}: idempotent retry must not duplicate group card`);

    if (isBotCaller) {
      const botId = round === 0 ? 'bot-room-a' : 'bot-room-b';
      const otherBotId = round === 0 ? 'bot-room-b' : 'bot-room-a';
      const records = await readTaskResponsibilities(ownerRoot, botId);
      assert.deepEqual(
        { responsible: records[qualifiedId]?.responsible, created: records[qualifiedId]?.created },
        { responsible: true, created: true },
        `round=${round}: companion bot ${botId} must record remote task responsibility for ${qualifiedId}`,
      );
      const otherRecords = await readTaskResponsibilities(ownerRoot, otherBotId);
      assert.equal(otherRecords[qualifiedId], undefined, `round=${round}: other companion ${otherBotId} must not inherit responsibility`);
    } else {
      const lastCreate = remoteCreateInvocations[remoteCreateInvocations.length - 1]!;
      assert.equal(lastCreate.sender.groupId, 'room-ord', 'ordinary group task remote handoff must propagate live groupId');
      assert.equal(lastCreate.sender.groupName, 'Ordinary Room', 'ordinary group task remote handoff must propagate live groupName');
    }
  }

  const cardsBeforeResume = cardsByBucket.get('room-a')!.length;
  const resumeOrdinary = await callSend('sess-bot-group-a', {
    target_session_id: 'peer-b::remote-ord-1',
    message: 'Follow up on ordinary remote task',
  });
  assert.equal(resumeOrdinary.ok, true);
  assert.equal(cardsByBucket.get('room-a')!.length, cardsBeforeResume + 1, 'resuming remote ordinary task must report resumed group card');
  assert.deepEqual(cardsByBucket.get('room-a')![cardsBeforeResume], {
    taskId: 'remote-ord-1',
    deviceId: 'peer-b',
    title: 'Remote Ordinary One',
    resumed: true,
  });

  const cardsBeforeBotResume = cardsByBucket.get('room-a')!.length;
  const resumeBot = await callSend('sess-bot-group-a', {
    target_session_id: 'peer-b::remote-bot-1',
    message: 'Talk to remote companion bot',
  });
  assert.equal(resumeBot.ok, true);
  assert.equal(cardsByBucket.get('room-a')!.length, cardsBeforeBotResume, 'messaging remote companion bot must NOT report an ordinary task card');

  const cardsBeforeMovedRemote = cardsByBucket.get('room-a')!.length;
  const movedRemote = await callSend('sess-bot-group-a', {
    target_session_id: 'peer-b::moved-to-c',
    message: 'Follow task moved to peer-c',
  });
  assert.equal(movedRemote.ok, true);
  assert.equal(cardsByBucket.get('room-a')!.length, cardsBeforeMovedRemote + 1, 'TASK_MOVED to peer-c must report final moved target card');
  assert.deepEqual(cardsByBucket.get('room-a')![cardsBeforeMovedRemote], {
    taskId: 'remote-moved-final',
    deviceId: 'peer-c',
    title: 'Moved Remote Task',
    resumed: true,
  });

  const cardsBeforeMovedSelf = cardsByBucket.get('room-a')!.length;
  const movedSelf = await callSend('sess-bot-group-a', {
    target_session_id: 'peer-b::moved-to-self',
    message: 'Follow task moved back to self host',
  });
  assert.equal(movedSelf.ok, true);
  assert.equal(cardsByBucket.get('room-a')!.length, cardsBeforeMovedSelf + 1, 'TASK_MOVED back to self must report exactly one local resumed card with zero duplicates');
  assert.deepEqual(cardsByBucket.get('room-a')![cardsBeforeMovedSelf], {
    taskId: 'sess-local-moved-target',
    deviceId: null,
    title: 'Local Returned Task',
    resumed: true,
  });

  for (const failureMode of ['delivery-unknown', 'created-not-delivered', 'offline'] as const) {
    nextCreateBehavior = failureMode;
    const beforeCards = cardsByBucket.get('room-b')!.length;
    const beforeResp = Object.keys(await readTaskResponsibilities(ownerRoot, 'bot-room-b')).length;
    const failed = await callSend('sess-bot-group-b', {
      device: 'peer-b',
      title: `Failed ${failureMode}`,
      message: `Should not record card or responsibility (${failureMode})`,
      idempotency_key: `fail-${failureMode}`,
    });
    assert.equal(failed.ok, false, `failureMode=${failureMode}: must return ok=false`);
    assert.equal(cardsByBucket.get('room-b')!.length, beforeCards, `failureMode=${failureMode}: must not report group card`);
    assert.equal(Object.keys(await readTaskResponsibilities(ownerRoot, 'bot-room-b')).length, beforeResp, `failureMode=${failureMode}: must not record responsibility`);
  }

  nextCreateBehavior = 'ok';
  const invokeBeforeBlocked = remoteInvokeCount;
  for (const blockedCaller of ['sess-non-owner-group', 'sess-shared-blocked'] as const) {
    const denied = await callSend(blockedCaller, {
      device: 'peer-b',
      title: 'Blocked Remote Create',
      message: 'Unauthorized dispatch',
      idempotency_key: `blocked-${blockedCaller}`,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.errorCode, 'PERMISSION_DENIED');
  }
  assert.equal(remoteInvokeCount, invokeBeforeBlocked, 'blocked/non-owner callers must make zero remote calls');
  assert.equal(cardsByBucket.get('room-chat')!.length, 0, 'non-owner chat group must receive zero cards');

  nextCreateBehavior = 'switch-turn';
  const beforeSwitchTurnCards = cardsByBucket.get('room-a')!.length;
  const switchedTurnRes = await callSend('sess-bot-group-a', {
    device: 'peer-b',
    title: 'Mid-flight Turn Changed',
    message: 'Turn changes before completion',
    idempotency_key: 'mid-flight-turn-change',
  });
  assert.equal(switchedTurnRes.ok, true, `mid-flight valid turn replacement should still return ok: ${JSON.stringify(switchedTurnRes)}`);
  assert.equal(cardsByBucket.get('room-a')!.length, beforeSwitchTurnCards, 'mid-flight group turn replacement must not leak a card into stale turn');
  assert.equal(cardsByBucket.get('room-a-next')?.length ?? 0, 0, 'mid-flight group turn replacement must not leak a card into replacement room');
  nextCreateBehavior = 'ok';

  const relay = await startClassicDeviceLinkRelay({ devices: ['host-a', 'peer-b'] } as never);
  const hub = createEventHub();
  const boundedSettings = createDeviceLinkSettingsStore({
    getUserDataDir: () => profileDir,
    ...createAvailabilityPolicy(async () => {}),
    preserveUnreadable: false,
  });
  await boundedSettings.writeDeviceLinkSetting('remoteControlEnabled', true);
  const hostLink = createHostDeviceLink({
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    canRegister: () => true,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host-a',
    version: '0.1.198',
    subscribe: hub.subscribe,
    invoke: async () => ({ status: 200, body: {} }),
    send: async () => ({}),
    setExtraDirs: async () => [],
    captureNewInput: async () => ({ ok: true }) as never,
    assertRemoteInputControlBoundary: async () => {},
    hasPendingInteraction: () => false,
    sessionInTurn: () => false,
    isSessionClaimed: async () => false,
    listAccountDeviceViews: async () => ({
      devices: [
        { deviceId: 'host-a', name: 'Host A', platform: 'linux', online: true, isSelf: true, appVersion: '0.1.198', protocolVersion: PROTOCOL_VERSION, capabilities: [] },
        { deviceId: 'peer-b', name: 'Peer B', platform: 'darwin', online: true, isSelf: false, appVersion: '0.1.198', protocolVersion: PROTOCOL_VERSION, capabilities: [] },
      ],
    }),
  } as never);
  let peerWireCalls = 0;
  const peerClient = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-peer-b',
    getHello: () => ({
      deviceName: 'Peer B',
      platform: 'darwin',
      appVersion: '0.1.198',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  peerClient.onFrame(frame => {
    if (frame.kind === 'link-open' && frame.src && frame.id) {
      peerClient.sendLinkAccept(frame.src, frame.id, {
        appVersion: '0.1.198',
        allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
    } else if (frame.kind === 'invoke' && frame.src && frame.id) {
      peerWireCalls += 1;
      const payload = frame.payload as InvokePayload;
      const req = payload.args[0] as { ids?: string[] } | undefined;
      peerClient.sendInvokeResult(frame.src, frame.id, {
        ok: true,
        result: { sessions: [{ id: req?.ids?.[0] ?? '', status: 'idle' }] },
      });
    }
  });
  peerClient.start();
  t.after(async () => {
    tools.close();
    peerClient.stop();
    await hostLink.stop();
    await relay.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  await waitFor(() => hostLink.state().status === 'online' && peerClient.getStatus() === 'online', 8_000, 'bounded status lookup peers online');

  const validLookup = await hostLink.invokeSameAccountTool('peer-b', 'local-db:sessions:get-many', [
    { projection: SESSION_STATUS_PROJECTION, ids: ['task-single-1'] },
  ]);
  assert.equal(validLookup.ok, true, `bounded single-id sidebar-status lookup must be allowed, got ${JSON.stringify(validLookup)}`);
  assert.equal(peerWireCalls, 1);

  const wireBeforeForbidden = peerWireCalls;
  const forbiddenPayloads: unknown[][] = [
    [{ projection: SESSION_STATUS_PROJECTION, ids: ['task-1', 'task-2'] }],
    [{ projection: 'full', ids: ['task-1'] }],
    [{ ids: ['task-1'] }],
    [{ projection: SESSION_STATUS_PROJECTION, ids: ['task-1'], extra: true }],
    [{ projection: SESSION_STATUS_PROJECTION, ids: [] }],
    [{ projection: SESSION_STATUS_PROJECTION, ids: ['peer::qualified'] }],
    [{ projection: SESSION_STATUS_PROJECTION, ids: ['task-1'] }, 'extra-arg'],
  ];
  for (const args of forbiddenPayloads) {
    const rejected = await hostLink.invokeSameAccountTool('peer-b', 'local-db:sessions:get-many', args);
    assert.equal(rejected.ok, false, `over-broad local-db:sessions:get-many payload must be rejected: ${JSON.stringify(args)}`);
    assert.equal(rejected.error?.code, 'CHANNEL_NOT_ALLOWED');
  }
  assert.equal(peerWireCalls, wireBeforeForbidden, 'rejected status lookup variants must send zero wire frames');
});

test('P2-4b property(seed=202612253): Host safe degradation contracts for remoteControlEnabled=false and delegatedToDaemon=true fail closed without auto-enabling remote control or breaking local tools', async t => {
  const SEED = 202612253;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-v31-p24b-'));
  const ownerId = 'owner-v31-p24b';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openTestSqlite(ownerId, ':memory:');
  const now = Date.now();
  sqlite.prepare(
    'INSERT INTO sessions(id,title,status,source,agent_kind,model,working_dir,permission_mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run('caller-local', 'Local Caller', 'active', 'desktop', 'codex', 'gpt-5.4', profileDir, 'ask', now, now);

  const settingsStore = createDeviceLinkSettingsStore({
    getUserDataDir: () => profileDir,
    ...createAvailabilityPolicy(async () => {}),
    preserveUnreadable: false,
  });
  await settingsStore.writeDeviceLinkSetting('remoteControlEnabled', false);

  const relay = await startClassicDeviceLinkRelay({ devices: ['host-deg', 'peer-deg'] } as never);
  const hub = createEventHub();
  let peerFramesReceived = 0;
  const peerClient = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-peer-deg',
    getHello: () => ({
      deviceName: 'Peer Deg',
      platform: 'darwin',
      appVersion: '0.1.198',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  peerClient.onFrame(frame => {
    if (frame.kind === 'link-open' && frame.src && frame.id) {
      peerFramesReceived += 1;
      peerClient.sendLinkAccept(frame.src, frame.id, {
        appVersion: '0.1.198',
        allowlistHash: 'fixture',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
    } else if (frame.kind === 'invoke' && frame.src && frame.id) {
      peerFramesReceived += 1;
      peerClient.sendInvokeResult(frame.src, frame.id, { ok: true, result: { ok: true } });
    }
  });
  peerClient.start();

  const hostLink = createHostDeviceLink({
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    canRegister: () => true,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host-deg',
    version: '0.1.198',
    subscribe: hub.subscribe,
    invoke: async () => ({ status: 200, body: {} }),
    send: async () => ({}),
    setExtraDirs: async () => [],
    captureNewInput: async () => ({ ok: true }) as never,
    assertRemoteInputControlBoundary: async () => {},
    hasPendingInteraction: () => false,
    sessionInTurn: () => false,
    isSessionClaimed: async () => false,
    listAccountDeviceViews: async () => ({
      devices: [
        { deviceId: 'host-deg', name: 'Host Deg', platform: 'linux', online: true, isSelf: true, appVersion: '0.1.198', protocolVersion: PROTOCOL_VERSION, capabilities: [] },
        { deviceId: 'peer-deg', name: 'Peer Deg', platform: 'darwin', online: true, isSelf: false, appVersion: '0.1.198', protocolVersion: PROTOCOL_VERSION, capabilities: [] },
      ],
    }),
  } as never);

  let localToolCalls = 0;
  const tools = createHostToolService({
    profileDir,
    ownerId,
    owner: () => getActiveDataOwnerPushStamp(),
    current: () => true,
    deviceId: () => 'host-deg',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations: { cancelPlugin: () => {}, ask: async () => true } as never,
    taskActions: {
      input: () => ({ key: 'k-local', ownerInput: true, boundary: 'b' }),
      getUiLocale: () => 'en',
    } as never,
    groupTasks: async () => {
      localToolCalls += 1;
      return {
        ok: true as const,
        targetSessionId: 'local-ok',
        agentKind: 'codex' as const,
        wakeKind: 'already-active' as const,
        targetTitle: 'Local OK',
        targetLastUserSendAt: null,
      };
    },
    crossDevice: {
      canUseDeviceLink: () => hostLink.canUseAccountDeviceDirectory(),
      listDeviceDirectory: () => hostLink.listAccountDeviceDirectory(),
      captureAccess: () => () => {},
      invokeScheduleRead: (peer, channel, args, opts) => hostLink.invokeSameAccountScheduleRead(peer, channel, args, opts),
      invokeScheduleCall: (peer, channel, args, opts) => hostLink.invokeSameAccountScheduleCall(peer, channel, args, opts),
      invokeTool: (peer, channel, args, opts) => hostLink.invokeSameAccountTool(peer, channel, args, opts),
    },
    t: key => key,
  });

  t.after(async () => {
    tools.close();
    peerClient.stop();
    await hostLink.stop();
    await relay.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  await waitFor(() => peerClient.getStatus() === 'online', 8_000, 'peer-deg online');

  const channels = [
    { kind: 'schedule-read', channel: 'maker:schedule:list', args: [{}] },
    { kind: 'schedule-run-now', channel: 'maker:schedule:run-now', args: ['sched-1'] },
    { kind: 'tool-handoff', channel: DL_SESSION_HANDOFF_CHANNEL, args: [{ targetSessionId: 's1', message: 'hi' }] },
  ] as const;

  assert.equal(hostLink.canUseAccountDeviceDirectory(), false, 'remoteControlEnabled=false must report outbound directory unavailable');
  await assert.rejects(
    () => hostLink.listAccountDeviceDirectory(),
    (err: unknown) => err instanceof DeviceLinkError && err.code === 'REMOTE_DISABLED',
  );
  for (let i = 0; i < 6; i++) {
    const sample = pick(rng, channels);
    const call = sample.kind === 'schedule-read'
      ? () => hostLink.invokeSameAccountScheduleRead('peer-deg', sample.channel, [...sample.args])
      : sample.kind === 'schedule-run-now'
        ? () => hostLink.invokeSameAccountScheduleCall('peer-deg', sample.channel, [...sample.args])
        : () => hostLink.invokeSameAccountTool('peer-deg', sample.channel, [...sample.args]);
    await assert.rejects(call, (err: unknown) => err instanceof DeviceLinkError && err.code === 'REMOTE_DISABLED');
  }
  assert.equal(settingsStore.readDeviceLinkSettings().remoteControlEnabled, false, 'Host must NEVER auto-enable remoteControlEnabled');
  assert.equal(peerFramesReceived, 0, 'remoteControlEnabled=false must transmit zero outbound wire frames');

  const helper = tools.providers.find(p => p.name === 'cindy_helper')!;
  const localHelper = helper.toHostTools!({
    agentKind: 'codex',
    workingDir: profileDir,
    sessionId: 'caller-local',
    sessionInstanceId: 'inst-caller-local',
  });
  const localSendWhileDisabled = JSON.parse((
    (await localHelper.call('send_to_session', { target_session_id: 'local-ok', message: 'local ping' })).content[0] as { text: string }
  ).text) as Record<string, any>;
  assert.equal(localSendWhileDisabled.ok, true, `local tools must keep working when remoteControlEnabled=false: ${JSON.stringify(localSendWhileDisabled)}`);
  assert.equal(localToolCalls, 1);

  await settingsStore.writeDeviceLinkSetting('remoteControlEnabled', true);
  await waitFor(() => hostLink.state().status === 'online' && hostLink.canUseAccountDeviceDirectory(), 8_000, 'hostLink online after enabling remote control');

  hostLink.setDelegatedToDaemon(true);
  assert.equal(hostLink.canUseAccountDeviceDirectory(), false, 'delegatedToDaemon=true must report direct outbound directory unavailable');
  await assert.rejects(
    () => hostLink.listAccountDeviceDirectory(),
    (err: unknown) => (err as { code?: string })?.code === 'PRECONDITION_FAILED',
  );
  for (let i = 0; i < 6; i++) {
    const sample = pick(rng, channels);
    const call = sample.kind === 'schedule-read'
      ? () => hostLink.invokeSameAccountScheduleRead('peer-deg', sample.channel, [...sample.args])
      : sample.kind === 'schedule-run-now'
        ? () => hostLink.invokeSameAccountScheduleCall('peer-deg', sample.channel, [...sample.args])
        : () => hostLink.invokeSameAccountTool('peer-deg', sample.channel, [...sample.args]);
    await assert.rejects(call, (err: unknown) => err instanceof DeviceLinkError && err.code === 'NOT_CONNECTED');
  }
  assert.equal(peerFramesReceived, 0, 'delegatedToDaemon=true must transmit zero direct Host wire frames');

  const localSendWhileDelegated = JSON.parse((
    (await localHelper.call('send_to_session', { target_session_id: 'local-ok', message: 'local ping delegated' })).content[0] as { text: string }
  ).text) as Record<string, any>;
  assert.equal(localSendWhileDelegated.ok, true, 'local tools must keep working when delegatedToDaemon=true');
  assert.equal(localToolCalls, 2);

  hostLink.setDelegatedToDaemon(false);
  await waitFor(() => hostLink.state().status === 'online' && hostLink.canUseAccountDeviceDirectory(), 8_000, 'hostLink recovers after leaving delegatedToDaemon');
});

test('V31-1 property(seed=202612254): Host withReplyAccessPrompt preserves prompt on every failure without consuming dedup, emits on first qualifying success, deduplicates subsequent successes per (session, device), isolates peers/sessions, and performs zero auto-retries', async t => {
  const SEED = 202612254;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-v31-reply-prompt-'));
  const ownerId = 'owner-v31-reply-prompt';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openTestSqlite(ownerId, ':memory:');

  const now = Date.now();
  for (const sid of ['caller-s1', 'caller-s2']) {
    sqlite.prepare(
      'INSERT INTO sessions(id,title,status,source,agent_kind,model,working_dir,permission_mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ).run(sid, `Caller ${sid}`, 'active', 'desktop', 'codex', 'gpt-5.4', profileDir, 'ask', now, now);
  }

  type PlannedOutcome =
    | 'legacy-reject-no-lease'
    | 'delivery-unknown'
    | 'created-not-delivered'
    | 'target-not-found'
    | 'success';
  const inboundBlocks = new Map<string, 'remote-control' | 'controller-revoked' | null>([
    ['peer-revoked-a', 'controller-revoked'],
    ['peer-off-b', 'remote-control'],
    ['peer-clean-c', null],
  ]);
  let plannedOutcome: PlannedOutcome = 'success';
  let dispatchWireInvokes = 0;

  const tools = createHostToolService({
    profileDir,
    ownerId,
    owner: () => getActiveDataOwnerPushStamp(),
    current: () => true,
    deviceId: () => 'host-self',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations: { cancelPlugin: () => {}, ask: async () => true } as never,
    taskActions: {
      input: (id: string) => ({ key: `k-${id}`, ownerInput: true, boundary: 'b' }),
      getUiLocale: () => 'en',
    } as never,
    crossDevice: {
      canUseDeviceLink: () => true,
      listDeviceDirectory: async () => ({
        devices: [
          { deviceId: 'host-self', name: 'Host Self', platform: 'linux', online: true, isSelf: true, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-revoked-a', name: 'Peer Revoked A', platform: 'darwin', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-off-b', name: 'Peer Off B', platform: 'win32', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-clean-c', name: 'Peer Clean C', platform: 'darwin', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
        ] as never,
      }),
      captureAccess: () => () => {},
      inboundAccessBlock: peer => inboundBlocks.get(peer) ?? null,
      invokeTool: async (_peer, channel, args, request): Promise<InvokeResultPayload> => {
        if (channel !== DL_SESSION_HANDOFF_CHANNEL) {
          return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unexpected' } };
        }
        const payload = args[0] as { action?: string; sessionId?: string; create?: { title?: string } };
        if (payload.action === 'task-action-capability') {
          return {
            ok: true,
            result: {
              taskActionVersion: 1,
              ordinaryCreateVersion: 1,
              plainRequestBody: 1,
              ...(plannedOutcome === 'legacy-reject-no-lease' ? {} : { taskActionLease: 1 }),
            },
          };
        }
        if (payload.action === 'issue-task-action-lease') {
          return { ok: true, result: { ok: true, lease: { token: 'lease-rp', expiresAt: Date.now() + 60_000 } } };
        }
        dispatchWireInvokes += 1;
        if (plannedOutcome === 'delivery-unknown') {
          request?.onRequestWritten?.();
          throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out in flight');
        }
        if (plannedOutcome === 'created-not-delivered') {
          return { ok: true, result: { ok: false, errorCode: 'CREATED_NOT_DELIVERED', message: 'created not delivered' } };
        }
        if (plannedOutcome === 'target-not-found') {
          return { ok: true, result: { ok: false, errorCode: 'NOT_FOUND', message: 'missing target' } };
        }
        if (payload.create) {
          return {
            ok: true,
            result: {
              ok: true,
              targetSessionId: payload.sessionId,
              agentKind: 'codex',
              wakeKind: 'created',
              targetTitle: payload.create.title || 'Created',
              targetLastUserSendAt: null,
            },
          };
        }
        return {
          ok: true,
          result: {
            ok: true,
            agentKind: 'codex',
            wakeKind: 'queued',
            targetTitle: 'Existing Target',
            targetLastUserSendAt: null,
          },
        };
      },
    },
    t: key => key,
  });

  t.after(() => {
    tools.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const helper = tools.providers.find(p => p.name === 'cindy_helper')!;
  const callSend = async (sessionId: string, args: Record<string, unknown>) => {
    const bound = helper.toHostTools!({
      agentKind: 'codex',
      workingDir: profileDir,
      sessionId,
      sessionInstanceId: `inst-${sessionId}`,
    });
    const res = await bound.call('send_to_session', args);
    const first = res.content[0];
    return JSON.parse(first && first.type === 'text' ? String(first.text ?? '{}') : '{}') as Record<string, any>;
  };

  const readPromptFlag = (res: Record<string, any>) =>
    Boolean(res.reply_access_prompt ?? res.replyAccessPrompt ?? res.data?.reply_access_prompt ?? res.data?.replyAccessPrompt);
  const readReplyAccess = (res: Record<string, any>) =>
    res.reply_access ?? res.replyAccess ?? res.data?.reply_access ?? res.data?.replyAccess;

  const failureModes: PlannedOutcome[] = ['legacy-reject-no-lease', 'delivery-unknown', 'created-not-delivered', 'target-not-found'];
  const blockedPairs: Array<{ caller: string; peer: string; expectedReplyAccess: string }> = [
    { caller: 'caller-s1', peer: 'peer-revoked-a', expectedReplyAccess: 'controller_revoked' },
    { caller: 'caller-s1', peer: 'peer-off-b', expectedReplyAccess: 'remote_control_off' },
    { caller: 'caller-s2', peer: 'peer-revoked-a', expectedReplyAccess: 'controller_revoked' },
  ];

  for (let pIdx = 0; pIdx < blockedPairs.length; pIdx++) {
    const pair = blockedPairs[pIdx]!;
    const plannedFailures: PlannedOutcome[] = [
      'legacy-reject-no-lease',
      'legacy-reject-no-lease',
      'delivery-unknown',
      pick(rng, failureModes),
    ];
    for (let f = 0; f < plannedFailures.length; f++) {
      const failMode = plannedFailures[f]!;
      plannedOutcome = failMode;
      const isCreate = failMode === 'created-not-delivered' || (failMode !== 'target-not-found' && rng() < 0.5);
      const invokesBefore = dispatchWireInvokes;
      const res = await callSend(
        pair.caller,
        isCreate
          ? { device: pair.peer, title: `Fail ${pIdx}-${f}`, message: `fail msg ${f}`, idempotency_key: `rp-fail-${SEED}-${pIdx}-${f}` }
          : { target_session_id: `${pair.peer}::existing-1`, message: `fail existing ${f}` },
      );
      assert.equal(res.ok, false, `pair=${pair.caller}->${pair.peer} f=${f} mode=${failMode}: expected failure`);
      const expectedInvokesDelta = failMode === 'legacy-reject-no-lease' ? 0 : 1;
      assert.equal(
        dispatchWireInvokes - invokesBefore,
        expectedInvokesDelta,
        `pair=${pair.caller}->${pair.peer} f=${f} mode=${failMode}: must perform ZERO automatic retries`,
      );
      if (failMode === 'legacy-reject-no-lease') {
        assert.equal(
          readReplyAccess(res),
          pair.expectedReplyAccess,
          `pair=${pair.caller}->${pair.peer} f=${f}: legacy rejection must carry reply_access: ${JSON.stringify(res)}`,
        );
        assert.equal(
          readPromptFlag(res),
          true,
          `pair=${pair.caller}->${pair.peer} f=${f}: repeated legacy failure must keep emitting reply_access_prompt without consuming dedup: ${JSON.stringify(res)}`,
        );
      } else {
        assert.equal(
          readPromptFlag(res),
          false,
          `pair=${pair.caller}->${pair.peer} f=${f} mode=${failMode}: error without replyAccess must not fabricate reply_access_prompt`,
        );
      }
    }

    plannedOutcome = 'success';
    const firstSuccessCreate = pIdx % 2 === 0;
    const ok1 = await callSend(
      pair.caller,
      firstSuccessCreate
        ? { device: pair.peer, title: `Success1 ${pIdx}`, message: 'first qualifying success', idempotency_key: `rp-ok1-${SEED}-${pIdx}` }
        : { target_session_id: `${pair.peer}::existing-1`, message: 'first qualifying success' },
    );
    assert.equal(ok1.ok, true, `pair=${pair.caller}->${pair.peer}: first qualifying success must succeed: ${JSON.stringify(ok1)}`);
    assert.equal(
      readPromptFlag(ok1),
      true,
      `pair=${pair.caller}->${pair.peer}: first qualifying success AFTER prior failures must still emit reply_access_prompt: ${JSON.stringify(ok1)}`,
    );

    const ok2 = await callSend(
      pair.caller,
      { target_session_id: `${pair.peer}::existing-1`, message: 'second success should dedup' },
    );
    assert.equal(ok2.ok, true);
    assert.equal(readReplyAccess(ok2), pair.expectedReplyAccess);
    assert.equal(
      readPromptFlag(ok2),
      false,
      `pair=${pair.caller}->${pair.peer}: subsequent success must deduplicate reply_access_prompt: ${JSON.stringify(ok2)}`,
    );

    plannedOutcome = 'legacy-reject-no-lease';
    const failAfterSuccess = await callSend(
      pair.caller,
      { target_session_id: `${pair.peer}::existing-1`, message: 'legacy failure after prior success still prompts' },
    );
    assert.equal(failAfterSuccess.ok, false);
    assert.equal(
      readPromptFlag(failAfterSuccess),
      true,
      `pair=${pair.caller}->${pair.peer}: legacy failure after prior success must still emit reply_access_prompt: ${JSON.stringify(failAfterSuccess)}`,
    );
  }

  plannedOutcome = 'target-not-found';
  const cleanFail = await callSend('caller-s1', { target_session_id: 'peer-clean-c::existing-1', message: 'clean peer fail' });
  assert.equal(cleanFail.ok, false);
  assert.equal(readPromptFlag(cleanFail), false, 'failure without replyAccess must not emit reply_access_prompt');
  plannedOutcome = 'success';
  const cleanOk = await callSend('caller-s1', { target_session_id: 'peer-clean-c::existing-1', message: 'clean peer ok' });
  assert.equal(cleanOk.ok, true);
  assert.equal(readPromptFlag(cleanOk), false, 'success without replyAccess must not emit reply_access_prompt');
});

test('P2-3 behavioral property(seed=202612255): Host avatar refresh covers warm/cold cache, instant/failed/delayed cloud sync, early/late subscribers, consecutive uploads & clear, zero duplicate push, stale cloud non-overwrite, and both Host 80,000-char boundaries', async t => {
  const SEED = 202612255;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-v31-p23-'));
  const ownerId = 'owner-v31-p23';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openTestSqlite(ownerId, ':memory:');

  const makePngBase64 = (targetBase64Len: number, seedByte: number): string => {
    const targetBytes = Math.max(64, Math.floor((targetBase64Len / 4) * 3));
    const header = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
    ]);
    const end = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
    const padLen = Math.max(0, targetBytes - header.length - end.length - 12);
    const chunkLen = Buffer.alloc(4);
    chunkLen.writeUInt32BE(padLen, 0);
    const chunkType = Buffer.from('tEXt');
    const chunkBody = Buffer.alloc(padLen, (seedByte & 0x3f) + 0x20);
    const chunkCrc = Buffer.alloc(4, 0);
    return Buffer.concat([header, chunkLen, chunkType, chunkBody, chunkCrc, end]).toString('base64');
  };

  sqlite.prepare(
    "INSERT INTO sessions(id, source, title, status, agent_kind, model, provider_id, working_dir, created_at, updated_at) VALUES ('sess-p23b', 'bot', 'Bot P23B', 'active', 'cc', 'claude-sonnet-4-6', 'anthropic', ?, 100, 100)",
  ).run(profileDir);
  sqlite.prepare(
    "INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, hidden_at, current_version, canonical_session_id, created_at, updated_at) VALUES ('bot-p23b', 'Bot P23B', 'desc', '🤖', 'violet', 'active', NULL, 1, 'sess-p23b', 100, 100)",
  ).run();
  sqlite.prepare(
    "INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at) VALUES ('ver-p23b', 'bot-p23b', 1, '', '{}', 100)",
  ).run();
  sqlite.prepare(
    "INSERT INTO bot_session_links(id, bot_id, session_id, profile_version, role, archived_at, created_at) VALUES ('link-p23b', 'bot-p23b', 'sess-p23b', 1, 'canonical', NULL, 100)",
  ).run();

  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop', 'mobile-early', 'mobile-late'] } as never);
  const hub = createEventHub();

  let cloudSyncMode: 'none' | 'instant-sync' | 'sync-fail' | 'delayed-stale' = 'none';
  let cloudAvatarValue = 'https://stale.example.invalid/cloud-v0.png';
  let cloudSyncAttempts = 0;
  let cloudSyncFailures = 0;
  const delayedCloud: { resolve: (() => void) | null; started: (() => void) | null } = {
    resolve: null,
    started: null,
  };

  const settingsService = createHostCompanionSettingsService({
    profileDir,
    readEffectiveBotModelChain: async () => [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'medium', fastMode: false }],
    validateTaskModel: async () => true,
    onChanged: botId => {
      hub.publish({
        type: 'plugin_push',
        channel: MAKER_PUSH.BOT_PROFILE_CHANGED,
        payload: { botId, change: 'updated' },
        ownerStamp: getActiveDataOwnerPushStamp(),
      });
      if (cloudSyncMode === 'instant-sync') {
        cloudSyncAttempts += 1;
        const row = sqlite.prepare("SELECT avatar FROM bot_profiles WHERE id = ?").get(botId) as { avatar: string } | undefined;
        cloudAvatarValue = row?.avatar || '';
      } else if (cloudSyncMode === 'sync-fail') {
        cloudSyncAttempts += 1;
        cloudSyncFailures += 1;
      }
    },
    isBotVisible: async id => id === 'bot-p23b',
    isTurnRunning: () => false,
    isProfileHeld: () => false,
    defaultModelChain: async () => [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'medium', fastMode: false }],
    setDefaultModelChain: async chain => chain,
    closeSession: async () => {},
    onProjectAliasesChanged: () => {},
    log: { warn: () => {}, info: () => {} },
  });

  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request: (async (route: string) => {
      if (route === '/me') return { actor: { id: 'human-p23b' }, deviceId: 'host', capabilities: { companionHome: true } };
      if (cloudSyncMode === 'delayed-stale') {
        const snapshotAvatar = cloudAvatarValue;
        delayedCloud.started?.();
        await new Promise<void>(resolve => { delayedCloud.resolve = resolve; });
        return [{ id: 'actor-p23b', kind: 'bot', externalId: 'bot-p23b', name: 'Bot P23B', avatar: snapshotAvatar, homeDeviceId: 'host', homeStatus: 'active' }];
      }
      return [{ id: 'actor-p23b', kind: 'bot', externalId: 'bot-p23b', name: 'Bot P23B', avatar: cloudAvatarValue, homeDeviceId: 'host', homeStatus: 'active' }];
    }) as never,
    settings: {
      read: (botId, assertAccess) => settingsService.readRemoteSettingsSource(botId, assertAccess),
      update: (input, version, assertAccess) => settingsService.updateProfile(input, version, assertAccess),
      avatar: (botId, bytes, version, expectedAvatar, assertAccess) =>
        settingsService.setAvatar(botId, bytes, version, expectedAvatar, assertAccess),
    },
  });

  const hostLink = createHostDeviceLink({
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    canRegister: () => true,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    version: '0.1.198',
    subscribe: hub.subscribe,
    companionEntry: entry,
    companionSettings: {
      isBotVisible: async (id: string) => id === 'bot-p23b',
      ops: settingsService.toBotSettingsOps(),
    },
    invoke: async () => ({ status: 200, body: {} }),
    createWebSocket: (target: string, headers: Record<string, string>) => new WebSocket(target, { headers }) as never,
  } as never);

  const makeController = (name: string, platform: 'win32' | 'ios') => {
    const client = new DeviceLinkClient({
      getWsUrl: () => relay.url,
      getToken: async () => `synthetic-${name}`,
      getHello: () => ({ deviceName: name, platform, appVersion: '0.1.198', remoteControlEnabled: false, busy: false }),
      createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
    });
    const pushes: Array<Record<string, unknown>> = [];
    client.onFrame(env => {
      if (env.kind === 'push' && env.payload && typeof env.payload === 'object') {
        const p = env.payload as { channel?: unknown; payload?: unknown };
        if (p.channel === REMOTE_RESOURCE_CHANGED_CHANNEL && p.payload && typeof p.payload === 'object') {
          pushes.push(p.payload as Record<string, unknown>);
        }
      }
    });
    return { client, pushes };
  };

  const desktop = makeController('desktop', 'win32');
  const mobileEarly = makeController('mobile-early', 'ios');
  const mobileLate = makeController('mobile-late', 'ios');

  t.after(async () => {
    delayedCloud.resolve?.();
    desktop.client.stop();
    mobileEarly.client.stop();
    mobileLate.client.stop();
    await hostLink.stop();
    await relay.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  await hostLink.setEnabled(true);
  desktop.client.start();
  mobileEarly.client.start();
  await waitFor(
    () => hostLink.state().status === 'online' && desktop.client.getStatus() === 'online' && mobileEarly.client.getStatus() === 'online',
    8_000,
    'p23b early peers online',
  );
  await desktop.client.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });
  await mobileEarly.client.openLink('host', { controllerName: 'mobile-early', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });
  assert.equal((await desktop.client.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })).ok, true);
  assert.equal((await mobileEarly.client.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })).ok, true);

  const readTeammateAvatar = async (client: DeviceLinkClient): Promise<string> => {
    const res = await client.invoke('host', {
      channel: REMOTE_RESOURCE_LIST_CHANNEL,
      args: [{ client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] }, collectionId: 'teammates' }],
    }, 8_000);
    assert.equal(res.ok, true, `teammates list failed: ${JSON.stringify(res)}`);
    const items = ((res.result as { items?: Array<{ ref?: { id?: string }; display?: { avatar?: { value?: string } } }> })?.items) ?? [];
    const bot = items.find(i => i.ref?.id === 'bot-p23b');
    assert.ok(bot, 'bot-p23b must appear in teammates list');
    return String(bot.display?.avatar?.value ?? '');
  };

  const uploadViaDesktop = async (base64: string) => {
    const res = await desktop.client.invoke('host', {
      channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
        collectionId: 'teammates',
        actionId: BOT_SETTINGS_ACTION_ID,
        resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-p23b' },
        input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'profile.chooseAvatar', args: { avatarImageBase64: base64 } },
      }],
    }, 8_000);
    return res;
  };

  const uploadViaMobile = async (client: DeviceLinkClient, base64: string) => {
    const avatarPage = await client.invoke('host', {
      channel: REMOTE_RESOURCE_GET_CHANNEL,
      args: [{
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
        ref: { collectionId: 'teammates', kind: 'bot', id: 'settings:bot-p23b/avatar' },
      }],
    }, 8_000);
    assert.equal(avatarPage.ok, true, `get settings:bot-p23b/avatar failed: ${JSON.stringify(avatarPage)}`);
    const resource = avatarPage.result as RemoteResource;
    const actionId = resource.actions?.[0]?.id;
    assert.ok(actionId, 'avatar form must expose an actionId');
    return client.invoke('host', {
      channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
        collectionId: 'teammates',
        actionId,
        resourceRef: resource.ref,
        input: { avatarImageBase64: base64 },
      }],
    }, 8_000);
  };

  const clearViaDesktop = async () => desktop.client.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
      collectionId: 'teammates',
      actionId: BOT_SETTINGS_ACTION_ID,
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-p23b' },
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'profile.update', args: { patch: { avatar: '🤖' } } },
    }],
  }, 8_000);

  const scenarios: Array<{
    name: string;
    warmCacheBefore: boolean;
    cloud: 'none' | 'instant-sync' | 'sync-fail';
    action: 'desktop-upload' | 'mobile-upload' | 'clear';
  }> = [
    { name: 'cold-cache-no-cloud-desktop-upload', warmCacheBefore: false, cloud: 'none', action: 'desktop-upload' },
    { name: 'warm-cache-sync-fail-stale-cloud-mobile-upload', warmCacheBefore: true, cloud: 'sync-fail', action: 'mobile-upload' },
    { name: 'warm-cache-instant-sync-desktop-upload', warmCacheBefore: true, cloud: 'instant-sync', action: 'desktop-upload' },
    { name: 'warm-cache-no-cloud-clear-avatar', warmCacheBefore: true, cloud: 'none', action: 'clear' },
    { name: 'cold-cache-sync-fail-reupload', warmCacheBefore: false, cloud: 'sync-fail', action: 'mobile-upload' },
  ];

  const randomExtras: Array<'desktop-upload' | 'mobile-upload' | 'clear'> = ['desktop-upload', 'mobile-upload', 'clear'];
  for (let i = 0; i < 3; i++) {
    scenarios.push({
      name: `rand-${i}`,
      warmCacheBefore: rng() < 0.5,
      cloud: pick(rng, ['none', 'instant-sync', 'sync-fail'] as const),
      action: pick(rng, randomExtras),
    });
  }

  for (let idx = 0; idx < scenarios.length; idx++) {
    const sc = scenarios[idx]!;
    cloudSyncMode = sc.cloud;
    if (sc.cloud !== 'instant-sync') {
      cloudAvatarValue = `https://stale.example.invalid/stale-${idx}.png`;
    }
    if (sc.warmCacheBefore) {
      await readTeammateAvatar(mobileEarly.client);
    } else {
      entry.invalidate();
    }
    const deskPushBefore = desktop.pushes.filter(p => p.collectionId === 'teammates').length;
    const mobPushBefore = mobileEarly.pushes.filter(p => p.collectionId === 'teammates').length;

    let expectedLocalAvatar = '';
    if (sc.action === 'desktop-upload') {
      const res = await uploadViaDesktop(makePngBase64(320 + idx * 16, idx + 1));
      assert.equal(res.ok, true, `${sc.name}: desktop upload failed: ${JSON.stringify(res)}`);
      expectedLocalAvatar = String((res.result as { result?: { value?: { profile?: { avatar?: string } } } })?.result?.value?.profile?.avatar ?? '');
      assert.ok(expectedLocalAvatar.startsWith('cindy-media://'), `${sc.name}: expected cindy-media avatar, got ${expectedLocalAvatar}`);
    } else if (sc.action === 'mobile-upload') {
      const res = await uploadViaMobile(mobileEarly.client, makePngBase64(360 + idx * 16, idx + 17));
      assert.equal(res.ok, true, `${sc.name}: mobile upload failed: ${JSON.stringify(res)}`);
      const row = sqlite.prepare("SELECT avatar FROM bot_profiles WHERE id = 'bot-p23b'").get() as { avatar: string };
      expectedLocalAvatar = row.avatar;
      assert.ok(expectedLocalAvatar.startsWith('cindy-media://'), `${sc.name}: mobile upload must persist cindy-media avatar`);
    } else {
      const res = await clearViaDesktop();
      assert.equal(res.ok, true, `${sc.name}: reset avatar transport failed: ${JSON.stringify(res)}`);
      assert.equal((res.result as { result?: { ok?: boolean } })?.result?.ok, true, `${sc.name}: reset avatar op failed: ${JSON.stringify(res)}`);
      expectedLocalAvatar = '🤖';
    }

    await waitFor(
      () => desktop.pushes.filter(p => p.collectionId === 'teammates').length >= deskPushBefore + 1
        && mobileEarly.pushes.filter(p => p.collectionId === 'teammates').length >= mobPushBefore + 1,
      4_000,
      `${sc.name}: both desktop and mobile receive teammates refresh push`,
    );
    await nextTurn();
    await nextTurn();
    assert.equal(
      desktop.pushes.filter(p => p.collectionId === 'teammates').length,
      deskPushBefore + 1,
      `${sc.name}: desktop must receive exactly 1 refresh push without duplicates`,
    );
    assert.equal(
      mobileEarly.pushes.filter(p => p.collectionId === 'teammates').length,
      mobPushBefore + 1,
      `${sc.name}: mobile must receive exactly 1 refresh push without duplicates`,
    );

    const mobSeen = await readTeammateAvatar(mobileEarly.client);
    const deskSeen = await readTeammateAvatar(desktop.client);
    assert.equal(mobSeen, expectedLocalAvatar, `${sc.name}: mobile must observe latest avatar and never stale cloud value`);
    assert.equal(deskSeen, expectedLocalAvatar, `${sc.name}: desktop must observe latest avatar and never stale cloud value`);
  }

  assert.ok(cloudSyncAttempts >= 2 && cloudSyncFailures >= 2, 'must exercise both successful and failing cloud sync paths');

  cloudSyncMode = 'delayed-stale';
  cloudAvatarValue = 'https://stale.example.invalid/delayed-old.png';
  entry.invalidate();
  let delayedStarted = false;
  delayedCloud.started = () => { delayedStarted = true; };
  const inFlightList = readTeammateAvatar(mobileEarly.client).catch(() => 'aborted');
  await waitFor(() => delayedStarted, 4_000, 'delayed cloud list in flight');

  const newerUpload = await uploadViaDesktop(makePngBase64(420, 77));
  assert.equal(newerUpload.ok, true);
  const newerAvatar = String((newerUpload.result as { result?: { value?: { profile?: { avatar?: string } } } })?.result?.value?.profile?.avatar ?? '');
  assert.ok(newerAvatar.startsWith('cindy-media://'));
  delayedCloud.resolve?.();
  await inFlightList;

  cloudSyncMode = 'none';
  assert.equal(
    await readTeammateAvatar(mobileEarly.client),
    newerAvatar,
    'delayed stale cloud sync resolving after newer local avatar change must never roll back newer local avatar',
  );

  sqlite.prepare("UPDATE bot_profiles SET avatar = '' WHERE id = 'bot-p23b'").run();
  hub.publish({
    type: 'plugin_push',
    channel: MAKER_PUSH.BOT_PROFILE_CHANGED,
    payload: { botId: 'bot-p23b', change: 'updated' },
    ownerStamp: getActiveDataOwnerPushStamp(),
  });
  await nextTurn();
  assert.equal(
    await readTeammateAvatar(mobileEarly.client),
    '',
    'cleared empty local avatar must stay empty even while stale cloud actor.avatar exists',
  );

  const restoredAfterEmpty = await uploadViaDesktop(makePngBase64(420, 88));
  assert.equal(restoredAfterEmpty.ok, true);
  const restoredAvatar = String((restoredAfterEmpty.result as { result?: { value?: { profile?: { avatar?: string } } } })?.result?.value?.profile?.avatar ?? '');
  assert.ok(restoredAvatar.startsWith('cindy-media://'));

  mobileLate.client.start();
  await waitFor(() => mobileLate.client.getStatus() === 'online', 8_000, 'mobile-late online');
  await mobileLate.client.openLink('host', { controllerName: 'mobile-late', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });
  assert.equal(
    (await mobileLate.client.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })).ok,
    true,
  );
  assert.equal(
    await readTeammateAvatar(mobileLate.client),
    restoredAvatar,
    'late-subscribing client must immediately observe the latest local avatar without stale cache',
  );

  const wireFitsPng = makePngBase64(64_000, 3);
  assert.ok(wireFitsPng.length > 60_000 && wireFitsPng.length < 65_200, `wireFitsPng length=${wireFitsPng.length}`);
  const deskWireOk = await uploadViaDesktop(wireFitsPng);
  assert.equal(deskWireOk.ok, true, `Host Desktop chooseAvatar over wire must accept 64,000-char PNG within 64 KiB wire cap: ${JSON.stringify(deskWireOk)}`);
  assert.equal((deskWireOk.result as { result?: { ok?: boolean } })?.result?.ok, true);
  const mobWireOk = await uploadViaMobile(mobileEarly.client, wireFitsPng);
  assert.equal(mobWireOk.ok, true, `Host Mobile settings avatar over wire must accept 64,000-char PNG within 64 KiB wire cap: ${JSON.stringify(mobWireOk)}`);

  const exactValidCap = makePngBase64(HOST_REMOTE_AVATAR_BASE64_MAX_CHARS - 8, 5);
  assert.ok(exactValidCap.length <= HOST_REMOTE_AVATAR_BASE64_MAX_CHARS && exactValidCap.length >= HOST_REMOTE_AVATAR_BASE64_MAX_CHARS - 16);
  const overCap = makePngBase64(HOST_REMOTE_AVATAR_BASE64_MAX_CHARS + 120, 9);
  assert.ok(overCap.length > HOST_REMOTE_AVATAR_BASE64_MAX_CHARS);

  const chooseAvatarOp = settingsService.toBotSettingsOps()['profile.chooseAvatar']!;
  const serviceDeskAtCap = await chooseAvatarOp({
    botId: 'bot-p23b',
    op: 'profile.chooseAvatar',
    args: { avatarImageBase64: exactValidCap },
    assertCurrent: () => {},
  } as never);
  assert.ok(serviceDeskAtCap && typeof serviceDeskAtCap === 'object', 'Host service chooseAvatar must accept valid PNG up to 80,000 base64 chars');
  await assert.rejects(
    () => chooseAvatarOp({
      botId: 'bot-p23b',
      op: 'profile.chooseAvatar',
      args: { avatarImageBase64: overCap },
      assertCurrent: () => {},
    } as never),
    'Host service chooseAvatar must reject payload > 80,000 base64 chars',
  );

  const avatarRes = await entry.get!(
    { controllerDeviceId: 'mobile-early', client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] } } as never,
    {
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
      ref: { collectionId: 'teammates', kind: 'bot', id: 'settings:bot-p23b/avatar' },
    },
  );
  const directActionId = avatarRes.actions?.[0]?.id;
  assert.ok(directActionId, 'direct avatar resource must expose actionId');
  const serviceMobAtCap = await entry.invokeSettingsAction(
    { controllerDeviceId: 'mobile-early', client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] } } as never,
    {
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
      collectionId: 'teammates',
      actionId: directActionId,
      resourceRef: avatarRes.ref,
      input: { avatarImageBase64: exactValidCap },
    },
    () => {},
  );
  assert.ok(serviceMobAtCap, 'Host service Mobile settings avatar must accept valid PNG up to 80,000 base64 chars');
  await assert.rejects(
    () => entry.invokeSettingsAction(
      { controllerDeviceId: 'mobile-early', client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] } } as never,
      {
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
        collectionId: 'teammates',
        actionId: directActionId,
        resourceRef: avatarRes.ref,
        input: { avatarImageBase64: overCap },
      },
      () => {},
    ),
    'Host service Mobile settings avatar must reject payload > 80,000 base64 chars',
  );
});
