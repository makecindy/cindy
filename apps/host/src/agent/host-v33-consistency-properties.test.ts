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
import { sessionPatchToRow } from '../../../desktop/src/main/localDb/mapper.js';
import { isSessionSettingsOnlyPatch } from '../../../desktop/src/main/localDb/sessionSettingsOnlyPatch.js';
import { autoRenameSessionTitleInDrizzle } from '../../../desktop/src/main/localDb/autoRenameSessionTitle.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { setSessionEffort, setSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostRuntimeSelection } from './runtime-selection.ts';

const SIDECAR_FILENAME = 'host-pending-default-switches.v1';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function initDbTables(sqlite: Database.Database) {
  sqlite.exec('CREATE TABLE IF NOT EXISTS migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [
    schema.sessions,
    schema.messages,
    schema.botProfiles,
    schema.botProfileVersions,
    schema.botSessionLinks,
    schema.taskTags,
    schema.sessionTaskTags,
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

function buildTestProviders(): ProviderView[] {
  return [
    {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      category: 'subscription',
      connected: true,
      agents: ['claude-code'],
      routing: { 'claude-code': { kind: 'api' } },
      models: {
        'claude-code': [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
          { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', efforts: ['low', 'medium'], defaultEffort: 'medium', defaultEnabled: true, contextWindow: 64_000 },
        ],
      },
    },
    {
      id: 'openai',
      name: 'OpenAI',
      source: 'builtin',
      category: 'subscription',
      connected: true,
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
      connected: true,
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
      connected: true,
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
  return path.join(ownerScopedUserDataPath(), SIDECAR_FILENAME);
}

function sessionSidecarFilePath(sessionId: string, dir = sidecarPathForCurrentOwner()): string {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return path.join(dir, `${digest}.json`);
}

interface SidecarDiskRecord {
  targetAgentKind: AgentKind;
  model: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  thinking?: boolean;
  baseline: { agentKind: string; model: string | null; providerId: string | null; updatedAt: number };
}

function readSidecarEntries(dir = sidecarPathForCurrentOwner()): Record<string, SidecarDiskRecord> {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return {};
  const entries: Record<string, SidecarDiskRecord> = {};
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    if (!fs.statSync(filePath).isFile()) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        sessionId?: string;
        committed?: SidecarDiskRecord;
      };
      if (parsed.sessionId && parsed.committed) entries[parsed.sessionId] = parsed.committed;
    } catch {}
  }
  return entries;
}

function listSidecarTempFiles(dir: string): string[] {
  const targetDir = path.basename(dir) === SIDECAR_FILENAME ? dir : path.join(dir, SIDECAR_FILENAME);
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) return [];
  return fs.readdirSync(targetDir).filter(name => name.endsWith('.tmp'));
}

interface LiveSessionStub {
  id: string;
  agentKind: AgentKind;
  model: string;
  effort: string | null;
  fastMode: boolean;
  thinking: boolean;
}

function makeHarness(opts: {
  profileDir: string;
  ownerId: string;
  dbPath: string;
  providers?: () => Promise<ProviderView[]> | ProviderView[];
  isHeldForDesktop?: () => boolean;
  profileHoldReason?: () => { reason: string; message: string } | null;
  onPublish?: (event: Record<string, unknown>) => void;
  beforeSelect?: (fields?: Record<string, unknown>) => Promise<void> | void;
  afterDrizzlePendingChoiceUpdate?: (setObj: Record<string, unknown>) => Promise<void> | void;
  onSqlitePendingChoiceUpdate?: (sql: string, args: unknown[]) => void;
  afterMemberDatabaseCall?: () => void;
  modelGroups?: {
    projectBinding: () => { selection: { type: 'route'; id: string }; routeName: string; autoSwitch: boolean } | null;
  };
}) {
  const sqlite = new Database(opts.dbPath);
  initDbTables(sqlite);
  if (opts.onSqlitePendingChoiceUpdate) {
    const origPrepare = sqlite.prepare.bind(sqlite);
    const notifyUpdate = opts.onSqlitePendingChoiceUpdate;
    sqlite.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (/UPDATE\s+"?sessions"?\s+SET\s+"?pending_model_choice"?/i.test(sql)) {
        const origRun = stmt.run.bind(stmt);
        stmt.run = ((...args: unknown[]) => {
          const res = origRun(...args);
          if (res.changes > 0) {
            notifyUpdate(sql, args);
          }
          return res;
        }) as typeof stmt.run;
      }
      return stmt;
    }) as typeof sqlite.prepare;
  }

  const baseDb = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  const rawDrizzle = baseDb.drizzle;
  const wrappedDrizzle = (opts.beforeSelect || opts.afterDrizzlePendingChoiceUpdate)
    ? new Proxy(rawDrizzle, {
        get(target, prop, receiver) {
          if (prop === 'select' && opts.beforeSelect) {
            return (...args: unknown[]) => {
              const fields = args[0] as Record<string, unknown> | undefined;
              const builder = (target.select as (...a: unknown[]) => unknown)(...args) as {
                from: (...fa: unknown[]) => unknown;
              };
              const origFrom = builder.from.bind(builder);
              builder.from = (...fa: unknown[]) => {
                const fromChain = origFrom(...fa) as { where: (...wa: unknown[]) => unknown };
                const origWhere = fromChain.where.bind(fromChain);
                fromChain.where = (...wa: unknown[]) => {
                  const whereChain = origWhere(...wa) as { limit: (...la: unknown[]) => Promise<unknown> };
                  const origLimit = whereChain.limit.bind(whereChain);
                  whereChain.limit = async (...la: unknown[]) => {
                    await opts.beforeSelect?.(fields);
                    return origLimit(...la);
                  };
                  return whereChain;
                };
                return fromChain;
              };
              return builder;
            };
          }
          if (prop === 'update' && opts.afterDrizzlePendingChoiceUpdate) {
            return (...args: unknown[]) => {
              const builder = (target.update as (...a: unknown[]) => unknown)(...args) as {
                set: (...sa: unknown[]) => unknown;
              };
              const origSet = builder.set.bind(builder);
              builder.set = (...sa: unknown[]) => {
                const setObj = sa[0] as Record<string, unknown>;
                const setChain = origSet(...sa) as { where: (...wa: unknown[]) => unknown };
                const origWhere = setChain.where.bind(setChain);
                setChain.where = (...wa: unknown[]) => {
                  const whereChain = origWhere(...wa) as { run: (...ra: unknown[]) => Promise<unknown> };
                  const origRun = whereChain.run.bind(whereChain);
                  whereChain.run = async (...ra: unknown[]) => {
                    const res = await origRun(...ra);
                    if (setObj && Object.hasOwn(setObj, 'pendingModelChoice')) {
                      await opts.afterDrizzlePendingChoiceUpdate?.(setObj);
                    }
                    return res;
                  };
                  return whereChain;
                };
                return setChain;
              };
              return builder;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      })
    : rawDrizzle;

  const origWithMemberDatabase = baseDb.withMemberDatabase?.bind(baseDb);
  const db = (opts.beforeSelect || opts.afterDrizzlePendingChoiceUpdate || opts.afterMemberDatabaseCall)
    ? Object.create(baseDb, {
        drizzle: { get: () => wrappedDrizzle, enumerable: true },
        ...(origWithMemberDatabase && opts.afterMemberDatabaseCall
          ? {
              withMemberDatabase: {
                value: <T>(operation: (handle: Database.Database) => T): T => {
                  const res = origWithMemberDatabase(operation);
                  opts.afterMemberDatabaseCall?.();
                  return res;
                },
                enumerable: true,
              },
            }
          : {}),
      }) as typeof baseDb
    : baseDb;
  setCurrentDbClient(db, opts.ownerId);

  const published: Array<Record<string, unknown>> = [];
  const liveSessions = new Map<string, LiveSessionStub>();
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
    setModel: async (nextModel: string) => { entry.model = nextModel; },
    getUsageSnapshot: () => ({ contextTokens: 0, contextWindow: 200_000 }),
  });

  const makerStub = {
    getSession: (id: string) => {
      const entry = liveSessions.get(id);
      return entry ? makeLiveHandle(entry) : undefined;
    },
    getSessionMeta: async (id: string) => {
      const row = sqlite.prepare('SELECT id, agent_kind, model, working_dir, title, permission_mode FROM sessions WHERE id = ?').get(id) as {
        id: string; agent_kind: string; model: string | null; working_dir: string | null; title: string | null; permission_mode: string | null;
      } | undefined;
      return row
        ? { id: row.id, agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind, model: row.model, workDir: row.working_dir, title: row.title, permissionMode: row.permission_mode ?? 'ask' }
        : undefined;
    },
    listActiveSessions: () => [...liveSessions.keys()],
    closeSession: async (id: string) => { liveSessions.delete(id); },
    closeSessionIfCurrent: async (session: { id: string }) => { liveSessions.delete(session.id); },
    getCapabilities: () => ({ permissionModes: [{ id: 'ask' }] }),
  };

  let pendingHandoffGen = 0;
  const runtime = createHostRuntimeSelection({
    userDataDir: opts.profileDir,
    getMaker: () => makerStub as never,
    getMakerIfReady: () => makerStub as never,
    listProviderViews: async () => (opts.providers ? opts.providers() : buildTestProviders()),
    publish: (event: Record<string, unknown>) => {
      published.push(event);
      opts.onPublish?.(event);
    },
    createDbMessage: async (sessionId, body) => {
      const id = String((body as { clientId?: unknown }).clientId ?? `msg-${Date.now()}-${Math.random()}`);
      sqlite.prepare('INSERT INTO messages(id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, sessionId, String(body.role ?? 'assistant'), typeof body.content === 'string' ? body.content : JSON.stringify(body.content), Date.now());
      return { id } as never;
    },
    readStoredSessionContextWindowBudget: async () => null,
    resolveConfiguredContextWindow: (_catalog, _agent, _providerId, model) =>
      model === 'claude-haiku-4-5' ? 64_000 : 200_000,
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
      contextRecoveryRollover: () => ({}) as never,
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
    ...(opts.modelGroups
      ? {
          modelGroups: {
            projectBinding: () => opts.modelGroups!.projectBinding(),
            readFallbackCandidate: async () => null,
            readBeforeSendSessionRow: async () => null,
            evaluateTurnRouting: async () => ({ action: 'keep' as const, reason: 'no-alternative' as const }),
            describeTurnSwitchCause: () => '',
            commitTurnRoutePick: () => {},
          },
        }
      : {}),
  });

  return {
    sqlite,
    db,
    runtime,
    published,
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
    updatedAt: number;
  }> = {},
) {
  const now = overrides.updatedAt ?? 1_700_000_000_000;
  sqlite.prepare(
    `INSERT INTO sessions(id, source, title, status, agent_kind, model, provider_id, effort, fast_mode, working_dir, permission_mode, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, 'ask', ?, ?)`,
  ).run(
    id,
    overrides.source ?? 'desktop',
    `Task ${id}`,
    overrides.agentKind ?? 'cc',
    overrides.model ?? 'claude-sonnet-4-6',
    overrides.providerId !== undefined ? overrides.providerId : 'anthropic',
    overrides.effort !== undefined ? overrides.effort : 'medium',
    overrides.fastMode ?? 0,
    profileDir,
    now,
    now,
  );
  setSessionProvider(id, overrides.providerId !== undefined ? overrides.providerId : 'anthropic');
}

function cleanupStores(sessionIds: string[]) {
  for (const sid of sessionIds) {
    clearSessionProvider(sid);
    setSessionEffort(sid, null);
    setSessionFastMode(sid, false);
  }
}

test('V33-A property(seed=202612221): concurrent multi-session switches, axis edits, replacements, clears, applyNow, stale restores, and real SQLite async-window clears never clobber, resurrect, deadlock, or leak across accounts', async t => {
  const seed = 202612221;
  const rng = mulberry32(seed);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v33-a-'));
  const dbPathA = path.join(profileDir, 'a.sqlite');
  const dbPathB = path.join(profileDir, 'b.sqlite');
  const ownerA = 'owner-v33-a1';
  const ownerB = 'owner-v33-a2';
  const touched: string[] = [];

  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);

  let activeHarness: ReturnType<typeof makeHarness> | null = null;
  t.after(() => {
    cleanupStores(touched);
    clearCurrentDbClient();
    try { activeHarness?.close(); } catch {}
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const sidecarA = sidecarPathForCurrentOwner();
  activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath: dbPathA });

  const pair1 = 'v33a-pair-1';
  const pair2 = 'v33a-pair-2';
  touched.push(pair1, pair2);
  seedSession(activeHarness.sqlite, pair1, profileDir);
  seedSession(activeHarness.sqlite, pair2, profileDir);
  const pairSettled = await Promise.allSettled([
    activeHarness.runtime.switchAgent({ sessionId: pair1, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'high' }),
    activeHarness.runtime.switchAgent({ sessionId: pair2, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null, effort: 'medium' }),
  ]);
  assert.ok(pairSettled.every(r => r.status === 'fulfilled'), 'A1 pair switches must both succeed');
  const pairDisk = readSidecarEntries(sidecarA);
  assert.equal(pairDisk[pair1]?.model, 'gpt-5.4', 'A1 pair: s1 must not be clobbered on disk');
  assert.equal(pairDisk[pair2]?.model, 'pi-default-1', 'A1 pair: s2 must not be clobbered on disk');

  const expectedSidecar = new Map<string, { targetAgentKind: AgentKind; model: string; effort?: string; fastMode?: boolean }>();
  const expectedSqlite = new Map<string, { model: string; providerId: string }>();
  expectedSidecar.set(pair1, { targetAgentKind: 'codex', model: 'gpt-5.4', effort: 'high' });
  expectedSidecar.set(pair2, { targetAgentKind: 'pi', model: 'pi-default-1', effort: 'medium' });

  for (let b = 0; b < 12; b++) {
    const batchSize = 2 + Math.floor(rng() * 4);
    const ops: Array<Promise<unknown>> = [];
    for (let j = 0; j < batchSize; j++) {
      const existingDefaultKeys = [...expectedSidecar.keys()];
      const pick = rng();
      if (pick < 0.45 || existingDefaultKeys.length === 0) {
        const sid = `v33a-b${b}-new-${j}`;
        touched.push(sid);
        seedSession(activeHarness.sqlite, sid, profileDir);
        const useCodex = rng() < 0.55;
        const targetAgentKind: AgentKind = useCodex ? 'codex' : 'pi';
        const model = useCodex ? (rng() < 0.5 ? 'gpt-5.4' : 'gpt-5.4-mini') : 'pi-default-1';
        const effort = (['low', 'medium', 'high'] as const)[Math.floor(rng() * 3)]!;
        const fastMode = useCodex ? rng() < 0.5 : false;
        expectedSidecar.set(sid, { targetAgentKind, model, effort, fastMode });
        ops.push(activeHarness.runtime.switchAgent({
          sessionId: sid,
          targetAgentKind,
          model,
          providerId: null,
          agentDeviceId: null,
          effort,
          fastMode,
        }));
      } else if (pick < 0.65) {
        const sid = existingDefaultKeys[Math.floor(rng() * existingDefaultKeys.length)]!;
        const cur = expectedSidecar.get(sid)!;
        expectedSidecar.delete(sid);
        const nextEffort = (['low', 'medium', 'high'] as const)[Math.floor(rng() * 3)]!;
        const nextFast = cur.targetAgentKind === 'codex' ? !cur.fastMode : false;
        const changeEffort = rng() < 0.5;
        const updated = changeEffort ? { ...cur, effort: nextEffort } : { ...cur, fastMode: nextFast };
        expectedSidecar.set(sid, updated);
        ops.push(
          changeEffort
            ? activeHarness.runtime.setEffort(sid, nextEffort)
            : activeHarness.runtime.setFastMode(sid, nextFast),
        );
      } else if (pick < 0.78) {
        const sid = existingDefaultKeys[Math.floor(rng() * existingDefaultKeys.length)]!;
        expectedSidecar.delete(sid);
        expectedSqlite.set(sid, { model: 'gpt-5.4-mini', providerId: 'openai-alt' });
        ops.push(activeHarness.runtime.switchAgent({
          sessionId: sid,
          targetAgentKind: 'codex',
          model: 'gpt-5.4-mini',
          providerId: 'openai-alt',
          agentDeviceId: null,
          effort: 'high',
        }));
      } else if (pick < 0.9) {
        const sid = existingDefaultKeys[Math.floor(rng() * existingDefaultKeys.length)]!;
        expectedSidecar.delete(sid);
        ops.push(Promise.resolve(activeHarness.runtime.clearIntent(sid)));
      } else {
        const sid = existingDefaultKeys[Math.floor(rng() * existingDefaultKeys.length)]!;
        expectedSidecar.delete(sid);
        ops.push(activeHarness.runtime.switchAgent({
          sessionId: sid,
          targetAgentKind: 'claude-code',
          model: 'claude-sonnet-4-6',
          providerId: 'anthropic',
          agentDeviceId: null,
          applyNow: true,
        }));
      }
    }
    const settled = await Promise.allSettled(ops);
    assert.ok(
      settled.every(r => r.status === 'fulfilled'),
      `batch ${b} failures: ${settled.filter(r => r.status === 'rejected').map(r => String((r as PromiseRejectedResult).reason)).join('; ')}`,
    );
  }

  const diskAfterBatches = readSidecarEntries(sidecarA);
  for (const [sid, exp] of expectedSidecar.entries()) {
    assert.ok(diskAfterBatches[sid], `A1 random batch lost sidecar entry for ${sid}`);
    assert.equal(diskAfterBatches[sid].targetAgentKind, exp.targetAgentKind);
    assert.equal(diskAfterBatches[sid].model, exp.model);
    assert.equal(diskAfterBatches[sid].effort, exp.effort);
    if (exp.fastMode !== undefined) {
      assert.equal(diskAfterBatches[sid].fastMode, exp.fastMode);
    }
    const mem = activeHarness.runtime.projectIntent(sid);
    assert.equal(mem?.model, exp.model, `memory mismatch for ${sid}`);
    assert.equal(mem?.effort, exp.effort, `memory effort mismatch for ${sid}`);
  }
  for (const [sid, exp] of expectedSqlite.entries()) {
    assert.equal(diskAfterBatches[sid], undefined, `replaced session ${sid} must not linger in sidecar`);
    const sqlRow = activeHarness.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null };
    assert.ok(sqlRow.pending_model_choice?.includes(exp.model) && sqlRow.pending_model_choice?.includes(exp.providerId), `SQLite missing replaced choice for ${sid}`);
  }

  const sAxis = 'v33a-axis-race';
  const sNew = 'v33a-axis-new';
  const sStale = 'v33a-stale-restore';
  const sApply = 'v33a-concurrent-apply';
  touched.push(sAxis, sNew, sStale, sApply);
  seedSession(activeHarness.sqlite, sAxis, profileDir);
  seedSession(activeHarness.sqlite, sNew, profileDir);
  seedSession(activeHarness.sqlite, sStale, profileDir, { updatedAt: 1_700_000_000_000 });
  seedSession(activeHarness.sqlite, sApply, profileDir);
  await activeHarness.runtime.switchAgent({ sessionId: sAxis, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'medium', fastMode: false });
  await activeHarness.runtime.switchAgent({ sessionId: sStale, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'low' });
  await activeHarness.runtime.switchAgent({ sessionId: sApply, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null, effort: 'medium' });

  clearCurrentDbClient();
  activeHarness.close();
  activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath: dbPathA });
  activeHarness.sqlite.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(1_700_000_099_000, sStale);
  await activeHarness.runtime.restorePendingSwitch(sAxis);
  await activeHarness.runtime.restorePendingSwitch(sApply);

  const mixedRace = await Promise.allSettled([
    activeHarness.runtime.switchAgent({ sessionId: sNew, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null, effort: 'low' }),
    activeHarness.runtime.setEffort(sAxis, 'high'),
    activeHarness.runtime.restorePendingSwitch(sStale),
    activeHarness.runtime.applyPendingAgentSwitch(sApply),
  ]);
  assert.ok(mixedRace.every(r => r.status === 'fulfilled'), `A2 mixed race failures: ${mixedRace.filter(r => r.status === 'rejected').map(r => String((r as PromiseRejectedResult).reason)).join('; ')}`);

  clearCurrentDbClient();
  activeHarness.close();
  activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath: dbPathA });
  const restoredAxis = await activeHarness.runtime.restoreAndProjectIntent(sAxis);
  const restoredNew = await activeHarness.runtime.restoreAndProjectIntent(sNew);
  const restoredStale = await activeHarness.runtime.restoreAndProjectIntent(sStale);
  const restoredApply = await activeHarness.runtime.restoreAndProjectIntent(sApply);
  assert.equal(restoredAxis?.effort, 'high', 'A2: setEffort must not be clobbered by concurrent switchAgent/restore/apply');
  assert.equal(restoredNew?.model, 'pi-default-1', 'A2: concurrent switchAgent must survive restart');
  assert.equal(restoredStale, null, 'A2: stale session must be cleaned up without resurrecting');
  assert.equal(restoredApply, null, 'A2: applied session must be cleared without resurrecting');

  const sDead = 'v33a-a3-dead';
  const sOther = 'v33a-a3-other';
  const sAxisWindow = 'v33a-a3-axis';
  touched.push(sDead, sOther, sAxisWindow);
  clearCurrentDbClient();
  activeHarness.close();

  let armWindowHook = false;
  let windowHookFired = false;
  let clearedDuringAwait = false;
  activeHarness = makeHarness({
    profileDir,
    ownerId: ownerA,
    dbPath: dbPathA,
    beforeSelect: async (fields) => {
      if (!armWindowHook) return;
      if (!fields || !Object.hasOwn(fields, 'raw')) return;
      armWindowHook = false;
      windowHookFired = true;
      await activeHarness!.runtime.clearIntent(sDead);
      clearedDuringAwait = !readSidecarEntries(sidecarA)[sDead];
      await activeHarness!.runtime.setEffort(sAxisWindow, 'high');
    },
  });
  seedSession(activeHarness.sqlite, sDead, profileDir);
  seedSession(activeHarness.sqlite, sOther, profileDir);
  seedSession(activeHarness.sqlite, sAxisWindow, profileDir);
  await activeHarness.runtime.switchAgent({ sessionId: sDead, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'high' });
  await activeHarness.runtime.switchAgent({ sessionId: sAxisWindow, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'low' });

  armWindowHook = true;
  await activeHarness.runtime.switchAgent({ sessionId: sOther, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null, effort: 'medium' });
  assert.equal(windowHookFired, true, 'A3 hook must actually fire inside basePendingSwitches SQLite read window');
  assert.equal(clearedDuringAwait, true, 'A3 clearIntent(sDead) must remove sDead during sOther await window');

  const diskAfterA3 = readSidecarEntries(sidecarA);
  assert.equal(diskAfterA3[sDead], undefined, 'A3: cleared session sDead must NOT resurrect after sOther commits');
  assert.equal(diskAfterA3[sOther]?.model, 'pi-default-1', 'A3: sOther must be persisted');
  assert.equal(diskAfterA3[sAxisWindow]?.effort, 'high', 'A3: sAxisWindow effort=high must not be overwritten');

  clearCurrentDbClient();
  activeHarness.close();
  activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath: dbPathA });
  assert.equal(await activeHarness.runtime.restoreAndProjectIntent(sDead), null, 'A3 restart: sDead must stay cleared');
  assert.equal((await activeHarness.runtime.restoreAndProjectIntent(sOther))?.model, 'pi-default-1');
  assert.equal((await activeHarness.runtime.restoreAndProjectIntent(sAxisWindow))?.effort, 'high');

  const sCross = 'v33a-cross-acct';
  touched.push(sCross);
  clearCurrentDbClient();
  activeHarness.close();
  configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
  commitVolatileAppSession('cloud', ownerB, true);
  const sidecarB = sidecarPathForCurrentOwner();
  activeHarness = makeHarness({ profileDir, ownerId: ownerB, dbPath: dbPathB });
  seedSession(activeHarness.sqlite, sCross, profileDir);
  await activeHarness.runtime.switchAgent({ sessionId: sCross, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null, effort: 'low' });
  assert.equal(readSidecarEntries(sidecarB)[sCross]?.model, 'pi-default-1');
  assert.equal(readSidecarEntries(sidecarA)[sCross], undefined, 'Account B write must not bleed into Account A sidecar');
  assert.equal(readSidecarEntries(sidecarA)[sOther]?.model, 'pi-default-1', 'Account A sidecar must remain intact');
});

test('V33-B property(seed=202612222): sidecar distinguishes absent vs corrupt JSON vs transient/permission I/O errors across query, pre-read, write, clear, rename, and recovers cleanly without wiping other sessions', async t => {
  const seed = 202612222;
  const rng = mulberry32(seed);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v33-b-'));
  const dbPath = path.join(profileDir, 'b.sqlite');
  const ownerId = 'owner-v33-b';
  const touched: string[] = [];

  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);

  const sidecarPath = sidecarPathForCurrentOwner();
  const origReadFileSync = fs.readFileSync;
  const origWriteFileSync = fs.writeFileSync;
  const origRenameSync = fs.renameSync;
  const origExistsSync = fs.existsSync;
  const origStatSync = fs.statSync;

  let harness = makeHarness({ profileDir, ownerId, dbPath });
  t.after(() => {
    fs.readFileSync = origReadFileSync;
    fs.writeFileSync = origWriteFileSync;
    fs.renameSync = origRenameSync;
    fs.existsSync = origExistsSync;
    fs.statSync = origStatSync;
    cleanupStores(touched);
    clearCurrentDbClient();
    try { harness.close(); } catch {}
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const s1 = 'v33b-keep-1';
  const s2 = 'v33b-keep-2';
  const s3 = 'v33b-target-3';
  const sNamed = 'v33b-named';
  const sPlain = 'v33b-plain';
  touched.push(s1, s2, s3, sNamed, sPlain);
  for (const sid of [s1, s2, s3, sNamed, sPlain]) {
    seedSession(harness.sqlite, sid, profileDir);
  }

  const measureNonDefaultIO = async (fn: () => Promise<unknown>) => {
    const counts = { exists: 0, stat: 0, readFile: 0, writeFile: 0, rename: 0 };
    const isTarget = (p: unknown) => String(p).includes(SIDECAR_FILENAME);
    fs.existsSync = ((p: fs.PathLike) => { if (isTarget(p)) counts.exists++; return origExistsSync.call(fs, p); }) as typeof fs.existsSync;
    fs.statSync = ((p: fs.PathLike, ...a: unknown[]) => { if (isTarget(p)) counts.stat++; return (origStatSync as (...x: unknown[]) => unknown).call(fs, p, ...a); }) as typeof fs.statSync;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => { if (isTarget(p)) counts.readFile++; return (origReadFileSync as (...x: unknown[]) => unknown).call(fs, p, ...a); }) as typeof fs.readFileSync;
    fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => { if (isTarget(p)) counts.writeFile++; return (origWriteFileSync as (...x: unknown[]) => unknown).call(fs, p, ...a); }) as typeof fs.writeFileSync;
    fs.renameSync = ((a: fs.PathLike, b: fs.PathLike) => { if (isTarget(a) || isTarget(b)) counts.rename++; return origRenameSync.call(fs, a, b); }) as typeof fs.renameSync;
    try {
      await fn();
    } finally {
      fs.existsSync = origExistsSync;
      fs.statSync = origStatSync;
      fs.readFileSync = origReadFileSync;
      fs.writeFileSync = origWriteFileSync;
      fs.renameSync = origRenameSync;
    }
    return counts;
  };

  const absentNamedIO = await measureNonDefaultIO(() =>
    harness.runtime.switchAgent({ sessionId: sNamed, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai-alt', agentDeviceId: null }),
  );
  assert.equal(absentNamedIO.exists, 0);
  assert.equal(absentNamedIO.stat, 0);
  assert.equal(absentNamedIO.writeFile, 0);
  assert.equal(absentNamedIO.rename, 0);
  const absentRestoreIO = await measureNonDefaultIO(() => harness.runtime.restorePendingSwitch(sPlain));
  assert.equal(absentRestoreIO.exists, 0);
  assert.equal(absentRestoreIO.stat, 0);
  assert.equal(absentRestoreIO.writeFile, 0);
  assert.equal(absentRestoreIO.rename, 0);

  await harness.runtime.switchAgent({ sessionId: s1, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'high' });
  await harness.runtime.switchAgent({ sessionId: s2, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null, effort: 'medium' });
  assert.ok(readSidecarEntries(sidecarPath)[s1] && readSidecarEntries(sidecarPath)[s2]);

  const countReadsForSwitch = async () => {
    const tmpSid = 'v33b-probe-count';
    touched.push(tmpSid);
    seedSession(harness.sqlite, tmpSid, profileDir);
    const tmpFile = sessionSidecarFilePath(tmpSid, sidecarPath);
    let reads = 0;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => {
      if (path.resolve(String(p)) === path.resolve(tmpFile)) reads += 1;
      return (origReadFileSync as (...x: unknown[]) => unknown).call(fs, p, ...a);
    }) as typeof fs.readFileSync;
    try {
      await harness.runtime.switchAgent({ sessionId: tmpSid, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: null, agentDeviceId: null, effort: 'low' });
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    await harness.runtime.clearIntent(tmpSid);
    return reads;
  };
  const totalSwitchReads = await countReadsForSwitch();
  assert.ok(totalSwitchReads >= 1, 'switchAgent must read sidecar at least once');

  const s1File = sessionSidecarFilePath(s1, sidecarPath);
  const s3File = sessionSidecarFilePath(s3, sidecarPath);
  const ioErrorCodes = ['EIO', 'EACCES', 'EPERM', 'EISDIR'] as const;
  for (let failAt = 1; failAt <= totalSwitchReads; failAt++) {
    const code = ioErrorCodes[(failAt - 1) % ioErrorCodes.length]!;
    const pubBefore = harness.published.length;
    let hits = 0;
    let injected = 0;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => {
      if (path.resolve(String(p)) === path.resolve(s3File)) {
        hits += 1;
        if (hits === failAt) {
          injected += 1;
          throw Object.assign(new Error(`${code}: synthetic read failure`), { code });
        }
      }
      return (origReadFileSync as (...x: unknown[]) => unknown).call(fs, p, ...a);
    }) as typeof fs.readFileSync;
    let caught: unknown = null;
    try {
      await harness.runtime.switchAgent({ sessionId: s3, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: null, agentDeviceId: null, effort: 'low' });
    } catch (error) {
      caught = error;
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(injected, 1, `B1 read fault #${failAt} (${code}) must have been injected`);
    assert.ok(caught instanceof Error, `B1 read fault #${failAt} (${code}) must fail closed instead of treating sidecar as empty`);
    const diskNow = readSidecarEntries(sidecarPath);
    assert.equal(diskNow[s1]?.model, 'gpt-5.4', `B1 fault #${failAt} (${code}) must NOT wipe s1`);
    assert.equal(diskNow[s2]?.model, 'pi-default-1', `B1 fault #${failAt} (${code}) must NOT wipe s2`);
    assert.equal(diskNow[s3], undefined, `B1 fault #${failAt} (${code}) must NOT write s3`);
    assert.equal(harness.runtime.getPendingSwitchIntent(s3), undefined, `B1 fault #${failAt} (${code}) must NOT leave s3 in memory`);
    assert.equal(
      harness.published.slice(pubBefore).filter(ev => ev.sessionId === s3).length,
      0,
      `B1 fault #${failAt} (${code}) must NOT emit premature session_changed for s3`,
    );
  }

  await harness.runtime.switchAgent({ sessionId: s3, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: null, agentDeviceId: null, effort: 'low' });
  assert.equal(readSidecarEntries(sidecarPath)[s1]?.model, 'gpt-5.4');
  assert.equal(readSidecarEntries(sidecarPath)[s2]?.model, 'pi-default-1');
  assert.equal(readSidecarEntries(sidecarPath)[s3]?.model, 'gpt-5.4-mini');

  for (const faultCode of ['EIO', 'EACCES'] as const) {
    let clearInjected = 0;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => {
      if (path.resolve(String(p)) === path.resolve(s3File)) {
        clearInjected += 1;
        throw Object.assign(new Error(`${faultCode}: clear read failed`), { code: faultCode });
      }
      return (origReadFileSync as (...x: unknown[]) => unknown).call(fs, p, ...a);
    }) as typeof fs.readFileSync;
    let clearErr: unknown = null;
    try {
      await harness.runtime.clearIntent(s3);
    } catch (error) {
      clearErr = error;
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.ok(clearInjected >= 1, `B2 clearIntent fault (${faultCode}) must be injected`);
    assert.ok(clearErr instanceof Error, `B2 clearIntent under ${faultCode} must throw instead of falsely succeeding`);
    assert.equal(harness.runtime.getPendingSwitchIntent(s3)?.model, 'gpt-5.4-mini', `B2 failed clearIntent (${faultCode}) must keep memory aligned with disk`);
    assert.equal(readSidecarEntries(sidecarPath)[s3]?.model, 'gpt-5.4-mini', `B2 failed clearIntent (${faultCode}) must preserve disk entry`);
  }

  await harness.runtime.clearIntent(s3);
  assert.equal(harness.runtime.getPendingSwitchIntent(s3), undefined);
  assert.equal(readSidecarEntries(sidecarPath)[s3], undefined);
  assert.equal(readSidecarEntries(sidecarPath)[s1]?.model, 'gpt-5.4');
  assert.equal(readSidecarEntries(sidecarPath)[s2]?.model, 'pi-default-1');

  clearCurrentDbClient();
  harness.close();
  harness = makeHarness({ profileDir, ownerId, dbPath });
  let queryInjected = 0;
  fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => {
    if (path.resolve(String(p)) === path.resolve(s1File)) {
      queryInjected += 1;
      throw Object.assign(new Error('EIO: query read failed'), { code: 'EIO' });
    }
    return (origReadFileSync as (...x: unknown[]) => unknown).call(fs, p, ...a);
  }) as typeof fs.readFileSync;
  await assert.rejects(
    () => harness.runtime.restoreAndProjectIntent(s1),
    'B query under EIO must reject instead of falsely reporting null',
  );
  assert.ok(queryInjected >= 1);
  await assert.rejects(
    () => harness.runtime.applyPendingAgentSwitch(s1),
    'B pre-read in applyPendingAgentSwitch under EIO must fail closed instead of silently running Model A',
  );
  fs.readFileSync = origReadFileSync;
  assert.equal((await harness.runtime.restoreAndProjectIntent(s1))?.model, 'gpt-5.4', 'B query recovery must restore s1');
  assert.equal((await harness.runtime.restoreAndProjectIntent(s2))?.model, 'pi-default-1', 'B query recovery must restore s2');

  const validSnapshotRaw = origReadFileSync.call(fs, s1File, 'utf8');
  const corruptPayloads = [
    '{ truncated json',
    JSON.stringify({ version: 2, sessionId: s1 }),
    JSON.stringify({ version: 1, sessionId: 'wrong-session', committed: {} }),
    JSON.stringify({ version: 1, sessionId: s1, committed: { targetAgentKind: 'invalid', model: 123 } }),
  ];
  for (const payload of corruptPayloads) {
    origWriteFileSync.call(fs, s1File, payload, 'utf8');
    clearCurrentDbClient();
    harness.close();
    harness = makeHarness({ profileDir, ownerId, dbPath });

    let queryCorruptErr: Error | null = null;
    try {
      await harness.runtime.restoreAndProjectIntent(s1);
    } catch (error) {
      queryCorruptErr = error as Error;
    }
    assert.ok(queryCorruptErr instanceof Error, 'corrupt JSON query must fail closed');
    assert.match(queryCorruptErr.message, /corrupt/i, 'corrupt JSON error must be distinct from absent or generic I/O');

    await assert.rejects(
      () => harness.runtime.switchAgent({ sessionId: s1, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: null, agentDeviceId: null }),
      /corrupt/i,
      'corrupt JSON write must not overwrite corrupt file as empty',
    );
    await assert.rejects(
      async () => { await harness.runtime.clearIntent(s1); },
      /corrupt/i,
      'corrupt JSON clearIntent must not report false clear',
    );
    assert.equal(origReadFileSync.call(fs, s1File, 'utf8'), payload, 'corrupt file bytes must remain untouched on failed ops');
  }
  origWriteFileSync.call(fs, s1File, validSnapshotRaw, 'utf8');
  clearCurrentDbClient();
  harness.close();
  harness = makeHarness({ profileDir, ownerId, dbPath });
  assert.equal((await harness.runtime.restoreAndProjectIntent(s1))?.model, 'gpt-5.4');
  assert.equal((await harness.runtime.restoreAndProjectIntent(s2))?.model, 'pi-default-1');

  const origUnlinkSync = fs.unlinkSync;
  for (let i = 0; i < 6; i++) {
    const failRename = i % 2 === 1;
    const sid = rng() < 0.5 ? s3 : s1;
    const isClear = sid === s1 && rng() < 0.5;
    let faultHits = 0;
    if (isClear) {
      fs.unlinkSync = ((p: fs.PathLike) => {
        if (path.resolve(String(p)) === path.resolve(s1File)) {
          faultHits += 1;
          throw Object.assign(new Error('EIO: unlink failed'), { code: 'EIO' });
        }
        return origUnlinkSync.call(fs, p);
      }) as typeof fs.unlinkSync;
    } else if (failRename) {
      fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to).includes(SIDECAR_FILENAME)) {
          faultHits += 1;
          throw Object.assign(new Error('EIO: rename failed'), { code: 'EIO' });
        }
        return origRenameSync.call(fs, from, to);
      }) as typeof fs.renameSync;
    } else {
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => {
        if (String(p).includes(SIDECAR_FILENAME) && String(p).endsWith('.tmp')) {
          faultHits += 1;
          throw Object.assign(new Error('ENOSPC: temp write failed'), { code: 'ENOSPC' });
        }
        return (origWriteFileSync as (...x: unknown[]) => unknown).call(fs, p, ...a);
      }) as typeof fs.writeFileSync;
    }
    const pubBefore = harness.published.length;
    try {
      if (isClear) {
        await assert.rejects(async () => { await harness.runtime.clearIntent(s1); });
      } else {
        await assert.rejects(() =>
          harness.runtime.switchAgent({ sessionId: s3, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: null, agentDeviceId: null, effort: 'high' }),
        );
      }
    } finally {
      fs.writeFileSync = origWriteFileSync;
      fs.renameSync = origRenameSync;
      fs.unlinkSync = origUnlinkSync;
    }
    assert.ok(faultHits >= 1, `write/rename/unlink fault #${i} must actually fire`);
    assert.equal(listSidecarTempFiles(sidecarPath).length, 0, 'temp file must be cleaned up on write/rename fault');
    assert.equal(readSidecarEntries(sidecarPath)[s1]?.model, 'gpt-5.4');
    assert.equal(readSidecarEntries(sidecarPath)[s2]?.model, 'pi-default-1');
    assert.equal(readSidecarEntries(sidecarPath)[s3], undefined);
    assert.equal(harness.runtime.getPendingSwitchIntent(s1)?.model, 'gpt-5.4');
    assert.equal(harness.runtime.getPendingSwitchIntent(s3), undefined);
    assert.equal(harness.published.slice(pubBefore).filter(ev => ev.sessionId === s3).length, 0);
  }

  for (const name of fs.readdirSync(sidecarPath)) {
    fs.rmSync(path.join(sidecarPath, name), { force: true });
  }
  for (let idx = 1; idx <= 512; idx++) {
    const key = `s${String(idx).padStart(3, '0')}`;
    origWriteFileSync.call(
      fs,
      sessionSidecarFilePath(key, sidecarPath),
      `${JSON.stringify({
        version: 1,
        sessionId: key,
        committed: {
          targetAgentKind: 'codex',
          model: 'gpt-5.4',
          effort: 'medium',
          fastMode: false,
          baseline: { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic', updatedAt: 1_700_000_000_000 },
        },
      })}\n`,
      'utf8',
    );
  }
  const s513 = 's513';
  touched.push(s513);
  seedSession(harness.sqlite, s513, profileDir);
  await assert.rejects(
    () => harness.runtime.switchAgent({ sessionId: s513, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null }),
    /PRECONDITION_FAILED/,
    '513th distinct session must reject instead of evicting committed s001',
  );
  const afterCapFail = readSidecarEntries(sidecarPath);
  assert.equal(Object.keys(afterCapFail).length, 512);
  assert.ok(afterCapFail.s001, 'failed write at 512 cap must not evict s001');
  assert.equal(afterCapFail[s513], undefined);

  fs.rmSync(sessionSidecarFilePath('s001', sidecarPath), { force: true });
  await harness.runtime.switchAgent({ sessionId: s513, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null });
  const afterCapOk = readSidecarEntries(sidecarPath);
  assert.equal(Object.keys(afterCapOk).length, 512);
  assert.equal(afterCapOk[s513]?.model, 'pi-default-1');
});

test('V33-C property(seed=202612223): explicit-default <-> named transitions keep SQLite and sidecar atomic under late profileHold, revocation, account switch, disk fault, concurrent Desktop reader, and preserve title-rename updated_at boundary', async t => {
  const seed = 202612223;
  const rng = mulberry32(seed);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v33-c-'));
  const dbPath = path.join(profileDir, 'c.sqlite');
  const dbPathOther = path.join(profileDir, 'c-other.sqlite');
  const ownerA = 'owner-v33-c-a';
  const ownerB = 'owner-v33-c-b';
  const touched: string[] = [];

  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);

  const sidecarA = sidecarPathForCurrentOwner();
  const origWriteFileSync = fs.writeFileSync;
  let activeHarness: ReturnType<typeof makeHarness> | null = null;
  const otherDbHolder: { db: Database.Database | null } = { db: null };
  let desktopReader: Database.Database | null = null;

  t.after(() => {
    fs.writeFileSync = origWriteFileSync;
    cleanupStores(touched);
    clearCurrentDbClient();
    try { desktopReader?.close(); } catch {}
    try { activeHarness?.close(); } catch {}
    try { otherDbHolder.db?.close(); } catch {}
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const faultKinds = ['profileHold', 'revoked', 'accountSwitch', 'diskFault'] as const;
  const directions = ['default-to-named', 'named-to-default'] as const;

  for (let round = 0; round < faultKinds.length * directions.length; round++) {
    const direction = directions[round % directions.length]!;
    const fault = faultKinds[Math.floor(round / directions.length)]!;
    const sid = `v33c-mid-${direction}-${fault}-${round}`;
    touched.push(sid);

    configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
    commitVolatileAppSession('cloud', ownerA, true);

    let held = false;
    let revoked = false;
    let sqlUpdateObserved = false;
    let faultTriggered = false;
    let desktopSawInconsistentSqlite = false;
    let armed = false;

    const triggerFault = () => {
      if (!armed || !sqlUpdateObserved || faultTriggered) return;
      faultTriggered = true;
      armed = false;
      const expectedDesktopSql = direction === 'default-to-named' ? null : priorSqlChoice;
      const desktopRow = desktopReader!.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null };
      if (desktopRow.pending_model_choice !== expectedDesktopSql) {
        desktopSawInconsistentSqlite = true;
      }
      if (fault === 'profileHold') {
        held = true;
      } else if (fault === 'revoked') {
        revoked = true;
      } else if (fault === 'accountSwitch') {
        configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
        commitVolatileAppSession('cloud', ownerB, true);
        otherDbHolder.db = new Database(dbPathOther);
        initDbTables(otherDbHolder.db);
        const otherDb = createDbClientForHandle({ db: otherDbHolder.db, drizzle: drizzle(otherDbHolder.db) });
        setCurrentDbClient(otherDb, ownerB);
      } else if (fault === 'diskFault') {
        throw Object.assign(new Error('ENOSPC: mid-tx sidecar write failed'), { code: 'ENOSPC' });
      }
    };

    activeHarness = makeHarness({
      profileDir,
      ownerId: ownerA,
      dbPath,
      isHeldForDesktop: () => held,
      profileHoldReason: () => (held ? { reason: 'desktop-active', message: 'Desktop active' } : null),
      onSqlitePendingChoiceUpdate: () => {
        if (armed) sqlUpdateObserved = true;
      },
      afterDrizzlePendingChoiceUpdate: () => {
        if (!armed) return;
        sqlUpdateObserved = true;
        triggerFault();
      },
    });
    seedSession(activeHarness.sqlite, sid, profileDir);

    if (direction === 'default-to-named') {
      await activeHarness.runtime.switchAgent({
        sessionId: sid,
        targetAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: null,
        agentDeviceId: null,
        effort: 'medium',
      });
    } else {
      await activeHarness.runtime.switchAgent({
        sessionId: sid,
        targetAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai-alt',
        agentDeviceId: null,
        effort: 'low',
      });
    }
    const priorSqlChoice = (activeHarness.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null }).pending_model_choice;
    const priorSidecar = readSidecarEntries(sidecarA)[sid] ?? null;

    desktopReader = new Database(dbPath, { readonly: true });

    fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => {
      const result = (origWriteFileSync as (...x: unknown[]) => unknown).call(fs, p, ...a);
      if (armed && sqlUpdateObserved && String(p).includes(SIDECAR_FILENAME) && String(p).endsWith('.tmp')) {
        triggerFault();
      }
      return result;
    }) as typeof fs.writeFileSync;

    const pubBefore = activeHarness.published.length;
    armed = true;
    let rejected = false;
    try {
      const targetCall = () =>
        direction === 'default-to-named'
          ? activeHarness!.runtime.switchAgent({
              sessionId: sid,
              targetAgentKind: 'codex',
              model: 'gpt-5.4-mini',
              providerId: 'openai-alt',
              agentDeviceId: null,
              effort: 'high',
            })
          : activeHarness!.runtime.switchAgent({
              sessionId: sid,
              targetAgentKind: 'codex',
              model: 'gpt-5.4-mini',
              providerId: null,
              agentDeviceId: null,
              effort: 'high',
            });

      await runDeviceLinkInvokeContext(
        {
          controllerDeviceId: `ctrl-${round}`,
          channel: 'maker:switch-session-agent',
          controllerName: `Ctrl ${round}`,
          assertSessionModelSelectionAccess: () => {
            if (revoked) throw new Error('[ACCESS_REVOKED] controller revoked');
          },
        },
        targetCall,
      );
    } catch {
      rejected = true;
    } finally {
      armed = false;
      fs.writeFileSync = origWriteFileSync;
      desktopReader.close();
      desktopReader = null;
    }

    assert.equal(sqlUpdateObserved, true, `${direction}/${fault}: SQLite UPDATE must actually have executed inside transition`);
    assert.equal(faultTriggered, true, `${direction}/${fault}: mid-transition fault hook must actually fire`);
    assert.equal(rejected, true, `${direction}/${fault}: switch must reject when fault fires before commit`);
    assert.equal(desktopSawInconsistentSqlite, false, `${direction}/${fault}: concurrent Desktop reader must NEVER observe uncommitted/inconsistent SQLite choice`);
    assert.equal(
      activeHarness.published.slice(pubBefore).filter(ev => ev.sessionId === sid).length,
      0,
      `${direction}/${fault}: rejected switch must NOT emit session_changed`,
    );

    const sqlAfter = (activeHarness.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null }).pending_model_choice;
    const sidecarAfter = readSidecarEntries(sidecarA)[sid] ?? null;
    assert.equal(sqlAfter, priorSqlChoice, `${direction}/${fault}: SQLite pending_model_choice must equal prior valid state`);
    assert.deepEqual(sidecarAfter, priorSidecar, `${direction}/${fault}: sidecar must equal prior valid state`);

    if (fault !== 'accountSwitch') {
      const memAfter = activeHarness.runtime.projectIntent(sid);
      assert.equal(memAfter?.model, 'gpt-5.4', `${direction}/${fault}: in-memory intent must preserve prior model`);
      assert.equal(
        memAfter?.providerId ?? null,
        direction === 'default-to-named' ? null : 'openai-alt',
        `${direction}/${fault}: in-memory providerId must preserve prior provider`,
      );
    }

    held = false;
    revoked = false;
    clearCurrentDbClient();
    activeHarness.close();
    activeHarness = null;
    if (otherDbHolder.db) {
      otherDbHolder.db.close();
      otherDbHolder.db = null;
    }

    configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
    commitVolatileAppSession('cloud', ownerA, true);
    activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath });
    const restoredAfter = await activeHarness.runtime.restoreAndProjectIntent(sid);
    assert.equal(restoredAfter?.model, 'gpt-5.4', `${direction}/${fault}: restart must restore prior valid model, never rejected gpt-5.4-mini`);
    assert.equal(
      restoredAfter?.providerId ?? null,
      direction === 'default-to-named' ? null : 'openai-alt',
      `${direction}/${fault}: restart must restore prior valid provider`,
    );
    await activeHarness.runtime.applyPendingAgentSwitch(sid);
    const landed = activeHarness.sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id = ?').get(sid) as {
      agent_kind: string; model: string; provider_id: string | null;
    };
    assert.equal(landed.agent_kind, 'codex');
    assert.equal(landed.model, 'gpt-5.4', `${direction}/${fault}: next turn must execute prior valid model, NEVER rejected model`);
    assert.equal(landed.provider_id, direction === 'default-to-named' ? null : 'openai-alt');

    clearCurrentDbClient();
    activeHarness.close();
    activeHarness = null;
  }

  for (let i = 0; i < 6; i++) {
    const dir = rng() < 0.5 ? 'default-to-named' : 'named-to-default';
    const sid = `v33c-post-commit-hold-${i}`;
    touched.push(sid);
    configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
    commitVolatileAppSession('cloud', ownerA, true);

    let held = false;
    let armPostCommitHold = false;
    let postCommitFired = false;
    activeHarness = makeHarness({
      profileDir,
      ownerId: ownerA,
      dbPath,
      isHeldForDesktop: () => held,
      profileHoldReason: () => (held ? { reason: 'desktop-active', message: 'Desktop active' } : null),
      afterMemberDatabaseCall: () => {
        if (armPostCommitHold) {
          armPostCommitHold = false;
          postCommitFired = true;
          held = true;
        }
      },
    });
    seedSession(activeHarness.sqlite, sid, profileDir);
    if (dir === 'default-to-named') {
      await activeHarness.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'medium' });
      armPostCommitHold = true;
      await activeHarness.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: 'openai-alt', agentDeviceId: null, effort: 'high' });
      assert.equal(postCommitFired, true, 'post-commit hold hook must fire after atomic commit');
      assert.equal(readSidecarEntries(sidecarA)[sid], undefined, 'post-commit C1: sidecar must already be cleared atomically before hold took effect');
      const sqlCommitted = (activeHarness.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null }).pending_model_choice;
      assert.ok(sqlCommitted?.includes('gpt-5.4-mini') && sqlCommitted?.includes('openai-alt'));
      activeHarness.sqlite.prepare('UPDATE sessions SET pending_model_choice = NULL WHERE id = ?').run(sid);
      held = false;
      clearCurrentDbClient();
      activeHarness.close();
      activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath });
      assert.equal(
        await activeHarness.runtime.restoreAndProjectIntent(sid),
        null,
        'if Desktop cancels committed named switch without bumping updated_at, old sidecar entry must NOT resurrect',
      );
    } else {
      await activeHarness.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai-alt', agentDeviceId: null, effort: 'low' });
      armPostCommitHold = true;
      await activeHarness.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: null, agentDeviceId: null, effort: 'high' });
      assert.equal(postCommitFired, true, 'post-commit hold hook must fire after atomic commit');
      assert.equal(
        (activeHarness.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null }).pending_model_choice,
        null,
        'post-commit C2: SQLite must already be cleared atomically before hold took effect',
      );
      assert.equal(readSidecarEntries(sidecarA)[sid]?.model, 'gpt-5.4-mini', 'post-commit C2: sidecar must already be committed atomically');
      held = false;
      clearCurrentDbClient();
      activeHarness.close();
      activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath });
      const restored = await activeHarness.runtime.restoreAndProjectIntent(sid);
      assert.equal(restored?.model, 'gpt-5.4-mini');
      assert.equal(restored?.providerId, null);
    }
    clearCurrentDbClient();
    activeHarness.close();
    activeHarness = null;
  }

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);
  activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath });
  const sManualTitle = 'v33c-title-manual';
  const sAutoTitle = 'v33c-title-auto';
  touched.push(sManualTitle, sAutoTitle);
  seedSession(activeHarness.sqlite, sManualTitle, profileDir, { updatedAt: 1_700_000_000_000 });
  seedSession(activeHarness.sqlite, sAutoTitle, profileDir, { updatedAt: 1_700_000_000_000 });
  activeHarness.sqlite.prepare('UPDATE sessions SET title_source = ? WHERE id = ?').run('default', sAutoTitle);
  await activeHarness.runtime.switchAgent({ sessionId: sManualTitle, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'high' });
  await activeHarness.runtime.switchAgent({ sessionId: sAutoTitle, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'medium' });

  const titleSettingsOnly = isSessionSettingsOnlyPatch({ title: 'User Renamed' });
  assert.equal(titleSettingsOnly, true);
  assert.equal(Object.hasOwn(sessionPatchToRow({ title: 'User Renamed' }, { bumpUpdatedAt: !titleSettingsOnly }), 'updatedAt'), false);
  activeHarness.sqlite.prepare('UPDATE sessions SET title = ?, title_source = ? WHERE id = ?').run('User Renamed', 'user', sManualTitle);
  await autoRenameSessionTitleInDrizzle(activeHarness.db.drizzle, sAutoTitle, 'Auto Renamed');
  assert.equal((activeHarness.sqlite.prepare('SELECT updated_at FROM sessions WHERE id = ?').get(sManualTitle) as { updated_at: number }).updated_at, 1_700_000_000_000);
  assert.equal((activeHarness.sqlite.prepare('SELECT updated_at FROM sessions WHERE id = ?').get(sAutoTitle) as { updated_at: number }).updated_at, 1_700_000_000_000);

  clearCurrentDbClient();
  activeHarness.close();
  activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath });
  assert.equal((await activeHarness.runtime.restoreAndProjectIntent(sManualTitle))?.model, 'gpt-5.4');
  assert.equal((await activeHarness.runtime.restoreAndProjectIntent(sAutoTitle))?.model, 'gpt-5.4');
  activeHarness.sqlite.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(1_700_000_055_000, sManualTitle);
  clearCurrentDbClient();
  activeHarness.close();
  activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath });
  assert.equal(await activeHarness.runtime.restoreAndProjectIntent(sManualTitle), null);

  for (const dir of directions) {
    for (const fault of ['profileHold', 'revoked'] as const) {
      const sid = `v33c-pre-${dir}-${fault}`;
      touched.push(sid);
      clearCurrentDbClient();
      activeHarness.close();

      let heldPre = false;
      let revokedPre = false;
      let armPre = false;
      let preFired = false;
      activeHarness = makeHarness({
        profileDir,
        ownerId: ownerA,
        dbPath,
        isHeldForDesktop: () => heldPre,
        profileHoldReason: () => (heldPre ? { reason: 'desktop-active', message: 'Desktop active' } : null),
        beforeSelect: (fields) => {
          if (!armPre || !fields || !Object.hasOwn(fields, 'raw')) return;
          armPre = false;
          preFired = true;
          if (fault === 'profileHold') heldPre = true;
          else revokedPre = true;
        },
      });
      seedSession(activeHarness.sqlite, sid, profileDir);
      if (dir === 'default-to-named') {
        await activeHarness.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'medium' });
      } else {
        await activeHarness.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai-alt', agentDeviceId: null, effort: 'low' });
      }
      const beforeSql = (activeHarness.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null }).pending_model_choice;
      const beforeSidecar = readSidecarEntries(sidecarA)[sid] ?? null;
      const pubBefore = activeHarness.published.length;
      armPre = true;
      await assert.rejects(() =>
        runDeviceLinkInvokeContext(
          {
            controllerDeviceId: `pre-${dir}-${fault}`,
            channel: 'maker:switch-session-agent',
            controllerName: 'Pre Ctrl',
            assertSessionModelSelectionAccess: () => {
              if (revokedPre) throw new Error('[ACCESS_REVOKED] pre-commit revoke');
            },
          },
          () => dir === 'default-to-named'
            ? activeHarness!.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: 'openai-alt', agentDeviceId: null })
            : activeHarness!.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: null, agentDeviceId: null }),
        ),
      );
      assert.equal(preFired, true, `pre-commit hook must fire for ${dir}/${fault}`);
      assert.equal(
        (activeHarness.sqlite.prepare('SELECT pending_model_choice FROM sessions WHERE id = ?').get(sid) as { pending_model_choice: string | null }).pending_model_choice,
        beforeSql,
      );
      assert.deepEqual(readSidecarEntries(sidecarA)[sid] ?? null, beforeSidecar);
      assert.equal(activeHarness.published.slice(pubBefore).filter(ev => ev.sessionId === sid).length, 0);
    }
  }
});

test('V33-D property(seed=202612224): clearing remote scheduledModelBaseline via persisted same-engine, cross-engine, or explicit-default landing publishes publishRowRoute once with explicit local agentDeviceId:null and guards no-baseline, wrong-session, failure, revocation, profileHold, supersede, and account switch', async t => {
  const seed = 202612224;
  const rng = mulberry32(seed);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v33-d-'));
  const dbPathA = path.join(profileDir, 'd-a.sqlite');
  const dbPathB = path.join(profileDir, 'd-b.sqlite');
  const ownerA = 'owner-v33-d-a';
  const ownerB = 'owner-v33-d-b';
  const touched: string[] = [];

  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);

  let activeHarness: ReturnType<typeof makeHarness> | null = null;
  const otherDbHolder: { db: Database.Database | null } = { db: null };
  t.after(() => {
    cleanupStores(touched);
    clearCurrentDbClient();
    try { activeHarness?.close(); } catch {}
    try { otherDbHolder.db?.close(); } catch {}
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const routeBinding = { selection: { type: 'route' as const, id: 'fixture-route' }, routeName: 'Fixture', autoSwitch: true };
  let projectedBinding: typeof routeBinding | null = routeBinding;
  let held = false;

  activeHarness = makeHarness({
    profileDir,
    ownerId: ownerA,
    dbPath: dbPathA,
    isHeldForDesktop: () => held,
    profileHoldReason: () => (held ? { reason: 'desktop-active', message: 'Desktop active' } : null),
    modelGroups: { projectBinding: () => projectedBinding },
  });

  const makeRemoteBaseline = (idx: number) => JSON.stringify({
    scopeId: `sched-v33d-${idx}`,
    agentKind: 'codex',
    agentDeviceId: `remote-mac-${idx}`,
    model: 'gpt-5.4',
    providerId: 'openai',
    effort: 'high',
    fastMode: false,
  });

  const makeLocalScheduledBaseline = (idx: number) => JSON.stringify({
    scopeId: `sched-v33d-local-${idx}`,
    agentKind: 'codex',
    agentDeviceId: null,
    model: 'gpt-5.4',
    providerId: 'openai',
    effort: 'medium',
    fastMode: false,
  });

  const routePatchesFor = (events: Array<Record<string, unknown>>, sid: string) =>
    events.filter(
      ev => ev.type === 'session_changed' && ev.sessionId === sid && Object.hasOwn((ev.patch ?? {}) as object, 'agentDeviceId'),
    );
  const publishRowRoutePatchesFor = (events: Array<Record<string, unknown>>, sid: string) =>
    events.filter(ev => {
      if (ev.type !== 'session_changed' || ev.sessionId !== sid) return false;
      const patch = (ev.patch ?? {}) as Record<string, unknown>;
      return Object.hasOwn(patch, 'agentDeviceId') && Object.hasOwn(patch, 'modelGroupBinding');
    });

  const modes = [
    'same-engine-persisted',
    'cross-engine-persisted',
    'cross-engine-local-baseline-omitted-device',
    'cross-engine-explicit-default',
    'no-baseline-persisted',
  ] as const;
  for (let round = 0; round < 15; round++) {
    const mode = modes[round % modes.length]!;
    const sid = `v33d-r${round}-${mode}`;
    const bystanderSid = `v33d-r${round}-bystander`;
    touched.push(sid, bystanderSid);

    seedSession(activeHarness.sqlite, sid, profileDir, {
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });
    seedSession(activeHarness.sqlite, bystanderSid, profileDir, {
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });

    const baselineJson = mode === 'cross-engine-local-baseline-omitted-device'
      ? makeLocalScheduledBaseline(round)
      : makeRemoteBaseline(round);
    const bystanderBaseline = makeRemoteBaseline(round + 1000);
    if (mode !== 'no-baseline-persisted') {
      activeHarness.sqlite.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(baselineJson, sid);
    }
    activeHarness.sqlite.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(bystanderBaseline, bystanderSid);

    projectedBinding = routeBinding;
    const targetSameModel = rng() < 0.5 ? 'claude-haiku-4-5' : 'claude-sonnet-4-6';
    const targetCrossModel = rng() < 0.5 ? 'gpt-5.4-mini' : 'gpt-5.4';
    let expectedModel = targetSameModel;
    const stageEventsStart: number = activeHarness.published.length;

    if (mode === 'same-engine-persisted' || mode === 'no-baseline-persisted') {
      await activeHarness.runtime.setModel(sid, targetSameModel, 'anthropic', undefined, undefined, { useStoredRoute: true });
      expectedModel = targetSameModel;
    } else if (mode === 'cross-engine-persisted') {
      await activeHarness.runtime.switchAgent({
        sessionId: sid,
        targetAgentKind: 'codex',
        model: targetCrossModel,
        providerId: 'openai-alt',
        agentDeviceId: null,
        effort: 'medium',
      });
      expectedModel = targetCrossModel;
    } else if (mode === 'cross-engine-local-baseline-omitted-device') {
      await activeHarness.runtime.switchAgent({
        sessionId: sid,
        targetAgentKind: 'pi',
        model: 'pi-default-1',
        providerId: 'xd',
        effort: 'low',
      });
      expectedModel = 'pi-default-1';
    } else {
      await activeHarness.runtime.switchAgent({
        sessionId: sid,
        targetAgentKind: 'codex',
        model: targetCrossModel,
        providerId: null,
        agentDeviceId: null,
        effort: 'high',
      });
      expectedModel = targetCrossModel;
    }

    assert.equal(
      publishRowRoutePatchesFor(activeHarness.published.slice(stageEventsStart), sid).length,
      0,
      `${mode}: staging must NOT emit premature publishRowRoute before landing`,
    );
    if (mode !== 'no-baseline-persisted') {
      const stagedBaseline: string | null = (activeHarness.sqlite.prepare('SELECT scheduled_model_baseline FROM sessions WHERE id = ?').get(sid) as {
        scheduled_model_baseline: string | null;
      }).scheduled_model_baseline;
      assert.equal(stagedBaseline, baselineJson, `${mode}: staging must NOT prematurely clear scheduledModelBaseline`);
    }

    projectedBinding = null;
    const eventsStart = activeHarness.published.length;
    await activeHarness.runtime.applyPendingAgentSwitch(sid);
    const emitted = activeHarness.published.slice(eventsStart);

    const rowAfter = activeHarness.sqlite.prepare('SELECT model, agent_device_id, scheduled_model_baseline FROM sessions WHERE id = ?').get(sid) as {
      model: string; agent_device_id: string | null; scheduled_model_baseline: string | null;
    };
    const bystanderAfter = activeHarness.sqlite.prepare('SELECT scheduled_model_baseline FROM sessions WHERE id = ?').get(bystanderSid) as {
      scheduled_model_baseline: string | null;
    };
    assert.equal(rowAfter.scheduled_model_baseline, null, `${mode}: scheduledModelBaseline must be cleared after landing`);
    assert.equal(rowAfter.model, expectedModel, `${mode}: DB row model must match landed model`);
    assert.equal(rowAfter.agent_device_id, null, `${mode}: DB row agentDeviceId must remain local null`);
    assert.equal(bystanderAfter.scheduled_model_baseline, bystanderBaseline, `${mode}: bystander session baseline must stay untouched`);
    assert.equal(routePatchesFor(emitted, bystanderSid).length, 0, `${mode}: bystander session must never receive publishRowRoute`);

    const routePatches = routePatchesFor(emitted, sid);
    const publishPatches = publishRowRoutePatchesFor(emitted, sid);
    if (mode === 'no-baseline-persisted') {
      assert.equal(routePatches.length, 0, 'landing without prior scheduledModelBaseline must NOT emit spurious publishRowRoute');
      assert.equal(publishPatches.length, 0, 'landing without prior scheduledModelBaseline must emit zero publishRowRoute projections');
    } else {
      assert.equal(publishPatches.length, 1, `${mode}: clearing remote scheduledModelBaseline must emit publishRowRoute projection exactly once`);
      if (mode === 'same-engine-persisted') {
        assert.equal(routePatches.length, 1, `${mode}: routePatches must contain exactly one explicit local route broadcast`);
      }
      assert.ok(routePatches.length > 0, `${mode}: routePatches must be non-empty`);
      const serialized = JSON.parse(JSON.stringify(routePatches.at(-1)!.patch)) as Record<string, unknown>;
      assert.equal(serialized.agentDeviceId, null, `${mode}: serialized patch must include explicit agentDeviceId:null`);
      assert.equal(serialized.model, expectedModel, `${mode}: serialized patch must include landed model`);
      assert.equal(serialized.modelGroupBinding, null, `${mode}: serialized patch must include modelGroupBinding:null`);
      assert.equal(serialized.modelGroupCurrentBinding, null, `${mode}: serialized patch must include modelGroupCurrentBinding:null`);
      const projectedRow = activeHarness.runtime.sessionRuntimeProjector({
        id: sid,
        agentKind: mode === 'same-engine-persisted' ? 'cc' : (mode === 'cross-engine-local-baseline-omitted-device' ? 'pi' : 'codex'),
        model: rowAfter.model,
        providerId: mode === 'same-engine-persisted'
          ? 'anthropic'
          : (mode === 'cross-engine-local-baseline-omitted-device' ? 'xd' : (mode === 'cross-engine-explicit-default' ? null : 'openai-alt')),
        agentDeviceId: rowAfter.agent_device_id,
        effort: 'medium',
        fastMode: false,
        scheduledModelBaseline: rowAfter.scheduled_model_baseline,
        pendingModelChoice: null,
      } as never);
      assert.equal(Object.hasOwn(projectedRow, 'modelGroupBinding'), false, `${mode}: re-read projection must match cleared binding`);
    }
  }

  for (const failureKind of ['revoked', 'profileHold', 'superseded-before-apply', 'superseded-mid-commit', 'accountSwitch'] as const) {
    const sid = `v33d-guard-${failureKind}`;
    touched.push(sid);
    configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
    commitVolatileAppSession('cloud', ownerA, true);
    clearCurrentDbClient();
    activeHarness.close();
    if (otherDbHolder.db) {
      otherDbHolder.db.close();
      otherDbHolder.db = null;
    }
    held = false;
    projectedBinding = routeBinding;
    activeHarness = makeHarness({
      profileDir,
      ownerId: ownerA,
      dbPath: dbPathA,
      isHeldForDesktop: () => held,
      profileHoldReason: () => (held ? { reason: 'desktop-active', message: 'Desktop active' } : null),
      modelGroups: { projectBinding: () => projectedBinding },
    });
    seedSession(activeHarness.sqlite, sid, profileDir, { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic' });
    const guardBaseline = makeRemoteBaseline(900);
    activeHarness.sqlite.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?').run(guardBaseline, sid);
    await activeHarness.runtime.setModel(sid, 'claude-haiku-4-5', 'anthropic', undefined, undefined, { useStoredRoute: true });

    projectedBinding = null;
    const eventsStart = activeHarness.published.length;
    if (failureKind === 'profileHold') {
      held = true;
      await activeHarness.runtime.applyPendingAgentSwitch(sid);
    } else if (failureKind === 'revoked') {
      await assert.rejects(() =>
        activeHarness!.runtime.applyPendingAgentSwitch(sid, {
          assertRouteCurrent: () => { throw new Error('[ACCESS_REVOKED] controller revoked before landing'); },
        }),
      );
    } else if (failureKind === 'superseded-before-apply') {
      activeHarness.sqlite.prepare('UPDATE sessions SET pending_model_choice = NULL WHERE id = ?').run(sid);
      await activeHarness.runtime.applyPendingAgentSwitch(sid);
    } else if (failureKind === 'superseded-mid-commit') {
      let calls = 0;
      await assert.rejects(() =>
        activeHarness!.runtime.applyPendingAgentSwitch(sid, {
          assertRouteCurrent: () => {
            calls += 1;
            if (calls === 2) {
              activeHarness!.sqlite.prepare('UPDATE sessions SET pending_model_choice = NULL WHERE id = ?').run(sid);
            }
          },
        }),
      );
      assert.ok(calls >= 2, 'superseded-mid-commit must inject DB mutation during landing');
    } else {
      let calls = 0;
      await assert.rejects(() =>
        activeHarness!.runtime.applyPendingAgentSwitch(sid, {
          assertRouteCurrent: () => {
            calls += 1;
            if (calls === 2) {
              configureHostOwner({ userDataDir: profileDir, ownerId: ownerB });
              commitVolatileAppSession('cloud', ownerB, true);
              otherDbHolder.db = new Database(dbPathB);
              initDbTables(otherDbHolder.db);
              setCurrentDbClient(createDbClientForHandle({ db: otherDbHolder.db, drizzle: drizzle(otherDbHolder.db) }), ownerB);
            }
          },
        }),
      );
      assert.ok(calls >= 2, 'accountSwitch must inject owner change during landing');
    }

    const rowAfterFail = activeHarness.sqlite.prepare('SELECT scheduled_model_baseline FROM sessions WHERE id = ?').get(sid) as {
      scheduled_model_baseline: string | null;
    };
    assert.equal(rowAfterFail.scheduled_model_baseline, guardBaseline, `${failureKind}: failed/held landing must NOT clear scheduledModelBaseline`);
    assert.equal(
      routePatchesFor(activeHarness.published.slice(eventsStart), sid).length,
      0,
      `${failureKind}: failed/held landing must emit zero publishRowRoute broadcasts`,
    );
  }

  configureHostOwner({ userDataDir: profileDir, ownerId: ownerA });
  commitVolatileAppSession('cloud', ownerA, true);
  clearCurrentDbClient();
  activeHarness.close();
  if (otherDbHolder.db) {
    otherDbHolder.db.close();
    otherDbHolder.db = null;
  }
  held = false;
  activeHarness = makeHarness({ profileDir, ownerId: ownerA, dbPath: dbPathA });
  const ctrlSid = 'v33d-control-rev-guard';
  touched.push(ctrlSid);
  seedSession(activeHarness.sqlite, ctrlSid, profileDir, { agentKind: 'acp', model: 'offline-model', providerId: 'acp-plugin:fixture:offline' });
  const sidecarPath = sidecarPathForCurrentOwner();
  const ctrlRes1 = await activeHarness.runtime.setSessionRuntimeForControl(
    { targetSessionId: ctrlSid, expectedGeneration: 0, patch: { harness: 'claude-code', agentDeviceId: null, model: 'claude-sonnet-4-6', providerId: 'anthropic' } },
    () => {},
  );
  assert.equal(ctrlRes1.ok, true, `setSessionRuntimeForControl must not false-CONFLICT on staging revision: ${JSON.stringify(ctrlRes1)}`);
  assert.equal(activeHarness.runtime.pendingSwitches.get(ctrlSid)?.targetAgentKind, 'claude-code');

  const ctrlSidecarSid = 'v33d-control-clears-sidecar';
  touched.push(ctrlSidecarSid);
  seedSession(activeHarness.sqlite, ctrlSidecarSid, profileDir, { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic' });
  await activeHarness.runtime.switchAgent({ sessionId: ctrlSidecarSid, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'high' });
  assert.equal(readSidecarEntries(sidecarPath)[ctrlSidecarSid]?.model, 'gpt-5.4');
  const genBeforeCtrl = (await activeHarness.runtime.readSessionRuntimeProfiles(ctrlSidecarSid))?.control.generation ?? 0;
  const ctrlRes2 = await activeHarness.runtime.setSessionRuntimeForControl(
    { targetSessionId: ctrlSidecarSid, expectedGeneration: genBeforeCtrl, patch: { harness: 'pi', agentDeviceId: null, model: 'pi-default-1', providerId: 'xd' } },
    () => {},
  );
  assert.equal(ctrlRes2.ok, true, `setSessionRuntimeForControl replacing explicit-default sidecar must succeed: ${JSON.stringify(ctrlRes2)}`);
  assert.equal(readSidecarEntries(sidecarPath)[ctrlSidecarSid], undefined, 'setSessionRuntimeForControl must clear superseded explicit-default sidecar');
});
