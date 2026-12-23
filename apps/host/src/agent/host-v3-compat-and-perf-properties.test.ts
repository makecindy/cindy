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
  DeviceLinkClient,
  DeviceLinkError,
  FILE_INLINE_MAX_BYTES,
  PROTOCOL_VERSION,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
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
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { recordBlob } from '../../../desktop/src/main/cindy-media/ledger.ts';
import { MAKER_INVOKE, MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { createAgentHandoffPendingRegistry } from '../../../desktop/src/main/maker-ipc/agentHandoff.ts';
import { createProviderHostToolRuntime, runPluginHostToolCall } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.ts';
import { createSchedulerRemoteDeps } from '../../../desktop/src/main/mcp-integrations/schedulerDevices.ts';
import {
  readModelGroupsConfig,
  writeModelGroupsConfig,
} from '../../../desktop/src/main/model-groups/store.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { BOT_SETTINGS_ACTION_ID, BOT_SETTINGS_PROTOCOL_VERSION } from '../../../desktop/src/shared/botRemoteSettings.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { createEventHub } from '../events.mjs';
import { hostBlobStore } from '../media-store.ts';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionEntry } from './companion-entry.ts';
import { createHostCompanionSettingsService } from './companion-settings.ts';
import { createHostLocalMediaFetcher } from './host-media-fetch.ts';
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

function makeSyntheticPngOfBase64Length(targetBase64Len: number, seedByte: number): Buffer {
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
  return Buffer.concat([header, chunkLen, chunkType, chunkBody, chunkCrc, end]);
}

function openFullTestSqlite(ownerId: string, dbPath = ':memory:') {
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
    sqlite.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${colDefs.join(',')})`);
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  return { sqlite, db };
}

function syntheticSwitchProviders(): ProviderView[] {
  return [
    {
      id: 'anthropic',
      name: 'Provider A',
      source: 'builtin',
      connected: true,
      agents: ['claude-code', 'pi'],
      routing: { 'claude-code': { kind: 'api' }, pi: { kind: 'api' } },
      models: {
        'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
        pi: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet Pi', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
      },
    } as unknown as ProviderView,
    {
      id: 'openai-alt',
      name: 'Provider B',
      source: 'user',
      connected: true,
      agents: ['codex', 'pi'],
      routing: { codex: { kind: 'api' }, pi: { kind: 'api' } },
      models: {
        codex: [{ id: 'gpt-5.4', name: 'GPT 5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true }],
        pi: [{ id: 'gpt-5.4-pi', name: 'GPT 5.4 Pi', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true }],
      },
    } as unknown as ProviderView,
  ];
}

test('P2-1 property(seed=202612241): SWITCH_SESSION_AGENT enforces controller revocation and profileHold, restores pending switch on restart before setEffort/setFastMode/getSessionRuntimeDetails/refreshBotModelRoute, and applies real next-turn switch with history handoff', async t => {
  const SEED = 202612241;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p21-'));
  const ownerId = 'owner-p21';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openFullTestSqlite(ownerId);

  let held = false;
  let botConfigCalls = 0;
  let switchRelease: (() => void) | null = null;
  let switchStarted: (() => void) | null = null;
  let holdSwitchOnce = false;
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop'] } as never);
  const hub = createEventHub();

  const makeRuntimePair = () => {
    const pendingHandoff = createAgentHandoffPendingRegistry(async () => null);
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
      createDbMessage: async (sessionId, role, content) => {
        const id = `msg-boundary-${Date.now()}-${Math.floor(rng() * 10000)}`;
        sqlite.prepare(
          'INSERT INTO messages(id,session_id,role,content,created_at) VALUES (?,?,?,?,?)',
        ).run(id, sessionId, role, typeof content === 'string' ? content : JSON.stringify(content), Date.now());
        return { id };
      },
      pendingHandoff,
      listProviderViews: async () => {
        if (holdSwitchOnce) {
          holdSwitchOnce = false;
          switchStarted?.();
          await new Promise<void>(resolve => { switchRelease = resolve; });
        }
        return syntheticSwitchProviders();
      },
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
          bootstrapSession: async (opts: { sessionId: string; agentKind: string; model: string }) => {
            const session = {
              id: opts.sessionId,
              agentKind: opts.agentKind,
              model: opts.model,
              isTurnRunning: () => false,
              getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 200_000, costUsd: 0 }),
            };
            liveSessions.set(opts.sessionId, session);
            return { session };
          },
          broadcastSessionCreated: () => {},
        }) as never,
        contextRecoveryRollover: () => null,
        profileRouteStartupSignal: () => new AbortController().signal,
        accountSelectionReplay: () => undefined,
        recordRuntimeControlError: () => {},
        isHeldForDesktop: () => held,
        profileHoldReason: () => (held ? { kind: 'desktop-occupied', detail: 'held' } : null),
        profileHoldGeneration: () => (held ? 2 : 1),
        cancelUsageLimitWait: () => {},
        orcaCoordinator: () => ({ getVisibleQueueBlock: () => undefined }),
        assertOrcaDispatchAllowed: () => {},
      } as never,
      readProviderGroupBinding: () => null,
      readProviderGroup: () => null,
      botModelChain: {
        readEffectiveBotModelSelection: async () => {
          botConfigCalls += 1;
          return {
            followsCindyDefault: false,
            chain: [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'medium', fastMode: false }],
          };
        },
        isShadowed: () => false,
      },
      log: { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {} },
    });
    const sessionControl = createHostSessionControl({
      input: {
        profileHoldReason: () => (held ? { kind: 'desktop-occupied', detail: 'held' } : null),
        profileHoldGeneration: () => (held ? 2 : 1),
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
    return { runtime, sessionControl, pendingHandoff };
  };

  let activeRuntime = makeRuntimePair();
  const hostLink = createHostDeviceLink({
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    canRegister: () => true,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    version: '0.1.198',
    subscribe: hub.subscribe,
    invoke: async (route: string, body: Record<string, unknown>) => {
      if (route === '/api/sessions/switch-agent') {
        const res = await activeRuntime.runtime.switchAgent(body as never);
        return { status: 200, body: res };
      }
      return { status: 200, body: {} };
    },
    createWebSocket: (target: string, headers: Record<string, string>) => new WebSocket(target, { headers }) as never,
  } as never);

  const desktop = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'win32', appVersion: '0.1.198', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });

  t.after(async () => {
    switchRelease?.();
    desktop.stop();
    await hostLink.stop();
    await relay.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  await hostLink.setEnabled(true);
  desktop.start();
  await waitFor(() => hostLink.state().status === 'online' && desktop.getStatus() === 'online', 8_000, 'p21 online');
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });

  sqlite.prepare(`
    INSERT INTO sessions(id, source, title, status, agent_kind, model, provider_id, working_dir, permission_mode, created_at, updated_at)
    VALUES ('sess-p21-revoke', 'desktop', 'Revoke Target', 'active', 'cc', 'claude-sonnet-4-6', 'anthropic', '/tmp/work', 'ask', 100, 100)
  `).run();

  const startedPromise = new Promise<void>(resolve => { switchStarted = resolve; });
  holdSwitchOnce = true;
  const inFlightSwitch = desktop.invoke('host', {
    channel: MAKER_INVOKE.SWITCH_SESSION_AGENT,
    args: ['sess-p21-revoke', 'codex', 'gpt-5.4', 'openai-alt', 'medium', false, { agentDeviceId: null }, undefined],
  }, 8_000);
  await startedPromise;
  await hostLink.revoke('desktop');
  (switchRelease as (() => void) | null)?.();
  const revokedOutcome = await inFlightSwitch.catch(error => ({ ok: false as const, error }));
  assert.equal(revokedOutcome.ok, false, `seed=${SEED}: revoked controller must not succeed in SWITCH_SESSION_AGENT`);
  const persistedAfterRevoke = sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get('sess-p21-revoke') as { pending_model_choice: string | null };
  assert.equal(
    persistedAfterRevoke.pending_model_choice,
    null,
    `seed=${SEED}: revoked SWITCH_SESSION_AGENT must never persist pending_model_choice`,
  );

  const targets = [
    { agent: 'codex' as const, dbAgent: 'codex', model: 'gpt-5.4', providerId: 'openai-alt' },
    { agent: 'pi' as const, dbAgent: 'pi', model: 'gpt-5.4-pi', providerId: 'openai-alt' },
  ];

  for (let round = 0; round < 4; round++) {
    const target = targets[round % targets.length]!;
    const sid = `sess-p21-r${round}`;
    const botId = `bot-p21-r${round}`;
    const marker = `p21-history-marker-${round}-${Math.floor(rng() * 100000)}`;
    sqlite.prepare(`
      INSERT INTO sessions(id, source, title, status, agent_kind, model, provider_id, working_dir, permission_mode, created_at, updated_at)
      VALUES (?, 'bot', 'Bot Switch', 'active', 'cc', 'claude-sonnet-4-6', 'anthropic', '/tmp/work', 'ask', 100, 100)
    `).run(sid);
    sqlite.prepare(`
      INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, hidden_at, current_version, canonical_session_id, created_at, updated_at)
      VALUES (?, 'Bot P21', '', '🤖', 'violet', 'active', NULL, 1, ?, 100, 100)
    `).run(botId, sid);
    sqlite.prepare(`
      INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
      VALUES (?, ?, 1, '', '{}', 100)
    `).run(`ver-${botId}`, botId);
    sqlite.prepare(`
      INSERT INTO bot_session_links(id, bot_id, session_id, profile_version, role, archived_at, created_at)
      VALUES (?, ?, ?, 1, 'canonical', NULL, 100)
    `).run(`link-${botId}`, botId, sid);
    sqlite.prepare(`
      INSERT INTO messages(id, session_id, role, content, created_at)
      VALUES (?, ?, 'user', ?, 101)
    `).run(`msg-user-${round}`, sid, JSON.stringify(`Remember this prior fact: ${marker}`));

    await activeRuntime.runtime.refreshBotModelRoute(sid);

    held = true;
    await assert.rejects(
      () => activeRuntime.runtime.switchAgent({
        sessionId: sid,
        targetAgentKind: target.agent,
        model: target.model,
        providerId: target.providerId,
        effort: 'medium',
        fastMode: false,
      }),
      `seed=${SEED} round=${round}: switchAgent must refuse while profileHold is active`,
    );
    held = false;

    await activeRuntime.runtime.switchAgent({
      sessionId: sid,
      targetAgentKind: target.agent,
      model: target.model,
      providerId: target.providerId,
      effort: 'low',
      fastMode: false,
    });

    const restarted = makeRuntimePair();
    activeRuntime = restarted;

    const ops = ['details', 'effort', 'fast', 'refresh'] as const;
    const shuffled = [...ops].sort(() => rng() - 0.5);
    for (const op of shuffled) {
      if (op === 'details') {
        const details = await restarted.sessionControl.getSessionRuntime({ targetSessionId: sid });
        assert.equal(details.ok, true);
        const restoredAfterDetails = restarted.runtime.projectIntent(sid);
        assert.equal(
          restoredAfterDetails?.targetAgentKind,
          target.agent,
          `seed=${SEED} round=${round}: getSessionRuntime after restart must restore pending switch before other calls: ${JSON.stringify(details)}`,
        );
        assert.equal(restoredAfterDetails?.model, target.model);
      } else if (op === 'effort') {
        await restarted.runtime.setEffort(sid, 'high');
        const intentAfterEffort = restarted.runtime.projectIntent(sid);
        assert.equal(
          intentAfterEffort?.effort,
          'high',
          `seed=${SEED} round=${round}: setEffort after restart must update restored pending switch instead of old engine`,
        );
      } else if (op === 'fast') {
        await restarted.runtime.setFastMode(sid, true);
        const intentAfterFast = restarted.runtime.projectIntent(sid);
        assert.equal(
          intentAfterFast?.fastMode,
          true,
          `seed=${SEED} round=${round}: setFastMode after restart must update restored pending switch instead of old engine`,
        );
      } else if (op === 'refresh') {
        held = true;
        const beforeHeldCalls = botConfigCalls;
        await restarted.runtime.refreshBotModelRoute(sid);
        assert.equal(botConfigCalls, beforeHeldCalls, `seed=${SEED} round=${round}: refreshBotModelRoute must be skipped while profileHold is active`);
        held = false;
        await restarted.runtime.refreshBotModelRoute(sid);
        const intentAfterRefresh = restarted.runtime.projectIntent(sid);
        assert.equal(
          intentAfterRefresh?.targetAgentKind,
          target.agent,
          `seed=${SEED} round=${round}: refreshBotModelRoute after restart must respect restored manual pending switch and not overwrite it`,
        );
      }
    }

    await restarted.runtime.applyPendingAgentSwitch(sid);
    const updatedRow = sqlite.prepare('SELECT agent_kind, model, provider_id, effort, fast_mode FROM sessions WHERE id = ?').get(sid) as Record<string, any>;
    assert.equal(updatedRow.agent_kind, target.dbAgent, `seed=${SEED} round=${round}: next-turn applyPendingAgentSwitch must switch session engine in DB`);
    assert.equal(updatedRow.model, target.model);
    assert.equal(updatedRow.provider_id, target.providerId);
    assert.equal(updatedRow.effort, 'high');
    assert.equal(Boolean(updatedRow.fast_mode), true);
    const handoffPrompt = await restarted.pendingHandoff.peek(sid);
    assert.ok(
      typeof handoffPrompt === 'string' && handoffPrompt.includes(marker),
      `seed=${SEED} round=${round}: applyPendingAgentSwitch must carry prior conversation handoff containing ${marker}, got ${String(handoffPrompt).slice(0, 200)}`,
    );
  }
});

test('P2-2 property(seed=202612242): host-media-fetch rechecks sharedTask.isCurrent() after readFile and uploadLocalFile, verifies readFileVersion, and supports Mobile thumbnail/small-image fallback without leaking on revocation', async t => {
  const SEED = 202612242;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p22-'));
  const ownerId = 'owner-p22';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openFullTestSqlite(ownerId);

  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const sharedSessionId = 'sess-shared-p22';
  sqlite.prepare(`
    INSERT INTO sessions(id, source, title, status, agent_kind, model, working_dir, created_at, updated_at)
    VALUES (?, 'shared', 'Shared Media', 'active', 'cc', 'claude', '/tmp', 100, 100)
  `).run(sharedSessionId);

  for (let round = 0; round < 6; round++) {
    const png = makeSyntheticPngOfBase64Length(256 + Math.floor(rng() * 512), round + 11);
    const saved = await hostBlobStore.writeBlob({ buffer: png, mimeType: 'image/png' });
    await recordBlob({ hash: saved.hash, ext: saved.ext, mimeType: 'image/png', bytes: saved.bytes });
    sqlite.prepare(
      'INSERT INTO media_refs(id, hash, ref_kind, ref_id, origin_kind, origin_id, origin_session_id, created_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(`ref-p22-${round}`, saved.hash, 'session-attachment', sharedSessionId, 'user', ownerId, sharedSessionId, 100);

    let guestCurrent = true;
    const sharedContext = {
      controllerDeviceId: 'guest-peer',
      sharedTask: {
        author: { sharedTaskId: `st-${round}`, sessionId: sharedSessionId },
        authorize: (cap: string) => cap === 'attachment.read',
        isCurrent: () => guestCurrent,
      },
    };

    let uploadCalls = 0;
    const fetcherWithUpload = createHostLocalMediaFetcher({
      uploadLocalFile: async (_absPath, opts) => {
        uploadCalls += 1;
        opts.assertCurrent?.();
        await nextTurn();
        guestCurrent = false;
        return { key: `oss/leaked-${round}.png`, size: png.byteLength, contentType: 'image/png' };
      },
    });

    await assert.rejects(
      () => runDeviceLinkInvokeContext(sharedContext as never, () => fetcherWithUpload({ url: saved.url })),
      /PERMISSION_DENIED/,
      `seed=${SEED} round=${round}: mid-upload sharedTask revocation must throw PERMISSION_DENIED and never return ossKey`,
    );
    assert.equal(uploadCalls, 1);

    guestCurrent = true;
    let allowedUploads = 0;
    const fetcherHealthy = createHostLocalMediaFetcher({
      uploadLocalFile: async () => {
        allowedUploads += 1;
        return { key: `oss/ok-${round}.png`, size: png.byteLength, contentType: 'image/png' };
      },
    });
    const okOss = await runDeviceLinkInvokeContext(sharedContext as never, () => fetcherHealthy({ url: saved.url }));
    assert.equal(okOss.ossKey, `oss/ok-${round}.png`);
    assert.equal(allowedUploads, 1);

    guestCurrent = false;
    await assert.rejects(
      () => runDeviceLinkInvokeContext(sharedContext as never, () => fetcherHealthy({ url: saved.url })),
      /PERMISSION_DENIED/,
      `seed=${SEED} round=${round}: revoked guest must not receive cached ossKey`,
    );

    const fetcherThumbAndFallback = createHostLocalMediaFetcher({
      uploadLocalFile: async () => {
        throw new Error('OSS_NETWORK_UNREACHABLE');
      },
    });
    const thumbResult = await fetcherThumbAndFallback({
      url: saved.url,
      thumbnail: true,
      mediaStart: 'image',
    });
    assert.equal(
      thumbResult.inlineBase64,
      png.toString('base64'),
      `seed=${SEED} round=${round}: Mobile thumbnail:true small avatar must succeed via inline fallback even when OSS upload fails`,
    );
    assert.equal(thumbResult.mimeType, 'image/png');

    const bigPayload = Buffer.alloc(FILE_INLINE_MAX_BYTES + 2048, round + 1);
    bigPayload[0] = 0x89;
    bigPayload[1] = 0x50;
    bigPayload[2] = 0x4e;
    bigPayload[3] = 0x47;
    const bigSaved = await hostBlobStore.writeBlob({ buffer: bigPayload, mimeType: 'image/png' });
    await assert.rejects(
      () => fetcherThumbAndFallback({ url: bigSaved.url, thumbnail: true, mediaStart: 'image' }),
      /OSS_NETWORK_UNREACHABLE|MEDIA_UPLOAD_UNAVAILABLE/,
      `seed=${SEED} round=${round}: oversize file > FILE_INLINE_MAX_BYTES must not inline when OSS fails`,
    );
  }
});

test('P2-3 property(seed=202612243): avatar change pushes teammates refresh immediately without cloud sync, and companion model-group routes materialize, validate, and apply cleanly', async t => {
  const SEED = 202612243;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p23-'));
  const ownerId = 'owner-p23';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openFullTestSqlite(ownerId);

  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop', 'mobile'] } as never);
  const hub = createEventHub();

  t.after(async () => {
    await relay.close().catch(() => {});
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  sqlite.prepare(`
    INSERT INTO sessions(id, source, title, status, agent_kind, model, provider_id, working_dir, created_at, updated_at)
    VALUES ('sess-p23', 'bot', 'Bot P23', 'active', 'cc', 'claude-sonnet-4-6', 'anthropic', '/tmp/work', 100, 100)
  `).run();
  sqlite.prepare(`
    INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, hidden_at, current_version, canonical_session_id, created_at, updated_at)
    VALUES ('bot-p23', 'Bot P23', 'desc', '🤖', 'violet', 'active', NULL, 1, 'sess-p23', 100, 100)
  `).run();
  sqlite.prepare(`
    INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
    VALUES ('ver-p23', 'bot-p23', 1, '', '{}', 100)
  `).run();
  sqlite.prepare(`
    INSERT INTO bot_session_links(id, bot_id, session_id, profile_version, role, archived_at, created_at)
    VALUES ('link-p23', 'bot-p23', 'sess-p23', 1, 'canonical', NULL, 100)
  `).run();

  writeModelGroupsConfig({
    routes: [
      {
        id: 'mg-fast-p23',
        name: 'Fast Codex Group',
        strategy: 'order',
        effort: 'high',
        candidates: [
          { agentKind: 'codex', providerId: 'openai-alt', model: 'gpt-5.4' },
        ],
      },
    ],
  });

  let entry!: ReturnType<typeof createHostCompanionEntry>;
  const settingsService = createHostCompanionSettingsService({
    profileDir,
    readEffectiveBotModelChain: async () => [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'medium', fastMode: false }],
    validateTaskModel: async route => {
      if (route.modelGroup) return route.modelGroup === 'mg-fast-p23' && route.harness === 'codex' && route.model === 'gpt-5.4';
      return route.model === 'gpt-5.4' || route.model === 'claude-sonnet-4-6';
    },
    onChanged: botId => {
      hub.publish({
        type: 'plugin_push',
        channel: MAKER_PUSH.BOT_PROFILE_CHANGED,
        payload: { botId, change: 'updated' },
        ownerStamp: getActiveDataOwnerPushStamp(),
      });
    },
    isBotVisible: async id => id === 'bot-p23',
    isTurnRunning: () => false,
    isProfileHeld: () => false,
    defaultModelChain: async () => [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'medium', fastMode: false }],
    setDefaultModelChain: async chain => chain,
    defaultModelGroups: () => readModelGroupsConfig(),
    closeSession: async () => {},
    onProjectAliasesChanged: () => {},
    log: { warn: () => {}, info: () => {} },
  });

  entry = createHostCompanionEntry({
    selfDeviceId: () => 'host',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request: (async (route: string) => {
      if (route === '/me') return { actor: { id: 'human-p23' }, deviceId: 'host', capabilities: { companionHome: true } };
      return [{ id: 'actor-p23', kind: 'bot', externalId: 'bot-p23', name: 'Bot P23', avatar: 'https://stale.example.invalid/old.png', homeDeviceId: 'host', homeStatus: 'active' }];
    }) as never,
    settings: {
      read: (botId, assertAccess) => settingsService.readRemoteSettingsSource(botId, assertAccess),
      update: (input, version, assertAccess) => settingsService.updateProfile(input, version, assertAccess),
      avatar: (botId, bytes, version, expectedAvatar, assertAccess) =>
        settingsService.setAvatar(botId, bytes, version, expectedAvatar, assertAccess),
      modelGroups: () => readModelGroupsConfig(),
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
      isBotVisible: async (id: string) => id === 'bot-p23',
      ops: settingsService.toBotSettingsOps(),
    },
    invoke: async () => ({ status: 200, body: {} }),
    createWebSocket: (target: string, headers: Record<string, string>) => new WebSocket(target, { headers }) as never,
  } as never);

  const desktop = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'win32', appVersion: '0.1.198', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });
  const mobile = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-mobile',
    getHello: () => ({ deviceName: 'mobile', platform: 'ios', appVersion: '0.1.198', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });

  const mobileRefreshEvents: Array<Record<string, unknown>> = [];
  mobile.onFrame(env => {
    if (env.kind === 'push' && env.payload && typeof env.payload === 'object') {
      const p = env.payload as { channel?: unknown; payload?: unknown };
      if (p.channel === REMOTE_RESOURCE_CHANGED_CHANNEL && p.payload && typeof p.payload === 'object') {
        mobileRefreshEvents.push(p.payload as Record<string, unknown>);
      }
    }
  });

  t.after(async () => {
    desktop.stop();
    mobile.stop();
    await hostLink.stop();
  });

  await hostLink.setEnabled(true);
  desktop.start();
  mobile.start();
  await waitFor(
    () => hostLink.state().status === 'online' && desktop.getStatus() === 'online' && mobile.getStatus() === 'online',
    8_000,
    'p23 links online',
  );
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });
  await mobile.openLink('host', { controllerName: 'mobile', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });
  assert.equal(
    (await mobile.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })).ok,
    true,
  );

  const newAvatar = makeSyntheticPngOfBase64Length(320, Math.floor(rng() * 100)).toString('base64');
  const chooseRes = await desktop.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
      collectionId: 'teammates',
      actionId: BOT_SETTINGS_ACTION_ID,
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-p23' },
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'profile.chooseAvatar', args: { avatarImageBase64: newAvatar } },
    }],
  }, 8_000);
  assert.equal(chooseRes.ok, true, `seed=${SEED}: chooseAvatar failed: ${JSON.stringify(chooseRes)}`);
  await waitFor(
    () => mobileRefreshEvents.some(e => e.collectionId === 'teammates'),
    4_000,
    'mobile receives immediate teammates refresh push without cloud sync',
  );

  const modelUpdate = await desktop.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
      collectionId: 'teammates',
      actionId: BOT_SETTINGS_ACTION_ID,
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-p23' },
      input: {
        v: BOT_SETTINGS_PROTOCOL_VERSION,
        op: 'profile.update',
        args: {
          patch: {
            capabilities: {
              modelChainOverride: [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic', modelGroup: 'mg-fast-p23' }],
            },
          },
        },
      },
    }],
  }, 8_000);
  assert.equal(modelUpdate.ok, true, `seed=${SEED}: modelUpdate invoke failed: ${JSON.stringify(modelUpdate)}`);
  const updateBody = (modelUpdate.result as { result?: { ok?: boolean; value?: { profile?: { capabilities?: { modelChainOverride?: Array<Record<string, unknown>> } } } } }).result;
  assert.equal(
    updateBody?.ok,
    true,
    `seed=${SEED}: companion profile.update with modelGroup route must materialize and validate instead of failing: ${JSON.stringify(updateBody)}`,
  );
  assert.equal(updateBody?.value?.profile?.capabilities?.modelChainOverride?.[0]?.model, 'gpt-5.4');
  assert.equal(updateBody?.value?.profile?.capabilities?.modelChainOverride?.[0]?.harness, 'codex');
  assert.equal(updateBody?.value?.profile?.capabilities?.modelChainOverride?.[0]?.modelGroup, 'mg-fast-p23');
});

test('P2-4 property(seed=202612244): profileHold permits read-only cross-device schedule queries while blocking local writes/run-now, sendToRemoteSession follows TASK_MOVED up to 3 hops, and deduplicates replyAccessPrompt', async t => {
  const SEED = 202612244;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p24-'));
  const ownerId = 'owner-p24';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openFullTestSqlite(ownerId);

  sqlite.prepare(`
    INSERT INTO sessions(id, source, title, status, agent_kind, model, working_dir, created_at, updated_at)
    VALUES ('caller-p24', 'desktop', 'Caller P24', 'active', 'cc', 'claude', '/tmp', 100, 100)
  `).run();

  let held = true;
  const remoteHandoffLog: Array<{ device: string; sessionId: string }> = [];
  const localDelivered: Array<{ targetSessionId?: string; message: string }> = [];
  let movePlan: Record<string, { movedTo: { deviceId: string; sessionId: string; deviceName?: string } }> = {};

  const service = createHostToolService({
    profileDir,
    ownerId,
    owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
    current: () => true,
    deviceId: () => 'host-self',
    profileHold: () => (held ? { kind: 'desktop-occupied', detail: 'Desktop owns profile' } as never : null),
    getGhost: () => null,
    getSession: () => undefined,
    confirmations: { cancelPlugin: () => {}, ask: async () => true } as never,
    taskActions: {
      input: () => ({ key: 'k', ownerInput: true, boundary: 'b' }),
      getUiLocale: () => 'en',
    } as never,
    scheduler: {
      getScheduler: () => ({
        list: async () => [],
        get: async () => null,
        listRuns: async () => [],
        runNow: async () => ({ runId: 'local-run' }),
      }) as never,
    },
    groupTasks: async params => {
      localDelivered.push({ targetSessionId: params.targetSessionId, message: params.message });
      return {
        ok: true,
        targetSessionId: params.targetSessionId ?? 'local-created',
        agentKind: 'claude-code',
        wakeKind: 'queued',
        targetTitle: 'Moved Local Target',
        targetLastUserSendAt: null,
      };
    },
    crossDevice: {
      canUseDeviceLink: () => true,
      captureAccess: () => () => {},
      inboundAccessBlock: deviceId => (deviceId === 'peer-revoked' ? 'controller-revoked' : null),
      listDeviceDirectory: async () => ({
        devices: [
          { deviceId: 'host-self', name: 'Self Host', platform: 'linux', online: true, isSelf: true, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-mac', name: 'Peer Mac', platform: 'darwin', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-win', name: 'Peer Win', platform: 'win32', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-revoked', name: 'Peer Revoked', platform: 'darwin', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
        ] as never,
      }),
      invokeScheduleCall: async (_device, channel) => {
        if (channel === 'maker:schedule:list') return { ok: true, result: [{ id: 's-remote', name: 'Remote Job' }] };
        if (channel === 'maker:schedule:get') return { ok: true, result: { id: 's-remote', name: 'Remote Job' } };
        if (channel === 'maker:schedule:list-runs') return { ok: true, result: [] };
        return { ok: true, result: { runId: 'remote-run-1' } };
      },
      invokeTool: async (device, _channel, args): Promise<InvokeResultPayload> => {
        const req = args[0] as { action?: string; sessionId?: string; targetSessionId?: string; lease?: unknown };
        if (req?.action === 'task-action-capability') {
          return {
            ok: true,
            result: {
              taskActionVersion: 1,
              taskActionLease: 1,
              ordinaryCreateVersion: 1,
              plainRequestBody: true,
            },
          };
        }
        if (req?.action === 'issue-task-action-lease') {
          return {
            ok: true,
            result: { ok: true, lease: { token: 'lease-p24', expiresAt: Date.now() + 60_000 } },
          };
        }
        const sid = req.targetSessionId ?? req.sessionId ?? '';
        remoteHandoffLog.push({ device, sessionId: sid });
        const key = `${device}::${sid}`;
        if (movePlan[key]) {
          return {
            ok: true,
            result: {
              ok: false,
              errorCode: 'TASK_MOVED',
              message: 'Task moved to another device',
              movedTo: movePlan[key]!.movedTo,
            },
          };
        }
        return {
          ok: true,
          result: {
            ok: true,
            agentKind: 'claude-code',
            wakeKind: 'queued',
            targetTitle: `Delivered-${device}-${sid}`,
            targetLastUserSendAt: null,
          },
        };
      },
    },
    t: k => k,
  });

  t.after(() => {
    service.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const schedulerTools = service.providers.find(p => p.name === 'cindy_scheduler')!.toHostTools!({
    agentKind: 'claude-code',
    workingDir: '/tmp',
    sessionId: 'caller-p24',
    sessionInstanceId: 'inst-p24',
  });
  const helperTools = service.providers.find(p => p.name === 'cindy_helper')!.toHostTools!({
    agentKind: 'claude-code',
    workingDir: '/tmp',
    sessionId: 'caller-p24',
    sessionInstanceId: 'inst-p24',
  });

  const textOf = (res: { content: ReadonlyArray<{ type: string; text?: string }> }) => {
    const first = res.content[0];
    return first && first.type === 'text' ? String(first.text ?? '{}') : '{}';
  };
  const readOnlyCases: Array<{ tool: string; args: Record<string, unknown> }> = [
    { tool: 'schedule_list', args: { device: 'peer-mac' } },
    { tool: 'schedule_get', args: { id: 's-remote', device: 'peer-mac' } },
    { tool: 'schedule_list_runs', args: { scheduleId: 's-remote', device: 'peer-mac' } },
  ];
  for (let i = 0; i < 6; i++) {
    const c = pick(rng, readOnlyCases);
    const res = JSON.parse(textOf(await schedulerTools.call(c.tool, c.args)));
    assert.equal(
      res.ok,
      true,
      `seed=${SEED} round=${i}: profileHold must NOT block read-only cross-device ${c.tool}: ${JSON.stringify(res)}`,
    );
  }

  const blockedLocalList = JSON.parse(textOf(await schedulerTools.call('schedule_list', {})));
  assert.equal(blockedLocalList.ok, false, `seed=${SEED}: local schedule_list must still be held during profileHold`);
  const blockedRemoteRun = JSON.parse(textOf(await schedulerTools.call('schedule_run_now', { id: 's-remote', device: 'peer-mac' })));
  assert.equal(blockedRemoteRun.ok, false, `seed=${SEED}: remote schedule_run_now must still be held during profileHold`);

  held = false;
  movePlan = {
    'peer-mac::task-hop-0': { movedTo: { deviceId: 'peer-win', sessionId: 'task-hop-1', deviceName: 'Peer Win' } },
    'peer-win::task-hop-1': { movedTo: { deviceId: 'host-self', sessionId: 'task-local-final', deviceName: 'Self Host' } },
  };
  const hopRes = JSON.parse(textOf(await helperTools.call('send_to_session', {
    target_session_id: 'peer-mac::task-hop-0',
    message: 'follow-the-move',
  })));
  assert.equal(
    hopRes.ok,
    true,
    `seed=${SEED}: sendToRemoteSession must follow TASK_MOVED hops across remote and local self: ${JSON.stringify(hopRes)}`,
  );
  assert.equal(localDelivered.length, 1);
  assert.equal(localDelivered[0]?.targetSessionId, 'task-local-final');

  movePlan = {
    'peer-mac::loop-0': { movedTo: { deviceId: 'peer-win', sessionId: 'loop-1' } },
    'peer-win::loop-1': { movedTo: { deviceId: 'peer-mac', sessionId: 'loop-2' } },
    'peer-mac::loop-2': { movedTo: { deviceId: 'peer-win', sessionId: 'loop-3' } },
    'peer-win::loop-3': { movedTo: { deviceId: 'peer-mac', sessionId: 'loop-4' } },
  };
  const loopRes = JSON.parse(textOf(await helperTools.call('send_to_session', {
    target_session_id: 'peer-mac::loop-0',
    message: 'too-many-hops',
  })));
  assert.equal(loopRes.ok, false, `seed=${SEED}: >3 TASK_MOVED hops must fail closed`);
  assert.equal(loopRes.errorCode, 'TASK_MOVED');

  movePlan = {};
  const firstRevoked = JSON.parse(textOf(await helperTools.call('send_to_session', {
    target_session_id: 'peer-revoked::sess-r1',
    message: 'first-one-way',
  })));
  assert.equal(firstRevoked.ok, true);
  assert.equal(
    firstRevoked.reply_access_prompt ?? firstRevoked.replyAccessPrompt,
    true,
    `seed=${SEED}: first send when inboundAccessBlock=controller-revoked must surface replyAccessPrompt: ${JSON.stringify(firstRevoked)}`,
  );
  const secondRevoked = JSON.parse(textOf(await helperTools.call('send_to_session', {
    target_session_id: 'peer-revoked::sess-r1',
    message: 'second-one-way',
  })));
  assert.equal(secondRevoked.ok, true);
  assert.notEqual(secondRevoked.reply_access_prompt ?? secondRevoked.replyAccessPrompt, true);
});

test('P2-5 property(seed=202612245): inFlight INVOKE_TIMEOUT returns REMOTE_RESULT_UNKNOWN for scheduler writes and REMOTE_TIMEOUT for reads, and Host passes plugin getApprovedScheduleGuard to schedule_run_now', async t => {
  const SEED = 202612245;
  const rng = createRng(SEED);
  const writeOps = ['create', 'update', 'pause', 'resume', 'delete', 'run-now', 'webhook-restore'] as const;
  const readOps = ['list', 'get', 'list-runs'] as const;

  for (let i = 0; i < 20; i++) {
    const isWrite = i < writeOps.length ? true : i < writeOps.length + readOps.length ? false : rng() < 0.6;
    const op = isWrite
      ? (i < writeOps.length ? writeOps[i]! : pick(rng, writeOps))
      : (i < writeOps.length + readOps.length ? readOps[i - writeOps.length]! : pick(rng, readOps));
    const remote = createSchedulerRemoteDeps({
      listDevices: async () => [],
      captureAccess: () => () => {},
      invoke: async (_dev, channel) => {
        if (channel === 'maker:get-capabilities') {
          return {
            ok: true,
            result: {
              supportsRemoteScheduleDirectoryCheck: true,
              supportsScheduleWebhookTrigger: true,
            },
          };
        }
        throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'timeout after write sent'), { inFlight: true });
      },
    });
    const args = op === 'create' ? [{ name: 'Job', prompt: 'hi' }] : op === 'update' ? ['s1', { name: 'Job2' }] : op === 'list' ? [undefined] : ['s1'];
    const res = await remote.invoke('mac', op, args);
    assert.equal(res.ok, false);
    const expectedCode = isWrite ? 'REMOTE_RESULT_UNKNOWN' : 'REMOTE_TIMEOUT';
    assert.equal(
      res.code,
      expectedCode,
      `seed=${SEED} round=${i} op=${op}: inFlight INVOKE_TIMEOUT must return ${expectedCode}, got ${JSON.stringify(res)}`,
    );
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p25-'));
  const ownerId = 'owner-p25';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openFullTestSqlite(ownerId);

  const receivedExpected: Array<unknown> = [];
  const service = createHostToolService({
    profileDir,
    ownerId,
    owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
    current: () => true,
    deviceId: () => 'host-p25',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations: { cancelPlugin: () => {}, ask: async () => true } as never,
    scheduler: {
      getScheduler: () => ({
        runNow: async (_id: string, opts?: { expectedSchedule?: unknown }) => {
          receivedExpected.push(opts?.expectedSchedule);
          if (!opts?.expectedSchedule) {
            return { runId: 'unverified-run' };
          }
          const guard = opts.expectedSchedule as { prompt?: string };
          if (guard.prompt !== 'original-prompt') {
            throw new Error('[PRECONDITION_FAILED] Schedule changed after approval');
          }
          return { runId: 'verified-run' };
        },
      }) as never,
    },
    t: k => k,
  });

  t.after(() => {
    service.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const pluginCaller = { kind: 'plugin' as const, pluginId: 'plugin-p25', dataOwnerId: ownerId, ownerGeneration: 1 };
  const pluginTools = createProviderHostToolRuntime(service.providers, 'cindy_scheduler', pluginCaller)!;
  assert.ok(pluginTools, 'plugin scheduler host tool runtime must be available');

  const guardOutcome = await runPluginHostToolCall(
    {
      caller: pluginCaller,
      server: 'cindy_scheduler',
      tool: 'schedule_run_now',
      argsJson: JSON.stringify({ id: 'sched-1' }),
      assertCurrent: () => {},
      scheduleGuard: { id: 'sched-1', prompt: 'tampered-prompt' } as never,
    },
    () => pluginTools.call('schedule_run_now', { id: 'sched-1' }),
  );
  assert.ok(
    receivedExpected[0] !== undefined,
    `seed=${SEED}: Host scheduler must forward plugin getApprovedScheduleGuard() to runNow, received=${JSON.stringify(receivedExpected)} outcome=${JSON.stringify(guardOutcome)}`,
  );
  const firstBlock = guardOutcome.content[0];
  const parsed = JSON.parse(firstBlock && firstBlock.type === 'text' ? String(firstBlock.text ?? '{}') : '{}');
  assert.equal(parsed.ok, false, `seed=${SEED}: modified schedule under plugin scheduleGuard must be rejected`);
});

test('P3-1 property(seed=202612246): companion-entry localSources joins currentVersion in SQL instead of full-scanning bot_profile_versions', async t => {
  const SEED = 202612246;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p31-'));
  const ownerId = 'owner-p31';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openFullTestSqlite(ownerId);

  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const botCount = 4;
  const versionsPerBot = 40;
  const expectedKeepCloud = new Map<string, boolean>();
  const remoteActors: Array<{ id: string; kind: 'bot'; externalId: string; name: string; avatar: string; homeDeviceId: string; homeStatus: 'active' }> = [];

  for (let b = 0; b < botCount; b++) {
    const botId = `bot-p31-${b}`;
    const sid = `sess-p31-${b}`;
    const currentVer = versionsPerBot;
    const keepCloud = rng() < 0.5;
    expectedKeepCloud.set(botId, keepCloud);
    remoteActors.push({
      id: `actor-${b}`,
      kind: 'bot',
      externalId: botId,
      name: `Bot ${b}`,
      avatar: `https://cloud.example.invalid/avatar-${b}.png`,
      homeDeviceId: 'host-p31',
      homeStatus: 'active',
    });
    sqlite.prepare(`
      INSERT INTO sessions(id, source, title, status, agent_kind, model, working_dir, created_at, updated_at)
      VALUES (?, 'bot', 'Bot', 'active', 'cc', 'claude', '/tmp', 100, 100)
    `).run(sid);
    sqlite.prepare(`
      INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, hidden_at, current_version, canonical_session_id, created_at, updated_at)
      VALUES (?, ?, '', ?, 'violet', 'active', NULL, ?, ?, 100, 100)
    `).run(botId, `Bot ${b}`, `cindy-media://local-${b}`, currentVer, sid);
    sqlite.prepare(`
      INSERT INTO bot_session_links(id, bot_id, session_id, profile_version, role, archived_at, created_at)
      VALUES (?, ?, ?, ?, 'canonical', NULL, 100)
    `).run(`link-${b}`, botId, sid, currentVer);

    for (let v = 1; v <= versionsPerBot; v++) {
      const flag = v === currentVer ? keepCloud : !keepCloud;
      sqlite.prepare(`
        INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
        VALUES (?, ?, ?, '', ?, ?)
      `).run(`v-${b}-${v}`, botId, v, JSON.stringify({ cloudAvatarFallback: flag }), v);
    }
  }

  const versionQueries: Array<{ sql: string; rowCount: number }> = [];
  const origPrepare = sqlite.prepare.bind(sqlite);
  sqlite.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (/bot_profile_versions/i.test(sql)) {
      const origAll = stmt.all.bind(stmt);
      stmt.all = ((...args: unknown[]) => {
        const rows = origAll(...args) as unknown[];
        versionQueries.push({ sql, rowCount: rows.length });
        return rows;
      }) as typeof stmt.all;
    }
    return stmt;
  }) as typeof sqlite.prepare;

  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host-p31',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request: (async (route: string) => {
      if (route === '/me') return { actor: { id: 'human-p31' }, deviceId: 'host-p31', capabilities: { companionHome: true } };
      return remoteActors;
    }) as never,
  });

  const listed = await entry.list(
    { controllerDeviceId: 'ctrl-p31' } as never,
    { collectionId: 'teammates', client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] } } as never,
  );
  assert.equal(listed.items.length, botCount);
  assert.ok(versionQueries.length >= 1, 'expected query touching bot_profile_versions');
  for (const q of versionQueries) {
    assert.ok(
      q.rowCount <= botCount,
      `seed=${SEED}: localSources must join current_version (<= ${botCount} rows), not full-scan ${q.rowCount} rows via SQL: ${q.sql}`,
    );
  }
  for (let b = 0; b < botCount; b++) {
    const botId = `bot-p31-${b}`;
    const item = listed.items.find(i => i.ref.id === botId)!;
    const expectedAvatar = expectedKeepCloud.get(botId)
      ? `https://cloud.example.invalid/avatar-${b}.png`
      : `cindy-media://local-${b}`;
    assert.equal(item.display.avatar?.value, expectedAvatar);
  }
});

test('P3-2 property(seed=202612247): Mobile settings:<botId>/avatar and Desktop profile.chooseAvatar enforce the same unified 80,000-char base64 limit consistently', async t => {
  const SEED = 202612247;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-p32-'));
  const ownerId = 'owner-p32';
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openFullTestSqlite(ownerId);

  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  sqlite.prepare(`
    INSERT INTO sessions(id, source, title, status, agent_kind, model, working_dir, created_at, updated_at)
    VALUES ('sess-p32', 'bot', 'Bot P32', 'active', 'cc', 'claude', '/tmp', 100, 100)
  `).run();
  sqlite.prepare(`
    INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, hidden_at, current_version, canonical_session_id, created_at, updated_at)
    VALUES ('bot-p32', 'Bot P32', '', '🤖', 'violet', 'active', NULL, 1, 'sess-p32', 100, 100)
  `).run();
  sqlite.prepare(`
    INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
    VALUES ('ver-p32', 'bot-p32', 1, '', '{}', 100)
  `).run();
  sqlite.prepare(`
    INSERT INTO bot_session_links(id, bot_id, session_id, profile_version, role, archived_at, created_at)
    VALUES ('link-p32', 'bot-p32', 'sess-p32', 1, 'canonical', NULL, 100)
  `).run();

  const settingsService = createHostCompanionSettingsService({
    profileDir,
    readEffectiveBotModelChain: async () => [],
    validateTaskModel: async () => true,
    onChanged: () => {},
    isBotVisible: async id => id === 'bot-p32',
    isTurnRunning: () => false,
    isProfileHeld: () => false,
    defaultModelChain: async () => [],
    setDefaultModelChain: async chain => chain,
    closeSession: async () => {},
    onProjectAliasesChanged: () => {},
    log: { warn: () => {}, info: () => {} },
  });
  const ops = settingsService.toBotSettingsOps();

  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host-p32',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request: (async (route: string) => {
      if (route === '/me') return { actor: { id: 'human-p32' }, deviceId: 'host-p32', capabilities: { companionHome: true } };
      return [{ id: 'actor-p32', kind: 'bot', externalId: 'bot-p32', name: 'Bot P32', avatar: '🤖', homeDeviceId: 'host-p32', homeStatus: 'active' }];
    }) as never,
    settings: {
      read: (botId, assertAccess) => settingsService.readRemoteSettingsSource(botId, assertAccess),
      update: (input, version, assertAccess) => settingsService.updateProfile(input, version, assertAccess),
      avatar: (botId, bytes, version, expectedAvatar, assertAccess) =>
        settingsService.setAvatar(botId, bytes, version, expectedAvatar, assertAccess),
    },
  });

  const sizes = [
    24_000,
    64_000 + Math.floor(rng() * 8_000),
    76_000 + Math.floor(rng() * 3_000),
    84_000 + Math.floor(rng() * 4_000),
  ];

  for (let i = 0; i < sizes.length; i++) {
    const png = makeSyntheticPngOfBase64Length(sizes[i]!, i + 30);
    const b64 = png.toString('base64');
    const shouldAccept = b64.length <= 80_000;

    let desktopAccepted = false;
    try {
      await ops['profile.chooseAvatar']!({
        controllerDeviceId: 'desktop-p32',
        botId: 'bot-p32',
        args: { avatarImageBase64: b64 },
        assertCurrent: () => {},
      });
      desktopAccepted = true;
    } catch {
      desktopAccepted = false;
    }
    assert.equal(desktopAccepted, shouldAccept, `seed=${SEED} round=${i} len=${b64.length}: Desktop chooseAvatar expectation mismatch`);

    const avatarRes = (await entry.get!(
      { controllerDeviceId: 'mobile-p32' } as never,
      {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'settings:bot-p32/avatar' },
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
      } as never,
    )) as RemoteResource;
    const actionId = avatarRes.actions![0]!.id;

    let mobileAccepted = false;
    try {
      await entry.invokeSettingsAction(
        { controllerDeviceId: 'mobile-p32' } as never,
        {
          collectionId: 'teammates',
          actionId,
          resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'settings:bot-p32/avatar' },
          input: { avatarImageBase64: b64 },
          client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
        } as never,
        () => {},
      );
      mobileAccepted = true;
    } catch {
      mobileAccepted = false;
    }
    assert.equal(
      mobileAccepted,
      desktopAccepted,
      `seed=${SEED} round=${i} len=${b64.length}: Mobile avatar upload (${mobileAccepted}) must match Desktop chooseAvatar (${desktopAccepted})`,
    );
  }
});
