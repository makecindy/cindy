import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import {
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import {
  clearCurrentDbClient,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { setSessionEffort, setSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostRuntimeSelection } from './runtime-selection.ts';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function initDbTables(sqlite: Database.Database) {
  sqlite.exec('CREATE TABLE IF NOT EXISTS migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [
    schema.sessions,
    schema.messages,
    schema.botProfiles,
    schema.botProfileVersions,
    schema.botSessionLinks,
  ]) {
    const cols = Object.values(getTableColumns(table));
    const pkCols = cols.filter(col => col.primary);
    const colDefs = cols.map(
      col => `"${col.name}" ${col.getSQLType()}${pkCols.length === 1 && col.primary ? ' PRIMARY KEY' : ''}`,
    );
    if (pkCols.length > 1) {
      colDefs.push(`PRIMARY KEY (${pkCols.map(col => `"${col.name}"`).join(',')})`);
    }
    sqlite.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${colDefs.join(',')})`);
  }
}

function buildTestProviders(opts: {
  openaiConnected?: boolean;
  xdConnected?: boolean;
  openaiAltConnected?: boolean;
  anthropicConnected?: boolean;
} = {}): ProviderView[] {
  const {
    openaiConnected = true,
    xdConnected = true,
    openaiAltConnected = true,
    anthropicConnected = true,
  } = opts;
  return [
    {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      category: 'subscription',
      connected: anthropicConnected,
      agents: ['claude-code'],
      routing: { 'claude-code': { kind: 'api' } },
      models: {
        'claude-code': [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
          { id: 'claude-haiku-4-5', name: 'Claude Haiku Small', efforts: ['low', 'medium'], defaultEffort: 'medium', defaultEnabled: true, contextWindow: 32_000 },
        ],
      },
    },
    {
      id: 'openai',
      name: 'OpenAI',
      source: 'builtin',
      category: 'subscription',
      connected: openaiConnected,
      agents: ['codex'],
      routing: { codex: { kind: 'api' } },
      models: {
        codex: [
          { id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
          { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
        ],
      },
    },
    {
      id: 'xd',
      name: 'Cindy Default',
      source: 'builtin',
      category: 'cloud',
      connected: xdConnected,
      agents: ['claude-code', 'codex', 'pi'],
      routing: { 'claude-code': { kind: 'api' }, codex: { kind: 'api' }, pi: { kind: 'api' } },
      models: {
        'claude-code': [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
        ],
        codex: [
          { id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
          { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
        ],
        pi: [
          { id: 'pi-default-1', name: 'Pi Default 1', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
        ],
      },
    },
    {
      id: 'openai-alt',
      name: 'OpenAI Alt',
      source: 'user',
      category: 'api-key',
      connected: openaiAltConnected,
      agents: ['codex'],
      routing: { codex: { kind: 'api' } },
      models: {
        codex: [
          { id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
          { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
        ],
      },
    },
  ] as unknown as ProviderView[];
}

function sidecarPathForCurrentOwner(): string {
  return path.join(ownerScopedUserDataPath(), 'host-pending-default-switches.v1');
}

function sessionSidecarFilePath(sessionId: string, dir = sidecarPathForCurrentOwner()): string {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return path.join(dir, `${digest}.json`);
}

function readSidecarEntries(dir = sidecarPathForCurrentOwner()): Record<string, {
  targetAgentKind: AgentKind;
  model: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  thinking?: boolean;
  baseline: { agentKind: string; model: string | null; providerId: string | null; updatedAt: number };
}> {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return {};
  const entries: Record<string, {
    targetAgentKind: AgentKind;
    model: string;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    thinking?: boolean;
    baseline: { agentKind: string; model: string | null; providerId: string | null; updatedAt: number };
  }> = {};
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    if (!fs.statSync(filePath).isFile()) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        sessionId?: string;
        committed?: (typeof entries)[string];
      };
      if (parsed.sessionId && parsed.committed) entries[parsed.sessionId] = parsed.committed;
    } catch {}
  }
  return entries;
}

interface LiveSessionStub {
  id: string;
  agentKind: AgentKind;
  model: string;
  effort: string | null;
  fastMode: boolean;
  thinking: boolean;
  contextTokens?: number;
  setModelCalls: Array<{ model: string; opts?: unknown }>;
}

function makeHarness(opts: {
  profileDir: string;
  ownerId: string;
  dbPath: string;
  providers: () => Promise<ProviderView[]> | ProviderView[];
  isHeldForDesktop?: () => boolean;
  profileHoldReason?: () => { reason: string; message: string } | null;
  liveSessions?: Map<string, LiveSessionStub>;
  onPublish?: (event: Record<string, unknown>) => void;
  beforeSelectDelay?: () => Promise<void> | void;
  requireWindowConfirm?: boolean;
  sshProviders?: () => ProviderView[];
}) {
  const sqlite = new Database(opts.dbPath);
  initDbTables(sqlite);
  const baseDb = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  const rawDrizzle = baseDb.drizzle;
  const wrappedDrizzle = opts.beforeSelectDelay
    ? new Proxy(rawDrizzle, {
        get(target, prop, receiver) {
          if (prop === 'select') {
            return (...args: unknown[]) => {
              const fields = args[0] as Record<string, unknown> | undefined;
              const isRestoreBaselineQuery = Boolean(
                fields && typeof fields === 'object' && 'updatedAt' in fields && 'pendingModelChoice' in fields,
              );
              const builder = (target.select as (...a: unknown[]) => unknown)(...args) as {
                from: (...fa: unknown[]) => unknown;
              };
              if (!isRestoreBaselineQuery) return builder;
              const origFrom = builder.from.bind(builder);
              builder.from = (...fa: unknown[]) => {
                const fromChain = origFrom(...fa) as { where: (...wa: unknown[]) => unknown };
                const origWhere = fromChain.where.bind(fromChain);
                fromChain.where = (...wa: unknown[]) => {
                  const whereChain = origWhere(...wa) as { limit: (...la: unknown[]) => Promise<unknown> };
                  const origLimit = whereChain.limit.bind(whereChain);
                  whereChain.limit = async (...la: unknown[]) => {
                    await opts.beforeSelectDelay?.();
                    return origLimit(...la);
                  };
                  return whereChain;
                };
                return fromChain;
              };
              return builder;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      })
    : rawDrizzle;
  const db = opts.beforeSelectDelay
    ? Object.create(baseDb, { drizzle: { get: () => wrappedDrizzle, enumerable: true } }) as typeof baseDb
    : baseDb;
  setCurrentDbClient(db, opts.ownerId);

  const published: Array<Record<string, unknown>> = [];
  const createdMessages: Array<{ sessionId: string; body: Record<string, unknown> }> = [];
  const liveSessions = opts.liveSessions ?? new Map<string, LiveSessionStub>();
  const makeLiveHandle = (entry: LiveSessionStub) => ({
    id: entry.id,
    agentKind: entry.agentKind,
    get model() { return entry.model; },
    isTurnRunning: () => false,
    getEffort: () => entry.effort,
    getFastMode: () => entry.fastMode,
    setEffort: async (next: string | null) => { entry.effort = next; },
    setFastMode: async (next: boolean) => { entry.fastMode = next; },
    setThinkingEnabled: async (next: boolean) => { entry.thinking = next; },
    setModel: async (nextModel: string, callOpts?: unknown) => {
      entry.model = nextModel;
      entry.setModelCalls.push({ model: nextModel, opts: callOpts });
    },
    getUsageSnapshot: () => ({ contextTokens: entry.contextTokens ?? 0, contextWindow: 200_000 }),
  });

  const makerStub = {
    getSession: (id: string) => {
      const entry = liveSessions.get(id);
      return entry ? makeLiveHandle(entry) : undefined;
    },
    getSessionMeta: async (id: string) => {
      const entry = liveSessions.get(id);
      if (entry) {
        return { id, agentKind: entry.agentKind, model: entry.model, effort: entry.effort, fastMode: entry.fastMode };
      }
      const row = sqlite.prepare('SELECT id, agent_kind, model, working_dir, title, permission_mode FROM sessions WHERE id = ?').get(id) as {
        id: string; agent_kind: string; model: string | null; working_dir: string | null; title: string | null; permission_mode: string | null;
      } | undefined;
      return row
        ? { id: row.id, agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind, model: row.model, workDir: row.working_dir, title: row.title, permissionMode: row.permission_mode ?? 'default' }
        : undefined;
    },
    listActiveSessions: () => [...liveSessions.keys()],
    closeSession: async (id: string) => { liveSessions.delete(id); },
    closeSessionIfCurrent: async (session: { id: string }) => { liveSessions.delete(session.id); },
    getCapabilities: () => ({ permissionModes: [{ id: 'default' }] }),
  };

  let pendingHandoffGen = 0;
  const runtime = createHostRuntimeSelection({
    userDataDir: opts.profileDir,
    getMaker: () => makerStub as never,
    getMakerIfReady: () => makerStub as never,
    listProviderViews: async () => opts.providers(),
    getSshCodex: opts.sshProviders
      ? () => ({ listProviders: async () => opts.sshProviders!() } as never)
      : undefined,
    publish: (event: Record<string, unknown>) => {
      published.push(event);
      opts.onPublish?.(event);
    },
    createDbMessage: async (sessionId, body) => {
      createdMessages.push({ sessionId, body: body as unknown as Record<string, unknown> });
      return { id: `msg-${createdMessages.length}`, sessionId, ...(body as object) } as never;
    },
    readStoredSessionContextWindowBudget: async () => null,
    resolveConfiguredContextWindow: (_catalog, _agent, _providerId, model) =>
      model === 'claude-haiku-4-5' ? 32_000 : 200_000,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => ({ mode: 'none' }) as never,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
    pendingHandoff: {
      set: () => { pendingHandoffGen += 1; },
      readGeneration: () => pendingHandoffGen,
      peek: async () => null,
      hasCleanSafetyRebuild: () => false,
    },
    inputQueue: {
      contextRecoveryRollover: () => (opts.requireWindowConfirm ? {
        prepareModelWindowSwitch: async (_sid: string, p: { onConfirmationRequired?: (tokens: number) => void; confirmedTargetPressure?: boolean }) => {
          if (p.confirmedTargetPressure) return 'rebuilt';
          p.onConfirmationRequired?.(150_000);
          return 'confirmation-required';
        },
      } : {}) as never,
      sessionDbAgentKind: (id: string) => {
        const row = sqlite.prepare('SELECT agent_kind FROM sessions WHERE id = ?').get(id) as { agent_kind?: string } | undefined;
        return (row?.agent_kind ?? 'cc') as never;
      },
      isTurnRunning: () => false,
      wakeSession: () => {},
      refreshQueuedRoute: () => {},
      cancelUsageLimitWait: () => {},
      cancelDeferredQuietArchive: () => {},
      discardWorkingDirectoryRecovery: () => {},
      startPorts: () => ({
        buildCreateOptsWithStderr: (o: object) => o as never,
        checkWorkDirExists: async () => true,
        synthesizeOrcaVendorOptionsFromDb: async (_id: string, o: object) => o,
        readSessionExtraDirsFromDb: async () => [],
        readSessionWritableDirsFromDb: async () => [],
        ensureRemoteReadyForSessionStart: async () => ({}),
        bootstrapSession: async (o: Record<string, unknown>) => {
          const id = String(o.id);
          const entry: LiveSessionStub = {
            id,
            agentKind: (o.agentKind ?? 'codex') as AgentKind,
            model: String(o.model ?? 'gpt-5.4'),
            effort: (o.effort as string | null | undefined) ?? null,
            fastMode: Boolean(o.fastMode),
            thinking: Boolean(o.thinking),
            setModelCalls: [],
          };
          liveSessions.set(id, entry);
          return { session: makeLiveHandle(entry) as never };
        },
        broadcastSessionCreated: () => {},
      }),
      recordRuntimeControlError: () => {},
      canSettleTurnControls: () => true,
      retryTurnSettlement: () => {},
      isHeldForDesktop: opts.isHeldForDesktop ?? (() => false),
      profileHoldReason: (opts.profileHoldReason ?? (() => null)) as never,
      profileRouteStartupSignal: () => new AbortController().signal,
      accountSelectionReplay: () => undefined,
    },
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
    botModelChain: {
      readEffectiveBotModelSelection: async () => ({
        chain: [{ harness: 'codex', model: 'gpt-5.4', providerId: null, effort: 'low', fastMode: false }],
        followsCindyDefault: true,
      }),
    },
  });

  return {
    sqlite,
    db,
    runtime,
    published,
    createdMessages,
    liveSessions,
    close: () => {
      sqlite.close();
    },
  };
}

function seedSession(
  sqlite: Database.Database,
  id: string,
  profileDir: string,
  overrides: Partial<{
    source: string;
    agentKind: string;
    model: string;
    providerId: string | null;
    effort: string | null;
    fastMode: number;
    contextTokens: number | null;
    remoteHostId: string | null;
    updatedAt: number;
  }> = {},
) {
  sqlite.prepare(
    `INSERT INTO sessions(id, source, title, status, agent_kind, model, provider_id, effort, fast_mode, context_tokens, remote_host_id, working_dir, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, 1000, ?)`,
  ).run(
    id,
    overrides.source ?? 'chat',
    `Task ${id}`,
    overrides.agentKind ?? 'cc',
    overrides.model ?? 'claude-sonnet-4-6',
    overrides.providerId !== undefined ? overrides.providerId : 'anthropic',
    overrides.effort !== undefined ? overrides.effort : 'medium',
    overrides.fastMode ?? 0,
    overrides.contextTokens !== undefined ? overrides.contextTokens : null,
    overrides.remoteHostId !== undefined ? overrides.remoteHostId : null,
    profileDir,
    overrides.updatedAt ?? 1000,
  );
}

function cleanupSessionStores(sessionIds: string[]) {
  for (const sid of sessionIds) {
    clearSessionProvider(sid);
    setSessionEffort(sid, null);
    setSessionFastMode(sid, false);
  }
}

test('V32-1 property(seed=202612261): explicit-default identity survives setEffort/setFastMode/interleaved mutations across disk, memory, restart, and no-restart dynamic default re-validation without affecting non-default routes', async t => {
  const seed = 202612261;
  const rng = mulberry32(seed);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v32-1-'));
  const dbPath = path.join(profileDir, 'v32-1.sqlite');
  const ownerId = 'owner-v32-1';
  const touchedSessions: string[] = [];

  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);

  let providerState = buildTestProviders();

  t.after(() => {
    cleanupSessionStores(touchedSessions);
    clearCurrentDbClient();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const forcedSid = 'sess-v32-1-forced';
  touchedSessions.push(forcedSid);
  const h1 = makeHarness({ profileDir, ownerId, dbPath, providers: () => providerState });
  seedSession(h1.sqlite, forcedSid, profileDir);

  await h1.runtime.switchAgent({
    sessionId: forcedSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'medium',
    fastMode: false,
  });
  await h1.runtime.setEffort(forcedSid, 'high');
  await h1.runtime.setFastMode(forcedSid, true);

  const memForced = h1.runtime.getPendingSwitchIntent(forcedSid);
  const diskForced = readSidecarEntries()[forcedSid];
  assert.equal(memForced?.effort, 'high', 'forced repro: memory effort must be high');
  assert.equal(memForced?.fastMode, true, 'forced repro: memory fastMode must be true');
  assert.ok(diskForced, 'forced repro: sidecar entry must exist on disk');
  assert.equal(diskForced.effort, 'high', 'forced repro: disk effort must be synced to high after setEffort');
  assert.equal(diskForced.fastMode, true, 'forced repro: disk fastMode must be synced to true after setFastMode');
  h1.close();

  const h1Restart = makeHarness({ profileDir, ownerId, dbPath, providers: () => providerState });
  const restoredForced = await h1Restart.runtime.restoreAndProjectIntent(forcedSid);
  assert.equal(restoredForced?.effort, 'high', 'forced repro: restarted Host must restore effort=high');
  assert.equal(restoredForced?.fastMode, true, 'forced repro: restarted Host must restore fastMode=true');
  assert.equal(restoredForced?.providerId, null, 'forced repro: restarted Host must preserve providerId=null');
  await h1Restart.runtime.applyPendingAgentSwitch(forcedSid);
  const forcedDb = h1Restart.sqlite.prepare('SELECT agent_kind, model, provider_id, effort, fast_mode FROM sessions WHERE id = ?').get(forcedSid) as {
    agent_kind: string; model: string; provider_id: string | null; effort: string | null; fast_mode: number | null;
  };
  assert.equal(forcedDb.agent_kind, 'codex');
  assert.equal(forcedDb.model, 'gpt-5.4');
  assert.equal(forcedDb.provider_id, null);
  assert.equal(forcedDb.effort, 'high');
  assert.equal(forcedDb.fast_mode, 1);
  assert.equal(readSidecarEntries()[forcedSid], undefined, 'forced repro: sidecar must be cleared on disk immediately after apply');
  h1Restart.close();

  const noRestartSid = 'sess-v32-1-no-restart-dyn';
  touchedSessions.push(noRestartSid);
  const hNoRestart = makeHarness({ profileDir, ownerId, dbPath, providers: () => providerState });
  seedSession(hNoRestart.sqlite, noRestartSid, profileDir);
  await hNoRestart.runtime.switchAgent({
    sessionId: noRestartSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'medium',
    fastMode: false,
  });
  await hNoRestart.runtime.setEffort(noRestartSid, 'high');
  await hNoRestart.runtime.setFastMode(noRestartSid, true);

  providerState = buildTestProviders({ openaiConnected: false, xdConnected: false, openaiAltConnected: false });
  await assert.rejects(
    () => hNoRestart.runtime.applyPendingAgentSwitch(noRestartSid),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes('MODEL_SELECTION_UNAVAILABLE') || msg.includes('unavailable');
    },
    'no-restart apply after axis mutations must re-validate dynamic default and refuse when all eligible default providers are off',
  );
  const stillOriginal = hNoRestart.sqlite.prepare('SELECT agent_kind, model FROM sessions WHERE id = ?').get(noRestartSid) as {
    agent_kind: string; model: string;
  };
  assert.equal(stillOriginal.agent_kind, 'cc', 'failed dynamic default apply must not silently switch engine');
  assert.equal(stillOriginal.model, 'claude-sonnet-4-6', 'failed dynamic default apply must not silently switch model');

  providerState = buildTestProviders({ openaiConnected: false, xdConnected: true, openaiAltConnected: false });
  await hNoRestart.runtime.applyPendingAgentSwitch(noRestartSid);
  const afterDynSwitch = hNoRestart.sqlite.prepare('SELECT agent_kind, model, provider_id, effort, fast_mode FROM sessions WHERE id = ?').get(noRestartSid) as {
    agent_kind: string; model: string; provider_id: string | null; effort: string | null; fast_mode: number | null;
  };
  assert.equal(afterDynSwitch.agent_kind, 'codex');
  assert.equal(afterDynSwitch.model, 'gpt-5.4');
  assert.equal(afterDynSwitch.provider_id, null);
  assert.equal(afterDynSwitch.effort, 'high');
  assert.equal(afterDynSwitch.fast_mode, 1);
  assert.equal(readSidecarEntries()[noRestartSid], undefined, 'no-restart apply after axis edits must clear sidecar on disk immediately');
  hNoRestart.close();

  providerState = buildTestProviders();

  const efforts = ['low', 'medium', 'high'] as const;
  for (let round = 0; round < 10; round += 1) {
    const sid = `sess-v32-1-rand-${round}`;
    touchedSessions.push(sid);
    const liveMap = new Map<string, LiveSessionStub>();
    const h = makeHarness({ profileDir, ownerId, dbPath, providers: () => providerState, liveSessions: liveMap });
    seedSession(h.sqlite, sid, profileDir);
    liveMap.set(sid, {
      id: sid,
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
      thinking: false,
      setModelCalls: [],
    });

    let expectedEffort: string = efforts[Math.floor(rng() * efforts.length)]!;
    let expectedFast = rng() > 0.5;
    let expectedThinking: boolean | undefined = rng() > 0.5 ? (rng() > 0.5) : undefined;
    await h.runtime.switchAgent({
      sessionId: sid,
      targetAgentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt-5.4',
      providerId: null,
      effort: expectedEffort,
      fastMode: expectedFast,
      ...(expectedThinking !== undefined ? { thinking: expectedThinking } : {}),
    });

    const stepCount = 3 + Math.floor(rng() * 5);
    for (let step = 0; step < stepCount; step += 1) {
      const op = Math.floor(rng() * 4);
      if (op === 0) {
        expectedEffort = efforts[Math.floor(rng() * efforts.length)]!;
        await h.runtime.setEffort(sid, expectedEffort);
      } else if (op === 1) {
        expectedFast = !expectedFast;
        await h.runtime.setFastMode(sid, expectedFast);
      } else if (op === 2) {
        await h.runtime.setThinkingEnabled(sid, rng() > 0.5);
      } else {
        expectedEffort = efforts[Math.floor(rng() * efforts.length)]!;
        expectedFast = rng() > 0.5;
        if (rng() > 0.5) expectedThinking = rng() > 0.5;
        await h.runtime.switchAgent({
          sessionId: sid,
          targetAgentKind: 'codex',
          agentDeviceId: null,
          model: 'gpt-5.4',
          providerId: null,
          effort: expectedEffort,
          fastMode: expectedFast,
          ...(expectedThinking !== undefined ? { thinking: expectedThinking } : {}),
        });
      }
      const memNow = h.runtime.getPendingSwitchIntent(sid);
      const diskNow = readSidecarEntries()[sid];
      assert.equal(memNow?.effort, expectedEffort, `round=${round} step=${step}: memory effort mismatch`);
      assert.equal(memNow?.fastMode, expectedFast, `round=${round} step=${step}: memory fastMode mismatch`);
      assert.ok(diskNow, `round=${round} step=${step}: disk sidecar missing`);
      assert.equal(diskNow.effort, expectedEffort, `round=${round} step=${step}: disk effort mismatch`);
      assert.equal(diskNow.fastMode, expectedFast, `round=${round} step=${step}: disk fastMode mismatch`);
      assert.equal(diskNow.thinking, expectedThinking, `round=${round} step=${step}: disk thinking mismatch`);
    }
    h.close();

    const hAfter = makeHarness({ profileDir, ownerId, dbPath, providers: () => providerState });
    const projected = await hAfter.runtime.restoreAndProjectIntent(sid);
    assert.equal(projected?.effort, expectedEffort, `round=${round}: restarted effort mismatch`);
    assert.equal(projected?.fastMode, expectedFast, `round=${round}: restarted fastMode mismatch`);
    await hAfter.runtime.applyPendingAgentSwitch(sid);
    const dbRow = hAfter.sqlite.prepare('SELECT agent_kind, model, effort, fast_mode FROM sessions WHERE id = ?').get(sid) as {
      agent_kind: string; model: string; effort: string | null; fast_mode: number | null;
    };
    assert.equal(dbRow.agent_kind, 'codex');
    assert.equal(dbRow.model, 'gpt-5.4');
    assert.equal(dbRow.effort, expectedEffort);
    assert.equal(dbRow.fast_mode, expectedFast ? 1 : 0);
    assert.equal(readSidecarEntries()[sid], undefined);
    hAfter.close();
  }

  const hIsolate = makeHarness({ profileDir, ownerId, dbPath, providers: () => providerState });
  const omittedSid = 'sess-v32-1-omitted';
  const namedSid = 'sess-v32-1-named';
  const botSid = 'sess-v32-1-bot';
  touchedSessions.push(omittedSid, namedSid, botSid);
  seedSession(hIsolate.sqlite, omittedSid, profileDir);
  seedSession(hIsolate.sqlite, namedSid, profileDir);
  seedSession(hIsolate.sqlite, botSid, profileDir, { source: 'bot' });
  hIsolate.sqlite.prepare(
    "INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, hidden_at, current_version, canonical_session_id, created_at, updated_at) VALUES ('bot-v32', 'Bot V32', 'desc', '🤖', 'violet', 'active', NULL, 1, ?, 1000, 1000)",
  ).run(botSid);
  hIsolate.sqlite.prepare(
    "INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at) VALUES ('ver-v32', 'bot-v32', 1, 'concise', '{}', 1000)",
  ).run();
  hIsolate.sqlite.prepare(
    "INSERT INTO bot_session_links(id, bot_id, session_id, profile_version, role, archived_at, created_at) VALUES ('lnk-v32', 'bot-v32', ?, 1, 'canonical', NULL, 1000)",
  ).run(botSid);

  await hIsolate.runtime.switchAgent({
    sessionId: omittedSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    effort: 'medium',
  });
  await hIsolate.runtime.setEffort(omittedSid, 'high');
  assert.equal(readSidecarEntries()[omittedSid], undefined, 'omitted providerId must never be written to Host default sidecar');

  await hIsolate.runtime.switchAgent({
    sessionId: namedSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: 'openai-alt',
    effort: 'medium',
  });
  await hIsolate.runtime.setEffort(namedSid, 'high');
  assert.equal(readSidecarEntries()[namedSid], undefined, 'named provider must never be written to Host default sidecar');
  const namedSql = hIsolate.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(namedSid) as { pending_model_choice: string | null };
  assert.ok(namedSql.pending_model_choice?.includes('openai-alt') && namedSql.pending_model_choice.includes('"high"'), 'named provider must keep using SQLite pending_model_choice');

  await hIsolate.runtime.switchAgent({
    sessionId: botSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    configStaged: true,
    effort: 'low',
  });
  assert.equal(readSidecarEntries()[botSid], undefined, 'companion configStaged switch must never be written to Host default sidecar');
  hIsolate.close();
});

test('V32-2 property(seed=202612262): failed/rejected switchAgent under profileHold, revocation, account switch, or disk failure leaves zero leaked intent in memory/disk, emits zero premature broadcast, and preserves prior valid or concurrent succeeding switches', async t => {
  const seed = 202612262;
  const rng = mulberry32(seed);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v32-2-'));
  const dbPathA = path.join(profileDir, 'v32-2-a.sqlite');
  const dbPathB = path.join(profileDir, 'v32-2-b.sqlite');
  const ownerA = 'owner-v32-2-a';
  const ownerB = 'owner-v32-2-b';
  const touchedSessions: string[] = [];

  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);

  const providers = buildTestProviders();

  t.after(() => {
    cleanupSessionStores(touchedSessions);
    clearCurrentDbClient();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const priorModes = ['none', 'prior-explicit-default', 'prior-named-sqlite'] as const;
  const failModes = ['profile-hold', 'controller-revoked', 'disk-write-error', 'account-switch'] as const;

  let caseIdx = 0;
  for (const priorMode of priorModes) {
    for (const failMode of failModes) {
      caseIdx += 1;
      const sid = `sess-v32-2-c${caseIdx}`;
      touchedSessions.push(sid);
      configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
      commitVolatileAppSession('cloud', ownerA, true);

      let heldForDesktop = false;
      let holdReason: { reason: string; message: string } | null = null;
      let controllerRevoked = false;
      let listProvidersCalls = 0;
      let triggerOnProviderCall = -1;
      let otherOwnerSqlite: Database.Database | null = null;

      const h = makeHarness({
        profileDir,
        ownerId: ownerA,
        dbPath: dbPathA,
        isHeldForDesktop: () => heldForDesktop,
        profileHoldReason: () => holdReason,
        providers: async () => {
          listProvidersCalls += 1;
          if (listProvidersCalls === triggerOnProviderCall) {
            if (failMode === 'profile-hold') {
              if (rng() > 0.5) heldForDesktop = true;
              else holdReason = { reason: 'desktop-active', message: 'Desktop active' };
            } else if (failMode === 'controller-revoked') {
              controllerRevoked = true;
            } else if (failMode === 'account-switch') {
              otherOwnerSqlite = new Database(dbPathB);
              initDbTables(otherOwnerSqlite);
              configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
              commitVolatileAppSession('cloud', ownerB, true);
              setCurrentDbClient(createDbClientForHandle({ db: otherOwnerSqlite, drizzle: drizzle(otherOwnerSqlite) }), ownerB);
            }
          }
          return providers;
        },
      });
      seedSession(h.sqlite, sid, profileDir);

      if (priorMode === 'prior-explicit-default') {
        await h.runtime.switchAgent({
          sessionId: sid,
          targetAgentKind: 'codex',
          agentDeviceId: null,
          model: 'gpt-5.4',
          providerId: null,
          effort: 'medium',
          fastMode: false,
        });
      } else if (priorMode === 'prior-named-sqlite') {
        await h.runtime.switchAgent({
          sessionId: sid,
          targetAgentKind: 'codex',
          agentDeviceId: null,
          model: 'gpt-5.4',
          providerId: 'openai-alt',
          effort: 'low',
          fastMode: false,
        });
      }

      const publishedBefore = h.published.length;
      const diskBefore = readSidecarEntries()[sid];

      let diskBlockerPath: string | null = null;
      let savedSidecarContent: Buffer | null = null;
      if (failMode === 'disk-write-error') {
        const p = sessionSidecarFilePath(sid);
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          savedSidecarContent = fs.readFileSync(p);
          fs.rmSync(p, { force: true });
        }
        fs.mkdirSync(p, { recursive: true });
        diskBlockerPath = p;
      } else {
        triggerOnProviderCall = listProvidersCalls + 1;
      }

      const rejectedModel = 'gpt-5.4-mini';
      const invokeRejected = () => runDeviceLinkInvokeContext(
        {
          controllerDeviceId: 'ctrl-v32',
          controllerName: 'Controller V32',
          ownerSession: true,
          modelSelectionOrigin: 'owner',
          assertSessionModelSelectionAccess: () => {
            if (controllerRevoked) throw new Error('[ACCESS_REVOKED] controller revoked mid-switch');
          },
        } as never,
        () => h.runtime.switchAgent({
          sessionId: sid,
          targetAgentKind: 'codex',
          agentDeviceId: null,
          model: rejectedModel,
          providerId: null,
          effort: 'high',
          fastMode: true,
        }),
      );

      await assert.rejects(
        invokeRejected,
        `case=${priorMode}/${failMode}: rejected switchAgent must throw`,
      );

      const newBroadcasts = h.published.slice(publishedBefore).filter(
        ev => ev.type === 'session_changed' && ev.sessionId === sid
          && (ev.patch as { agentSwitchIntent?: { model?: string } } | undefined)?.agentSwitchIntent?.model === rejectedModel,
      );
      assert.equal(
        newBroadcasts.length,
        0,
        `case=${priorMode}/${failMode}: rejected switchAgent must emit ZERO premature session_changed broadcasts`,
      );

      if (diskBlockerPath) {
        fs.rmSync(diskBlockerPath, { recursive: true, force: true });
        if (savedSidecarContent) fs.writeFileSync(diskBlockerPath, savedSidecarContent);
      }

      heldForDesktop = false;
      holdReason = null;
      controllerRevoked = false;
      const activeOtherDb = otherOwnerSqlite as Database.Database | null;
      if (activeOtherDb) {
        activeOtherDb.close();
        otherOwnerSqlite = null;
        configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
        commitVolatileAppSession('cloud', ownerA, true);
        setCurrentDbClient(h.db, ownerA);
      }

      const memAfter = h.runtime.getPendingSwitchIntent(sid);
      assert.notEqual(
        memAfter?.model,
        rejectedModel,
        `case=${priorMode}/${failMode}: rejected model must never remain in memory`,
      );
      assert.notEqual(
        readSidecarEntries()[sid]?.model,
        rejectedModel,
        `case=${priorMode}/${failMode}: rejected model must never remain on disk`,
      );

      if (priorMode === 'none') {
        assert.equal(memAfter, undefined, `case=none/${failMode}: memory must remain empty`);
        assert.equal(readSidecarEntries()[sid], undefined, `case=none/${failMode}: disk must remain empty`);
        await h.runtime.applyPendingAgentSwitch(sid);
        const row = h.sqlite.prepare('SELECT agent_kind, model FROM sessions WHERE id = ?').get(sid) as { agent_kind: string; model: string };
        assert.equal(row.agent_kind, 'cc', `case=none/${failMode}: lifting restriction must NOT apply rejected switch`);
        assert.equal(row.model, 'claude-sonnet-4-6');
      } else if (priorMode === 'prior-explicit-default') {
        if (failMode === 'account-switch') {
          assert.equal(memAfter, undefined, 'case=prior-explicit-default/account-switch: owner switch resets volatile in-memory cache');
          const restoredPrior = await h.runtime.restoreAndProjectIntent(sid);
          assert.equal(restoredPrior?.model, 'gpt-5.4', 'case=prior-explicit-default/account-switch: prior valid intent restores from disk');
        } else {
          assert.equal(memAfter?.model, 'gpt-5.4', `case=prior-explicit-default/${failMode}: prior valid intent must survive in memory`);
        }
        if (failMode !== 'disk-write-error') {
          assert.deepEqual(readSidecarEntries()[sid], diskBefore, `case=prior-explicit-default/${failMode}: prior valid disk record must stay intact`);
        }
        await h.runtime.applyPendingAgentSwitch(sid);
        const row = h.sqlite.prepare('SELECT agent_kind, model, provider_id, effort FROM sessions WHERE id = ?').get(sid) as {
          agent_kind: string; model: string; provider_id: string | null; effort: string | null;
        };
        assert.equal(row.agent_kind, 'codex');
        assert.equal(row.model, 'gpt-5.4', `case=prior-explicit-default/${failMode}: next turn must apply prior valid gpt-5.4, never rejected gpt-5.4-mini`);
        assert.equal(row.provider_id, null);
        assert.equal(row.effort, 'medium');
      } else {
        if (failMode === 'account-switch') {
          assert.equal(memAfter, undefined, 'case=prior-named-sqlite/account-switch: owner switch resets volatile in-memory cache');
          const restoredPrior = await h.runtime.restoreAndProjectIntent(sid);
          assert.equal(restoredPrior?.model, 'gpt-5.4');
          assert.equal(restoredPrior?.providerId, 'openai-alt');
        } else {
          assert.equal(memAfter?.model, 'gpt-5.4', `case=prior-named-sqlite/${failMode}: prior named intent must survive in memory`);
          assert.equal(memAfter?.providerId, 'openai-alt');
        }
        const sqlRow = h.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null };
        assert.ok(sqlRow.pending_model_choice?.includes('openai-alt'), `case=prior-named-sqlite/${failMode}: SQLite pending_model_choice must remain intact`);
        await h.runtime.applyPendingAgentSwitch(sid);
        const row = h.sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(sid) as {
          agent_kind: string; model: string; provider_id: string | null;
        };
        assert.equal(row.agent_kind, 'codex');
        assert.equal(row.model, 'gpt-5.4');
        assert.equal(row.provider_id, 'openai-alt');
      }
      h.close();

      if (priorMode === 'none') {
        const hRestart = makeHarness({ profileDir, ownerId: ownerA, dbPath: dbPathA, providers: () => providers });
        assert.equal(
          await hRestart.runtime.restoreAndProjectIntent(sid),
          null,
          `case=none/${failMode}: restarted Host must never see rejected intent`,
        );
        hRestart.close();
      }
    }
  }

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);
  const raceSid = 'sess-v32-2-concurrent-race';
  touchedSessions.push(raceSid);
  const firstEntered = createDeferred();
  const releaseFirst = createDeferred();
  let firstRevoked = false;
  let callNum = 0;

  const hRace = makeHarness({
    profileDir,
    ownerId: ownerA,
    dbPath: dbPathA,
    providers: async () => {
      callNum += 1;
      if (callNum === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
        firstRevoked = true;
      }
      return providers;
    },
  });
  seedSession(hRace.sqlite, raceSid, profileDir);

  const rejectedPromise = runDeviceLinkInvokeContext(
    {
      controllerDeviceId: 'ctrl-bad',
      controllerName: 'Ctrl Bad',
      ownerSession: true,
      modelSelectionOrigin: 'owner',
      assertSessionModelSelectionAccess: () => {
        if (firstRevoked) throw new Error('[ACCESS_REVOKED] bad controller revoked');
      },
    } as never,
    () => hRace.runtime.switchAgent({
      sessionId: raceSid,
      targetAgentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt-5.4-mini',
      providerId: null,
      effort: 'low',
    }),
  );

  await firstEntered.promise;
  assert.equal(hRace.runtime.getPendingSwitchIntent(raceSid), undefined, 'in-flight unconfirmed switchAgent must not be observable concurrently');

  const succeedingPromise = hRace.runtime.switchAgent({
    sessionId: raceSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'high',
    fastMode: true,
  });

  releaseFirst.resolve();
  await assert.rejects(rejectedPromise);
  await succeedingPromise;

  assert.equal(hRace.runtime.getPendingSwitchIntent(raceSid)?.model, 'gpt-5.4', 'concurrent failed request must not erase or roll back later succeeding switch');
  assert.equal(readSidecarEntries()[raceSid]?.model, 'gpt-5.4', 'disk sidecar must retain the succeeding switch');
  assert.equal(readSidecarEntries()[raceSid]?.effort, 'high');
  hRace.close();

  const lateHoldSid = 'sess-v32-2-late-hold-on-broadcast';
  touchedSessions.push(lateHoldSid);
  let lateHoldActive = false;
  let observedDiskAtBroadcast: string | undefined;
  let observedMemAtBroadcast: string | undefined;
  const hLateHold = makeHarness({
    profileDir,
    ownerId: ownerA,
    dbPath: dbPathA,
    providers: () => providers,
    profileHoldReason: () => (lateHoldActive ? { reason: 'desktop-lock', message: 'held during broadcast' } : null),
    onPublish: event => {
      if (event.type === 'session_changed' && event.sessionId === lateHoldSid) {
        observedDiskAtBroadcast = readSidecarEntries()[lateHoldSid]?.model;
        observedMemAtBroadcast = hLateHold.runtime.getPendingSwitchIntent(lateHoldSid)?.model;
        lateHoldActive = true;
      }
    },
  });
  seedSession(hLateHold.sqlite, lateHoldSid, profileDir);
  await hLateHold.runtime.switchAgent({
    sessionId: lateHoldSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'high',
  });
  assert.equal(observedDiskAtBroadcast, 'gpt-5.4', 'disk sidecar must already be durably committed before session_changed broadcasts');
  assert.equal(observedMemAtBroadcast, 'gpt-5.4', 'memory intent must already be visible when session_changed broadcasts');
  assert.equal(lateHoldActive, true);
  assert.equal(readSidecarEntries()[lateHoldSid]?.model, 'gpt-5.4', 'late profileHold during post-commit broadcast leaves committed memory and disk consistent');
  hLateHold.close();
});

test('V32-3 property(seed=202612263): immediate disk consistency on apply/clear/cancel/supersede, legal deferred vs rejected setModel sidecar handling, stale cleanup ordering, and A->B & A->B->A restore isolation protecting B valid choice', async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v32-3-'));
  const dbPathA = path.join(profileDir, 'v32-3-a.sqlite');
  const dbPathB = path.join(profileDir, 'v32-3-b.sqlite');
  const ownerA = 'owner-v32-3-a';
  const ownerB = 'owner-v32-3-b';
  const touchedSessions: string[] = [];

  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);

  const providers = buildTestProviders();

  t.after(() => {
    cleanupSessionStores(touchedSessions);
    clearCurrentDbClient();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const applySid = 'sess-v32-3-apply';
  const clearSyncSid = 'sess-v32-3-clear-sync';
  const returnOrigSid = 'sess-v32-3-return-orig';
  const deferredLocalSid = 'sess-v32-3-local-deferred';
  const rejectedSetModelSid = 'sess-v32-3-rejected-setmodel';
  touchedSessions.push(applySid, clearSyncSid, returnOrigSid, deferredLocalSid, rejectedSetModelSid);

  const liveMap = new Map<string, LiveSessionStub>();
  const h = makeHarness({
    profileDir,
    ownerId: ownerA,
    dbPath: dbPathA,
    providers: () => providers,
    liveSessions: liveMap,
    requireWindowConfirm: true,
  });
  seedSession(h.sqlite, applySid, profileDir);
  seedSession(h.sqlite, clearSyncSid, profileDir);
  seedSession(h.sqlite, returnOrigSid, profileDir);
  seedSession(h.sqlite, deferredLocalSid, profileDir, { contextTokens: 150_000 });
  seedSession(h.sqlite, rejectedSetModelSid, profileDir, { contextTokens: 150_000 });
  for (const sid of [deferredLocalSid, rejectedSetModelSid]) {
    liveMap.set(sid, {
      id: sid,
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
      thinking: false,
      contextTokens: 150_000,
      setModelCalls: [],
    });
    setSessionProvider(sid, 'anthropic');
  }

  await h.runtime.switchAgent({
    sessionId: applySid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'high',
    fastMode: true,
  });
  assert.ok(readSidecarEntries()[applySid]);
  await h.runtime.applyPendingAgentSwitch(applySid);
  assert.equal(readSidecarEntries()[applySid], undefined, 'immediately on applyPendingAgentSwitch return (0ms), sidecar entry must already be removed from disk');

  await h.runtime.switchAgent({
    sessionId: clearSyncSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'high',
  });
  assert.ok(readSidecarEntries()[clearSyncSid]);
  await h.runtime.clearIntent(clearSyncSid);
  assert.equal(readSidecarEntries()[clearSyncSid], undefined, 'immediately on awaited clearIntent return (0ms), sidecar entry must be removed from disk');
  assert.equal(h.runtime.getPendingSwitchIntent(clearSyncSid), undefined);

  await h.runtime.switchAgent({
    sessionId: clearSyncSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'medium',
  });
  h.runtime.clearIntent(clearSyncSid);
  const snapRightAfterClear = readSidecarEntries()[clearSyncSid];
  assert.equal(snapRightAfterClear, undefined, 'even synchronous unawaited clearIntent must remove sidecar entry before returning (no crash resurrection)');

  const returnOrigApplyNowSid = 'sess-v32-3-return-orig-applynow';
  touchedSessions.push(returnOrigApplyNowSid);
  seedSession(h.sqlite, returnOrigApplyNowSid, profileDir);
  await h.runtime.switchAgent({
    sessionId: returnOrigSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'high',
  });
  assert.ok(readSidecarEntries()[returnOrigSid]);
  await h.runtime.switchAgent({
    sessionId: returnOrigSid,
    targetAgentKind: 'claude-code',
    agentDeviceId: null,
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic',
  });
  assert.equal(readSidecarEntries()[returnOrigSid], undefined, 'immediately on deferred switching back to original model (0ms), cross-engine sidecar must be removed from disk');

  await h.runtime.switchAgent({
    sessionId: returnOrigApplyNowSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'high',
  });
  assert.ok(readSidecarEntries()[returnOrigApplyNowSid]);
  await h.runtime.switchAgent({
    sessionId: returnOrigApplyNowSid,
    targetAgentKind: 'claude-code',
    agentDeviceId: null,
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic',
    applyNow: true,
  });
  assert.equal(readSidecarEntries()[returnOrigApplyNowSid], undefined, 'immediately on applyNow switching back to original model (0ms via clearIfRevision), sidecar entry must be removed from disk');

  await h.runtime.switchAgent({
    sessionId: deferredLocalSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'high',
  });
  const localDeferredRes = await h.runtime.setModel(deferredLocalSid, 'claude-haiku-4-5', 'anthropic', undefined, undefined);
  assert.equal(localDeferredRes.deferred, true, 'local non-SSH setModel keeps legal deferred same-agent staging semantics');
  assert.equal(localDeferredRes.contextWindowConfirmationRequired, undefined);
  assert.equal(readSidecarEntries()[deferredLocalSid], undefined, 'legal deferred same-agent setModel legitimately replaces prior cross-engine sidecar');

  await h.runtime.switchAgent({
    sessionId: rejectedSetModelSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'high',
    fastMode: true,
  });
  await assert.rejects(
    () => h.runtime.setModel(rejectedSetModelSid, 'claude-haiku-4-5', 'nonexistent-provider', undefined, undefined),
    'invalid setModel must reject without clearing valid pending explicit-default intent',
  );
  assert.equal(h.runtime.getPendingSwitchIntent(rejectedSetModelSid)?.model, 'gpt-5.4', 'rejected setModel must keep pending intent in memory');
  assert.equal(readSidecarEntries()[rejectedSetModelSid]?.model, 'gpt-5.4', 'rejected setModel must NOT wipe sidecar on disk');

  const clearFailSid = 'sess-v32-3-clear-disk-error';
  touchedSessions.push(clearFailSid);
  seedSession(h.sqlite, clearFailSid, profileDir);
  await h.runtime.switchAgent({
    sessionId: clearFailSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'high',
  });
  const sidecarDirClearFail = sidecarPathForCurrentOwner();
  const sidecarFileClearFail = sessionSidecarFilePath(clearFailSid, sidecarDirClearFail);
  const origUnlinkSync = fs.unlinkSync;
  fs.unlinkSync = ((p: fs.PathLike) => {
    if (path.resolve(String(p)) === path.resolve(sidecarFileClearFail)) {
      throw Object.assign(new Error('EACCES: unlink denied'), { code: 'EACCES' });
    }
    return origUnlinkSync.call(fs, p);
  }) as typeof fs.unlinkSync;
  try {
    assert.throws(
      () => h.runtime.clearIntent(clearFailSid),
      'disk delete failure during clearIntent must surface error instead of silently dropping memory while leaving disk dirty',
    );
    assert.equal(h.runtime.getPendingSwitchIntent(clearFailSid)?.model, 'gpt-5.4', 'failed clearIntent must keep memory aligned with disk');
    assert.equal(readSidecarEntries(sidecarDirClearFail)[clearFailSid]?.model, 'gpt-5.4', 'failed clearIntent leaves disk record intact');
  } finally {
    fs.unlinkSync = origUnlinkSync;
  }
  await h.runtime.clearIntent(clearFailSid);
  assert.equal(h.runtime.getPendingSwitchIntent(clearFailSid), undefined);
  assert.equal(readSidecarEntries(sidecarDirClearFail)[clearFailSid], undefined, 'after permissions recover, clearIntent removes disk entry synchronously');
  h.close();

  const hImmediateRestart = makeHarness({
    profileDir,
    ownerId: ownerA,
    dbPath: dbPathA,
    providers: () => providers,
    liveSessions: liveMap,
    requireWindowConfirm: true,
  });
  assert.equal(await hImmediateRestart.runtime.restoreAndProjectIntent(applySid), null, 'applied switch must not resurrect on immediate restart');
  assert.equal(await hImmediateRestart.runtime.restoreAndProjectIntent(clearSyncSid), null, 'clearIntent must not resurrect on immediate restart');
  assert.equal(await hImmediateRestart.runtime.restoreAndProjectIntent(clearFailSid), null, 'recovered clearIntent must not resurrect on immediate restart');
  const restoredReturnOrig = await hImmediateRestart.runtime.restoreAndProjectIntent(returnOrigSid);
  assert.equal(restoredReturnOrig?.targetAgentKind, 'claude-code', 'deferred switch-back must never resurrect cancelled codex sidecar on immediate restart');
  assert.equal(restoredReturnOrig?.model, 'claude-sonnet-4-6');
  assert.equal(await hImmediateRestart.runtime.restoreAndProjectIntent(returnOrigApplyNowSid), null, 'applyNow switch-back via clearIfRevision must not resurrect on immediate restart');
  const restoredAfterRejectedSetModel = await hImmediateRestart.runtime.restoreAndProjectIntent(rejectedSetModelSid);
  assert.equal(restoredAfterRejectedSetModel?.model, 'gpt-5.4', 'non-committed setModel must leave explicit-default switch restorable after immediate restart');
  assert.equal(restoredAfterRejectedSetModel?.effort, 'high');
  assert.equal(restoredAfterRejectedSetModel?.fastMode, true);
  hImmediateRestart.close();

  const wipeSid = 'sess-v32-3-toctou-wipe';
  const injectSid = 'sess-v32-3-toctou-inject';
  const sharedTimestamp = 1_700_000_000_000;
  touchedSessions.push(wipeSid, injectSid);

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);
  const hSeedA = makeHarness({ profileDir, ownerId: ownerA, dbPath: dbPathA, providers: () => providers });
  for (const sid of [wipeSid, injectSid]) {
    seedSession(hSeedA.sqlite, sid, profileDir, { updatedAt: sharedTimestamp });
    await hSeedA.runtime.switchAgent({
      sessionId: sid,
      targetAgentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt-5.4',
      providerId: null,
      effort: 'high',
    });
  }
  const sidecarPathA = sidecarPathForCurrentOwner();
  hSeedA.close();

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
  commitVolatileAppSession('cloud', ownerB, true);
  const hSeedB = makeHarness({ profileDir, ownerId: ownerB, dbPath: dbPathB, providers: () => providers });
  seedSession(hSeedB.sqlite, wipeSid, profileDir, { updatedAt: sharedTimestamp + 9999 });
  seedSession(hSeedB.sqlite, injectSid, profileDir, { updatedAt: sharedTimestamp });
  await hSeedB.runtime.switchAgent({
    sessionId: wipeSid,
    targetAgentKind: 'pi',
    agentDeviceId: null,
    model: 'pi-default-1',
    providerId: null,
    effort: 'medium',
  });
  const sidecarPathB = sidecarPathForCurrentOwner();
  assert.equal(readSidecarEntries(sidecarPathB)[wipeSid]?.model, 'pi-default-1');
  hSeedB.close();

  const runAccountSwitchRestoreRace = async (sid: string) => {
    configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
    commitVolatileAppSession('cloud', ownerA, true);
    let pauseNextSelect = true;
    const selectEntered = createDeferred();
    const releaseSelect = createDeferred();
    const hRace = makeHarness({
      profileDir,
      ownerId: ownerA,
      dbPath: dbPathA,
      providers: () => providers,
      beforeSelectDelay: async () => {
        if (!pauseNextSelect) return;
        pauseNextSelect = false;
        selectEntered.resolve();
        await releaseSelect.promise;
      },
    });
    const restorePromise = hRace.runtime.restorePendingSwitch(sid);
    await selectEntered.promise;

    configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
    commitVolatileAppSession('cloud', ownerB, true);
    const sqliteB = new Database(dbPathB);
    setCurrentDbClient(createDbClientForHandle({ db: sqliteB, drizzle: drizzle(sqliteB) }), ownerB);
    releaseSelect.resolve();
    await restorePromise;

    const ownerBMem = hRace.runtime.getPendingSwitchIntent(sid);
    const ownerBDisk = readSidecarEntries(sidecarPathB)[sid];
    hRace.close();
    sqliteB.close();
    return { ownerBMem, ownerBDisk };
  };

  const raceWipe = await runAccountSwitchRestoreRace(wipeSid);
  assert.equal(raceWipe.ownerBMem, undefined, 'A->B restore must NOT pollute Account B memory');
  assert.equal(raceWipe.ownerBDisk?.targetAgentKind, 'pi', 'A->B stale restore must NEVER delete Account B valid pi-default-1 sidecar');
  assert.equal(raceWipe.ownerBDisk?.model, 'pi-default-1', 'Account B valid pi-default-1 entry must remain intact on disk');

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
  commitVolatileAppSession('cloud', ownerB, true);
  const hRestartB = makeHarness({ profileDir, ownerId: ownerB, dbPath: dbPathB, providers: () => providers });
  const restoredB = await hRestartB.runtime.restoreAndProjectIntent(wipeSid);
  assert.equal(restoredB?.targetAgentKind, 'pi', 'Account B valid pi-default-1 must still restore after Host restart');
  assert.equal(restoredB?.model, 'pi-default-1');
  assert.equal(restoredB?.providerId, null);
  hRestartB.close();

  const raceInject = await runAccountSwitchRestoreRace(injectSid);
  assert.equal(raceInject.ownerBMem, undefined, 'A->B stale restore must NEVER inject Account A codex/gpt-5.4 into Account B memory');
  assert.equal(raceInject.ownerBDisk, undefined, 'Account B sidecar for injectSid must stay untouched');
  assert.equal(readSidecarEntries(sidecarPathA)[injectSid]?.model, 'gpt-5.4', 'Account A sidecar must stay untouched');

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);
  let pauseABA = true;
  const abaEntered = createDeferred();
  const abaRelease = createDeferred();
  const hABA = makeHarness({
    profileDir,
    ownerId: ownerA,
    dbPath: dbPathA,
    providers: () => providers,
    beforeSelectDelay: async () => {
      if (!pauseABA) return;
      pauseABA = false;
      abaEntered.resolve();
      await abaRelease.promise;
    },
  });
  const restoreABA = hABA.runtime.restorePendingSwitch(injectSid);
  await abaEntered.promise;

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
  commitVolatileAppSession('cloud', ownerB, true);
  const sqliteB2 = new Database(dbPathB);
  setCurrentDbClient(createDbClientForHandle({ db: sqliteB2, drizzle: drizzle(sqliteB2) }), ownerB);

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);
  const sqliteA3 = new Database(dbPathA);
  setCurrentDbClient(createDbClientForHandle({ db: sqliteA3, drizzle: drizzle(sqliteA3) }), ownerA);

  await hABA.runtime.switchAgent({
    sessionId: injectSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4-mini',
    providerId: null,
    effort: 'low',
    fastMode: true,
  });
  abaRelease.resolve();
  await restoreABA;

  assert.equal(
    hABA.runtime.getPendingSwitchIntent(injectSid)?.model,
    'gpt-5.4-mini',
    'A->B->A stale restore from previous A generation must NOT overwrite newer selection in new A generation',
  );
  assert.equal(
    readSidecarEntries(sidecarPathA)[injectSid]?.model,
    'gpt-5.4-mini',
    'A->B->A stale restore must NOT overwrite or delete newer disk record in new A generation',
  );

  const staleCleanSid = 'sess-v32-3-stale-clean';
  touchedSessions.push(staleCleanSid);
  seedSession(hABA.sqlite, staleCleanSid, profileDir, { updatedAt: 1000 });
  await hABA.runtime.switchAgent({
    sessionId: staleCleanSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: null,
    effort: 'medium',
  });
  hABA.sqlite.prepare('UPDATE sessions SET updated_at = 2000 WHERE id = ?').run(staleCleanSid);
  hABA.runtime.pendingSwitches.forget(staleCleanSid);

  const staleEntered = createDeferred();
  const staleRelease = createDeferred();
  let pauseStale = true;
  const hStale = makeHarness({
    profileDir,
    ownerId: ownerA,
    dbPath: dbPathA,
    providers: () => providers,
    beforeSelectDelay: async () => {
      if (!pauseStale) return;
      pauseStale = false;
      staleEntered.resolve();
      await staleRelease.promise;
    },
  });
  const staleRestore = hStale.runtime.restorePendingSwitch(staleCleanSid);
  await staleEntered.promise;

  await hStale.runtime.switchAgent({
    sessionId: staleCleanSid,
    targetAgentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4-mini',
    providerId: null,
    effort: 'high',
  });
  staleRelease.resolve();
  await staleRestore;

  assert.equal(hStale.runtime.getPendingSwitchIntent(staleCleanSid)?.model, 'gpt-5.4-mini', 'stale restore waking after newer write must NOT overwrite newer memory intent');
  assert.equal(readSidecarEntries(sidecarPathA)[staleCleanSid]?.model, 'gpt-5.4-mini', 'stale restore cleanup waking after newer write must NOT delete newer disk sidecar record');

  hStale.close();
  hABA.close();
  sqliteB2.close();
  sqliteA3.close();
});
