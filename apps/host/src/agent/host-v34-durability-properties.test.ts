import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { ProviderView } from '@cindy/model-providers';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { setSessionEffort, setSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
import { createAgentHandoffPendingRegistry } from '../../../desktop/src/main/maker-ipc/agentHandoff.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostRuntimeSelection } from './runtime-selection.ts';

const SIDECAR_DIR_NAME = 'host-pending-default-switches.v1';
const HERE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE_DIR, '../../../..');
const CRASH_CHILD_PATH = path.resolve(HERE_DIR, '../test-support/host-v34-crash-child.mjs');

function makePrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(next: () => number, items: readonly T[]): T {
  return items[Math.floor(next() * items.length)]!;
}

function sessionSidecarPath(sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return path.join(ownerScopedUserDataPath(), SIDECAR_DIR_NAME, `${digest}.json`);
}

function existingSidecarFile(sessionId: string): string | null {
  const perSession = sessionSidecarPath(sessionId);
  if (fs.existsSync(perSession)) return perSession;
  const legacy = path.join(ownerScopedUserDataPath(), `${SIDECAR_DIR_NAME}.json`);
  if (fs.existsSync(legacy)) return legacy;
  return null;
}

function makeProviders(): ProviderView[] {
  return [
    {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      connected: true,
      agents: ['claude-code'],
      routing: { 'claude-code': { kind: 'api' } },
      models: {
        'claude-code': [
          {
            id: 'claude-sonnet-4-6',
            name: 'Sonnet',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            contextWindow: 200_000,
          },
          {
            id: 'claude-haiku-4-5',
            name: 'Haiku',
            efforts: ['low', 'medium'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            contextWindow: 64_000,
          },
        ],
      },
    },
    {
      id: 'openai',
      name: 'OpenAI',
      source: 'builtin',
      connected: true,
      agents: ['codex'],
      routing: { codex: { kind: 'api' } },
      models: {
        codex: [
          {
            id: 'gpt-5.4',
            name: 'GPT 5.4',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            supportsFastMode: true,
            contextWindow: 200_000,
          },
          {
            id: 'gpt-5.4-mini',
            name: 'GPT 5.4 Mini',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            supportsFastMode: true,
            contextWindow: 200_000,
          },
        ],
      },
    },
    {
      id: 'xd',
      name: 'Cindy Default',
      source: 'builtin',
      connected: true,
      agents: ['claude-code', 'codex', 'pi'],
      routing: { 'claude-code': { kind: 'api' }, codex: { kind: 'api' }, pi: { kind: 'api' } },
      models: {
        'claude-code': [
          {
            id: 'claude-sonnet-4-6',
            name: 'Sonnet',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            contextWindow: 200_000,
          },
        ],
        codex: [
          {
            id: 'gpt-5.4',
            name: 'GPT 5.4',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            supportsFastMode: true,
            contextWindow: 200_000,
          },
          {
            id: 'gpt-5.4-mini',
            name: 'GPT 5.4 Mini',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            supportsFastMode: true,
            contextWindow: 200_000,
          },
        ],
        pi: [
          {
            id: 'pi-default-1',
            name: 'Pi 1',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            contextWindow: 200_000,
          },
          {
            id: 'pi-disabled-model',
            name: 'Pi Disabled',
            efforts: ['low', 'medium'],
            defaultEffort: 'medium',
            defaultEnabled: false,
            disabled: true,
            contextWindow: 200_000,
          },
        ],
      },
    },
    {
      id: 'openai-alt',
      name: 'OpenAI Alt',
      source: 'user',
      connected: true,
      agents: ['codex'],
      routing: { codex: { kind: 'api' } },
      models: {
        codex: [
          {
            id: 'gpt-5.4',
            name: 'GPT 5.4',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            supportsFastMode: true,
            contextWindow: 200_000,
          },
          {
            id: 'gpt-5.4-mini',
            name: 'GPT 5.4 Mini',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            defaultEnabled: true,
            supportsFastMode: true,
            contextWindow: 200_000,
          },
        ],
      },
    },
  ] as unknown as ProviderView[];
}

function initTables(sqlite: InstanceType<typeof Database>): void {
  sqlite.exec('CREATE TABLE IF NOT EXISTS migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [
    schema.sessions, schema.messages, schema.botDelegations, schema.botProfiles,
    schema.botProfileVersions, schema.botRuntimeSnapshots, schema.botSessionLinks,
    schema.mediaBlobs, schema.mediaRefs, schema.orcaTeams, schema.orcaWorkers,
    schema.projectAliases, schema.recentWorkdirs, schema.schedules, schema.scheduleRuns,
    schema.scheduleSessionLatestRuns, schema.sessionImports, schema.agentInputQueueSnapshots,
    schema.taskTags, schema.sessionTaskTags,
  ]) {
    const cols = Object.values(getTableColumns(table));
    const pkCols = cols.filter((c) => c.primary);
    const defs = cols.map((c) => `"${c.name}" ${c.getSQLType()}${pkCols.length === 1 && c.primary ? ' PRIMARY KEY' : ''}`);
    if (pkCols.length > 1) defs.push(`PRIMARY KEY (${pkCols.map((c) => `"${c.name}"`).join(',')})`);
    sqlite.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${defs.join(',')})`);
  }
}

function openSqlite(
  ownerId: string,
  dbPath: string,
  opts: {
    journalMode?: 'WAL' | 'DELETE';
    wrapWithMemberDatabase?: (sqlite: InstanceType<typeof Database>, op: (db: InstanceType<typeof Database>) => unknown) => unknown;
  } = {},
) {
  const sqlite = new Database(dbPath);
  if (opts.journalMode) sqlite.pragma(`journal_mode = ${opts.journalMode}`);
  initTables(sqlite);
  const rawDrizzle = drizzle(sqlite, { schema });
  const baseDb = createDbClientForHandle({ db: sqlite, drizzle: rawDrizzle });
  const db = opts.wrapWithMemberDatabase
    ? Object.create(baseDb, {
        withMemberDatabase: {
          value: (operation: (db: InstanceType<typeof Database>) => unknown) =>
            opts.wrapWithMemberDatabase!(sqlite, operation),
          enumerable: true,
        },
      })
    : baseDb;
  setCurrentDbClient(db, ownerId);
  return { sqlite, db };
}

function seedSession(
  sqlite: InstanceType<typeof Database>,
  id: string,
  profileDir: string,
  overrides: {
    agentKind?: string;
    model?: string;
    providerId?: string | null;
    effort?: string;
    updatedAt?: number;
  } = {},
): void {
  const now = overrides.updatedAt ?? 1_700_000_000_000;
  sqlite.prepare(
    `INSERT INTO sessions(id,title,status,source,agent_kind,model,provider_id,effort,fast_mode,working_dir,permission_mode,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    `Task ${id}`,
    'active',
    'desktop',
    overrides.agentKind ?? 'cc',
    overrides.model ?? 'claude-sonnet-4-6',
    overrides.providerId !== undefined ? overrides.providerId : 'anthropic',
    overrides.effort ?? 'medium',
    0,
    profileDir,
    'ask',
    now,
    now,
  );
  setSessionProvider(id, overrides.providerId !== undefined ? overrides.providerId : 'anthropic');
}

function cleanupStores(sids: readonly string[]): void {
  for (const sid of sids) {
    clearSessionProvider(sid);
    setSessionEffort(sid, null);
    setSessionFastMode(sid, false);
  }
}

function bootRuntime(
  sqlite: InstanceType<typeof Database>,
  profileDir: string,
  opts: {
    isHeldForDesktop?: () => boolean;
    profileHoldReason?: () => { reason: 'desktop-active'; message: string } | null;
    onPublish?: (ev: Record<string, unknown>) => void;
  } = {},
) {
  const published: Record<string, unknown>[] = [];
  const warnings: unknown[] = [];
  const live = new Map<string, unknown>();
  const runtime = createHostRuntimeSelection({
    getMaker: () => ({
      getSession: (id: string) => live.get(id),
      getSessionMeta: async (id: string) => {
        const row = sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
        return row ? {
          id: row.id,
          agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind,
          model: row.model,
          workDir: row.working_dir,
          title: row.title,
          permissionMode: row.permission_mode ?? 'ask',
        } : null;
      },
      listActiveSessions: () => [...live.values()],
      closeSession: async (id: string) => { live.delete(id); },
      closeSessionIfCurrent: async (s: { id?: string }) => { if (s?.id) live.delete(s.id); },
      getCapabilities: () => ({ permissionModes: [{ id: 'ask' }] }),
    }) as never,
    getMakerIfReady: () => null,
    publish: (ev) => {
      published.push(ev);
      opts.onPublish?.(ev);
    },
    createDbMessage: async (sid, body) => {
      const id = (body.clientId as string | undefined) ?? `m-${Date.now()}-${Math.random()}`;
      sqlite.prepare('INSERT INTO messages(id,session_id,role,content,created_at) VALUES (?,?,?,?,?)')
        .run(id, sid, body.role, typeof body.content === 'string' ? body.content : JSON.stringify(body.content), Date.now());
      return { id };
    },
    pendingHandoff: createAgentHandoffPendingRegistry(async () => null),
    listProviderViews: async () => makeProviders(),
    userDataDir: profileDir,
    resolveConfiguredContextWindow: (_c, _a, _p, m) => m === 'claude-haiku-4-5' ? 64_000 : 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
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
        buildCreateOptsWithStderr: (o: unknown) => o,
        synthesizeOrcaVendorOptionsFromDb: async (_id: string, o: unknown) => o,
        readSessionExtraDirsFromDb: async () => [],
        readSessionWritableDirsFromDb: async () => [],
        checkWorkDirExists: async () => ({ exists: true }),
        ensureRemoteReadyForSessionStart: async () => undefined,
        bootstrapSession: async () => ({ session: null }),
        broadcastSessionCreated: () => {},
      }),
      contextRecoveryRollover: () => ({ clear: () => {}, cancel: () => {} }) as never,
      profileRouteStartupSignal: () => new AbortController().signal,
      accountSelectionReplay: () => undefined,
      isHeldForDesktop: () => opts.isHeldForDesktop ? opts.isHeldForDesktop() : false,
      profileHoldReason: () => opts.profileHoldReason ? opts.profileHoldReason() : null,
      cancelUsageLimitWait: () => {},
      recordRuntimeControlError: () => {},
    } as never,
    log: {
      debug() {},
      info() {},
      warn(msg: unknown, meta?: unknown) { warnings.push({ msg, meta }); },
      error(msg: unknown, meta?: unknown) { warnings.push({ level: 'error', msg, meta }); },
    } as never,
  });
  return { runtime, published, warnings };
}

function isInDoubtError(error: unknown): boolean {
  const err = error as { code?: unknown; hostSidecarErrorKind?: unknown; message?: unknown } | null;
  return Boolean(
    err
    && err.hostSidecarErrorKind === 'in-doubt'
    && (err.code === 'PRECONDITION_FAILED' || String(err.message ?? '').includes('PRECONDITION_FAILED')),
  );
}

test('V34-1 property(seed=202612225): real child-process crash (WAL/DELETE, both windows), SQLITE_FULL/ENOSPC/profileHold, nested tx, pre-boot Desktop cancel, repeated restarts, same-session updates, and 512 cap never lose committed choices or execute uncommitted choices', async () => {
  const next = makePrng(202612225);

  for (const journalMode of ['WAL', 'DELETE'] as const) {
    for (const direction of ['default-to-named', 'named-to-default'] as const) {
      for (const crashWindow of ['before-commit', 'after-commit'] as const) {
        const key = `${journalMode}_${direction}_${crashWindow}`;
        const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `cindy-v34-crash-${key}-`));
        const dbPath = path.join(profileDir, 'crash.sqlite');
        const ownerId = `owner-v34-${key}`;
        const sid = `sid-v34-${key}`;
        const siblingSid = `sib-v34-${key}`;
        try {
          const res = spawnSync(
            process.execPath,
            [
              '--import', './apps/host/src/loaders/test-region.mjs',
              '--import', 'tsx',
              '--import', './apps/host/src/loaders/register-raw.mjs',
              CRASH_CHILD_PATH,
              REPO_ROOT, profileDir, dbPath, ownerId, sid, direction, journalMode, crashWindow,
            ],
            { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
          );
          assert.equal(res.status, 99, `${key}: child must exit 99, stderr=${res.stderr}`);

          configureAppDataDir(profileDir);
          configureUserDataDir(profileDir);
          configureHostOwner({ userDataDir: profileDir, ownerId });
          commitVolatileAppSession('cloud', ownerId, true);
          const sfPath = existingSidecarFile(sid) ?? sessionSidecarPath(sid);
          const hasSidecarEvidence = fs.existsSync(sfPath);
          const rawBeforeBoot = hasSidecarEvidence ? fs.readFileSync(sfPath, 'utf8') : '';

          let active: ReturnType<typeof openSqlite> | null = null;
          let prebootActive: ReturnType<typeof openSqlite> | null = null;
          try {
          active = openSqlite(ownerId, dbPath, { journalMode });
          seedSession(active.sqlite, siblingSid, profileDir);

          if (direction === 'named-to-default' && crashWindow === 'before-commit') {
            const dbCopyPath = path.join(profileDir, 'preboot-cancel.sqlite');
            const sfCopyRaw = rawBeforeBoot;
            await active.sqlite.backup(dbCopyPath);
            active.sqlite.close();
            clearCurrentDbClient();

            const prebootSqlite = new Database(dbCopyPath);
            prebootSqlite.pragma(`journal_mode = ${journalMode}`);
            const beforeCancel = prebootSqlite.prepare('SELECT pending_model_choice, updated_at FROM sessions WHERE id=?').get(sid) as {
              pending_model_choice: string | null;
              updated_at: number;
            };
            assert.ok(beforeCancel.pending_model_choice?.includes('gpt-5.4') && !beforeCancel.pending_model_choice?.includes('gpt-5.4-mini'));
            prebootSqlite.prepare('UPDATE sessions SET pending_model_choice = NULL WHERE id=?').run(sid);
            prebootSqlite.close();

            prebootActive = openSqlite(ownerId, dbCopyPath, { journalMode });
            const rtPreboot = bootRuntime(prebootActive.sqlite, profileDir);
            const pubStart = rtPreboot.published.length;
            await assert.rejects(
              () => rtPreboot.runtime.restoreAndProjectIntent(sid),
              (err) => isInDoubtError(err),
              `${key}: pre-boot Desktop cancel must fail closed as in-doubt`,
            );
            assert.equal(rtPreboot.published.length, pubStart, `${key}: uncommitted choice must not broadcast`);
            await assert.rejects(
              () => rtPreboot.runtime.applyPendingAgentSwitch(sid),
              (err) => isInDoubtError(err),
              `${key}: applyPendingAgentSwitch must refuse uncommitted in-doubt choice`,
            );
            const rowAfterPreboot = prebootActive.sqlite.prepare('SELECT agent_kind, model, provider_id FROM sessions WHERE id=?').get(sid) as {
              agent_kind: string;
              model: string;
              provider_id: string | null;
            };
            assert.deepEqual(rowAfterPreboot, { agent_kind: 'cc', model: 'claude-sonnet-4-6', provider_id: 'anthropic' });
            assert.equal(fs.readFileSync(sfPath, 'utf8'), sfCopyRaw, `${key}: in-doubt evidence preserved across first boot`);

            clearCurrentDbClient();
            prebootActive.sqlite.close();
            prebootActive = openSqlite(ownerId, dbCopyPath, { journalMode });
            const rtPrebootRepeat = bootRuntime(prebootActive.sqlite, profileDir);
            await assert.rejects(
              () => rtPrebootRepeat.runtime.restoreAndProjectIntent(sid),
              (err) => isInDoubtError(err),
              `${key}: repeated restart must remain deterministically in-doubt`,
            );
            assert.equal(fs.readFileSync(sfPath, 'utf8'), sfCopyRaw);
            await rtPrebootRepeat.runtime.switchAgent({
              sessionId: siblingSid,
              targetAgentKind: 'codex',
              model: 'gpt-5.4',
              providerId: 'openai-alt',
              agentDeviceId: null,
            });
            clearCurrentDbClient();
            prebootActive.sqlite.close();

            active = openSqlite(ownerId, dbPath, { journalMode });
            const rtFirst = bootRuntime(active.sqlite, profileDir);
            const restored = await rtFirst.runtime.restoreAndProjectIntent(sid);
            assert.equal(restored?.model, 'gpt-5.4');
            assert.equal(restored?.providerId, 'openai-alt');
            assert.equal(fs.existsSync(sfPath), false, `${key}: proven-uncommitted transition cleaned on first boot`);

            active.sqlite.prepare('UPDATE sessions SET pending_model_choice = NULL WHERE id=?').run(sid);
            clearCurrentDbClient();
            active.sqlite.close();
            active = openSqlite(ownerId, dbPath, { journalMode });
            const rtAfterCancel = bootRuntime(active.sqlite, profileDir);
            assert.equal(await rtAfterCancel.runtime.restoreAndProjectIntent(sid), null, `${key}: uncommitted D2 must never resurrect after later cancel`);
            clearCurrentDbClient();
            active.sqlite.close();
          } else if (direction === 'default-to-named' && crashWindow === 'after-commit') {
            const dbCopyPath = path.join(profileDir, 'd2n-preboot-cancel.sqlite');
            await active.sqlite.backup(dbCopyPath);
            active.sqlite.close();
            clearCurrentDbClient();

            const prebootSqlite = new Database(dbCopyPath);
            prebootSqlite.pragma(`journal_mode = ${journalMode}`);
            prebootSqlite.prepare('UPDATE sessions SET pending_model_choice = NULL WHERE id=?').run(sid);
            prebootSqlite.close();

            prebootActive = openSqlite(ownerId, dbCopyPath, { journalMode });
            const rtPreboot = bootRuntime(prebootActive.sqlite, profileDir);
            await assert.rejects(
              () => rtPreboot.runtime.restoreAndProjectIntent(sid),
              (err) => isInDoubtError(err),
              `${key}: Desktop cancel before Host first boot must fail closed rather than silently resurrecting D1`,
            );
            assert.equal(fs.readFileSync(sfPath, 'utf8'), rawBeforeBoot);
            clearCurrentDbClient();
            prebootActive.sqlite.close();

            active = openSqlite(ownerId, dbPath, { journalMode });
            const rtFirst = bootRuntime(active.sqlite, profileDir);
            const restored = await rtFirst.runtime.restoreAndProjectIntent(sid);
            assert.equal(restored?.model, 'gpt-5.4-mini');
            assert.equal(restored?.providerId, 'openai-alt');
            assert.equal(fs.existsSync(sfPath), false, `${key}: proven-committed d2n finalized cleanly`);

            active.sqlite.prepare('UPDATE sessions SET pending_model_choice = NULL WHERE id=?').run(sid);
            clearCurrentDbClient();
            active.sqlite.close();
            active = openSqlite(ownerId, dbPath, { journalMode });
            const rtAfterCancel = bootRuntime(active.sqlite, profileDir);
            assert.equal(await rtAfterCancel.runtime.restoreAndProjectIntent(sid), null, `${key}: D1 must never resurrect after N2 cancel`);
            clearCurrentDbClient();
            active.sqlite.close();
          } else {
            const rt1 = bootRuntime(active.sqlite, profileDir);
            await assert.rejects(
              () => rt1.runtime.restoreAndProjectIntent(sid),
              (err) => isInDoubtError(err),
              `${key}: unconfirmed dual transition must fail closed as in-doubt`,
            );
            assert.equal(hasSidecarEvidence, true, `${key}: sidecar evidence must remain on disk`);
            assert.equal(fs.readFileSync(sfPath, 'utf8'), rawBeforeBoot, `${key}: evidence preserved on disk`);
            const parsedEvidence = JSON.parse(rawBeforeBoot) as {
              committed?: { model?: string };
              transition?: { kind?: string; prevRecord?: { model?: string }; targetRecord?: { model?: string } };
            };
            if (direction === 'default-to-named') {
              assert.equal(parsedEvidence.committed?.model, 'gpt-5.4', `${key}: prior committed D1 must stay preserved`);
              assert.equal(parsedEvidence.transition?.kind, 'to-sqlite');
            } else {
              assert.equal(parsedEvidence.committed, undefined, `${key}: unfinalized D2 must not be marked committed`);
              assert.equal(parsedEvidence.transition?.kind, 'from-sqlite');
              assert.equal(parsedEvidence.transition?.targetRecord?.model, 'gpt-5.4-mini');
            }
            await rt1.runtime.switchAgent({
              sessionId: siblingSid,
              targetAgentKind: 'codex',
              model: 'gpt-5.4',
              providerId: 'openai-alt',
              agentDeviceId: null,
            });
            clearCurrentDbClient();
            active.sqlite.close();

            active = openSqlite(ownerId, dbPath, { journalMode });
            const rt2 = bootRuntime(active.sqlite, profileDir);
            await assert.rejects(
              () => rt2.runtime.restoreAndProjectIntent(sid),
              (err) => isInDoubtError(err),
              `${key}: repeated restart stays deterministically in-doubt`,
            );
            assert.equal(fs.readFileSync(sfPath, 'utf8'), rawBeforeBoot);
            clearCurrentDbClient();
            active.sqlite.close();
          }
          } finally {
            try { active?.sqlite.close(); } catch {}
            try { prebootActive?.sqlite.close(); } catch {}
          }
        } finally {
          cleanupStores([sid, siblingSid]);
          clearCurrentDbClient();
          try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
        }
      }
    }
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v34-tx-'));
  const dbPath = path.join(profileDir, 'tx.sqlite');
  const ownerId = 'owner-v34-tx';
  const sids: string[] = [];
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);

  let commitFailureMode: null | 'comp-ok' | 'comp-enospc' | 'late-hold' = null;
  let held = false;
  let commitFaultFired = 0;
  let writesAfterHold = 0;
  const origWrite = fs.writeFileSync;
  const origRename = fs.renameSync;
  const origUnlink = fs.unlinkSync;

  const makeWrapper = () => (sqlite: InstanceType<typeof Database>, operation: (db: InstanceType<typeof Database>) => unknown) => {
    if (!commitFailureMode) return operation(sqlite);
    const proxySqlite = new Proxy(sqlite, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return (fn: () => unknown) => {
            const runner = () => {
              sqlite.exec('BEGIN IMMEDIATE');
              try {
                fn();
                sqlite.exec('ROLLBACK');
                commitFaultFired += 1;
                if (commitFailureMode === 'late-hold') held = true;
                throw Object.assign(new Error('SQLITE_FULL: synthetic commit fault'), { code: 'SQLITE_FULL' });
              } catch (error) {
                if (sqlite.inTransaction) {
                  try { sqlite.exec('ROLLBACK'); } catch {}
                }
                throw error;
              }
            };
            runner.immediate = runner;
            return runner;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    return operation(proxySqlite as InstanceType<typeof Database>);
  };

  let active = openSqlite(ownerId, dbPath, { journalMode: 'WAL', wrapWithMemberDatabase: makeWrapper() });
  try {
    const cases: Array<{ dir: 'default-to-named' | 'named-to-default'; mode: 'comp-ok' | 'comp-enospc' | 'late-hold' }> = [
      { dir: 'default-to-named', mode: 'comp-ok' },
      { dir: 'named-to-default', mode: 'comp-ok' },
      { dir: 'default-to-named', mode: 'comp-enospc' },
      { dir: 'named-to-default', mode: 'comp-enospc' },
      { dir: 'default-to-named', mode: 'late-hold' },
      { dir: 'named-to-default', mode: 'late-hold' },
    ];
    for (let i = 0; i < 6; i++) {
      cases.push({
        dir: pick(next, ['default-to-named', 'named-to-default'] as const),
        mode: pick(next, ['comp-ok', 'comp-enospc', 'late-hold'] as const),
      });
    }

    for (let idx = 0; idx < cases.length; idx++) {
      const c = cases[idx]!;
      const sid = `tx-case-${idx}-${c.dir}-${c.mode}`;
      sids.push(sid);
      held = false;
      commitFailureMode = null;
      writesAfterHold = 0;
      seedSession(active.sqlite, sid, profileDir);
      const rt = bootRuntime(active.sqlite, profileDir, {
        isHeldForDesktop: () => held,
        profileHoldReason: () => (held ? { reason: 'desktop-active', message: 'Desktop active' } : null),
      });
      if (c.dir === 'default-to-named') {
        await rt.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'medium' });
      } else {
        await rt.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai-alt', agentDeviceId: null, effort: 'low' });
      }

      commitFaultFired = 0;
      commitFailureMode = c.mode;
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => {
        if (held && String(p).includes(SIDECAR_DIR_NAME)) writesAfterHold += 1;
        if (c.mode === 'comp-enospc' && commitFaultFired > 0 && String(p).includes(SIDECAR_DIR_NAME)) {
          throw Object.assign(new Error('ENOSPC during compensation'), { code: 'ENOSPC' });
        }
        return (origWrite as (...args: unknown[]) => unknown).call(fs, p, ...a);
      }) as typeof fs.writeFileSync;
      fs.renameSync = ((f: fs.PathLike, t: fs.PathLike) => {
        if (held && String(t).includes(SIDECAR_DIR_NAME)) writesAfterHold += 1;
        return origRename.call(fs, f, t);
      }) as typeof fs.renameSync;
      fs.unlinkSync = ((p: fs.PathLike) => {
        if (held && String(p).includes(SIDECAR_DIR_NAME)) writesAfterHold += 1;
        if (c.mode === 'comp-enospc' && commitFaultFired > 0 && String(p).includes(SIDECAR_DIR_NAME)) {
          throw Object.assign(new Error('ENOSPC during unlink compensation'), { code: 'ENOSPC' });
        }
        return origUnlink.call(fs, p);
      }) as typeof fs.unlinkSync;

      try {
        await assert.rejects(
          () => rt.runtime.switchAgent({
            sessionId: sid,
            targetAgentKind: 'codex',
            model: 'gpt-5.4-mini',
            providerId: c.dir === 'default-to-named' ? 'openai-alt' : null,
            agentDeviceId: null,
            effort: 'high',
          }),
          /SQLITE_FULL/,
        );
      } finally {
        commitFailureMode = null;
        fs.writeFileSync = origWrite;
        fs.renameSync = origRename;
        fs.unlinkSync = origUnlink;
      }

      if (c.mode === 'late-hold') {
        assert.equal(writesAfterHold, 0, `${sid}: zero unauthorized disk writes allowed after profileHold`);
      }
      held = false;

      clearCurrentDbClient();
      active.sqlite.close();
      active = openSqlite(ownerId, dbPath, { journalMode: 'WAL', wrapWithMemberDatabase: makeWrapper() });
      const rtRestart = bootRuntime(active.sqlite, profileDir);
      if (c.mode === 'comp-ok') {
        const restored = await rtRestart.runtime.restoreAndProjectIntent(sid);
        assert.equal(restored?.model, 'gpt-5.4');
        assert.equal(restored?.providerId, c.dir === 'default-to-named' ? null : 'openai-alt');
      } else if (c.dir === 'default-to-named') {
        await assert.rejects(
          () => rtRestart.runtime.restoreAndProjectIntent(sid),
          (err) => isInDoubtError(err),
          `${sid}: uncompensated d2n must preserve D1 and fail closed as in-doubt`,
        );
        const disk = JSON.parse(fs.readFileSync(sessionSidecarPath(sid), 'utf8')) as { committed?: { model?: string } };
        assert.equal(disk.committed?.model, 'gpt-5.4');
      } else {
        const restored = await rtRestart.runtime.restoreAndProjectIntent(sid);
        assert.equal(restored?.model, 'gpt-5.4');
        assert.equal(restored?.providerId, 'openai-alt');
        assert.equal(fs.existsSync(sessionSidecarPath(sid)), false);
      }
    }

    for (const nestedDir of ['default-to-named', 'named-to-default', 'none-to-default'] as const) {
      const sidNested = `nested-${nestedDir}`;
      sids.push(sidNested);
      seedSession(active.sqlite, sidNested, profileDir);
      const rtNested = bootRuntime(active.sqlite, profileDir);
      if (nestedDir === 'default-to-named') {
        await rtNested.runtime.switchAgent({ sessionId: sidNested, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null, effort: 'medium' });
      } else if (nestedDir === 'named-to-default') {
        await rtNested.runtime.switchAgent({ sessionId: sidNested, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai-alt', agentDeviceId: null, effort: 'low' });
      }
      const pubBefore = rtNested.published.length;
      const fileBefore = fs.existsSync(sessionSidecarPath(sidNested)) ? fs.readFileSync(sessionSidecarPath(sidNested), 'utf8') : null;
      active.sqlite.exec('BEGIN IMMEDIATE');
      try {
        await assert.rejects(
          () => rtNested.runtime.switchAgent({
            sessionId: sidNested,
            targetAgentKind: 'codex',
            model: 'gpt-5.4-mini',
            providerId: nestedDir === 'default-to-named' ? 'openai-alt' : null,
            agentDeviceId: null,
            effort: 'high',
          }),
          /PRECONDITION_FAILED/,
          `${sidNested}: active outer SQLite transaction must reject before side effects`,
        );
      } finally {
        if (active.sqlite.inTransaction) active.sqlite.exec('ROLLBACK');
      }
      assert.equal(rtNested.published.length, pubBefore, `${sidNested}: no broadcast on rejected nested tx`);
      const fileAfter = fs.existsSync(sessionSidecarPath(sidNested)) ? fs.readFileSync(sessionSidecarPath(sidNested), 'utf8') : null;
      assert.equal(fileAfter, fileBefore, `${sidNested}: sidecar untouched on rejected nested tx`);
      clearCurrentDbClient();
      active.sqlite.close();
      active = openSqlite(ownerId, dbPath, { journalMode: 'WAL', wrapWithMemberDatabase: makeWrapper() });
      const rtNestedAfter = bootRuntime(active.sqlite, profileDir);
      const restored = await rtNestedAfter.runtime.restoreAndProjectIntent(sidNested);
      if (nestedDir === 'none-to-default') {
        assert.equal(restored, null);
      } else {
        assert.equal(restored?.model, 'gpt-5.4');
        assert.equal(restored?.providerId, nestedDir === 'default-to-named' ? null : 'openai-alt');
      }
    }

    const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v34-cap512-'));
    const capDbPath = path.join(capDir, 'cap512.sqlite');
    const capOwner = 'owner-v34-cap512';
    const capSids: string[] = [];
    try {
      clearCurrentDbClient();
      active.sqlite.close();
      configureAppDataDir(capDir);
      configureUserDataDir(capDir);
      configureHostOwner({ userDataDir: capDir, ownerId: capOwner });
      commitVolatileAppSession('cloud', capOwner, true);
      const capActive = openSqlite(capOwner, capDbPath, { journalMode: 'WAL' });
      const capRt = bootRuntime(capActive.sqlite, capDir);
      const dirPath = path.join(ownerScopedUserDataPath(), SIDECAR_DIR_NAME);
      fs.mkdirSync(dirPath, { recursive: true });
      for (let i = 0; i < 512; i++) {
        const sid = `cap-s-${String(i).padStart(3, '0')}`;
        capSids.push(sid);
        seedSession(capActive.sqlite, sid, capDir);
        fs.writeFileSync(
          sessionSidecarPath(sid),
          `${JSON.stringify({
            version: 1,
            sessionId: sid,
            committed: {
              targetAgentKind: 'codex',
              model: 'gpt-5.4',
              effort: 'medium',
              baseline: { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic', updatedAt: 1_700_000_000_000 },
            },
          })}\n`,
          'utf8',
        );
      }

      const existingSid = 'cap-s-000';
      await capRt.runtime.switchAgent({
        sessionId: existingSid,
        targetAgentKind: 'pi',
        model: 'pi-default-1',
        providerId: null,
        agentDeviceId: null,
        effort: 'high',
      });
      await capRt.runtime.setEffort(existingSid, 'low');
      assert.equal(fs.existsSync(sessionSidecarPath('cap-s-001')), true);
      assert.equal(fs.existsSync(sessionSidecarPath('cap-s-511')), true);

      const sid513 = 'cap-s-512-new';
      capSids.push(sid513);
      seedSession(capActive.sqlite, sid513, capDir);
      await assert.rejects(
        () => capRt.runtime.switchAgent({
          sessionId: sid513,
          targetAgentKind: 'codex',
          model: 'gpt-5.4-mini',
          providerId: null,
          agentDeviceId: null,
        }),
        /PRECONDITION_FAILED/,
        '513th new session must fail closed rather than evicting any of the 512 committed sessions',
      );
      for (let i = 0; i < 512; i++) {
        assert.equal(fs.existsSync(sessionSidecarPath(`cap-s-${String(i).padStart(3, '0')}`)), true);
      }
      assert.equal(fs.existsSync(sessionSidecarPath(sid513)), false);

      await capRt.runtime.clearIntent('cap-s-511');
      await capRt.runtime.switchAgent({
        sessionId: sid513,
        targetAgentKind: 'codex',
        model: 'gpt-5.4-mini',
        providerId: null,
        agentDeviceId: null,
      });
      assert.equal(fs.existsSync(sessionSidecarPath(sid513)), true);
      capActive.sqlite.close();
    } finally {
      cleanupStores(capSids);
      clearCurrentDbClient();
      fs.rmSync(capDir, { recursive: true, force: true });
    }
  } finally {
    fs.writeFileSync = origWrite;
    fs.renameSync = origRename;
    fs.unlinkSync = origUnlink;
    cleanupStores(sids);
    clearCurrentDbClient();
    try { active.sqlite.close(); } catch {}
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('V34-2 property(seed=202612226): failed set rollback preserves revision for valid pre-fail clearIfRevision while real concurrent success strictly advances revision and rejects stale tokens', async () => {
  const next = makePrng(202612226);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v34-rev-'));
  const dbPath = path.join(profileDir, 'rev.sqlite');
  const ownerId = 'owner-v34-rev';
  const sids: string[] = [];
  const origRename = fs.renameSync;
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const active = openSqlite(ownerId, dbPath, { journalMode: 'WAL' });
  try {
    const rt = bootRuntime(active.sqlite, profileDir);
    for (let trial = 0; trial < 12; trial++) {
      const sid = `rev-trial-${trial}`;
      sids.push(sid);
      seedSession(active.sqlite, sid, profileDir);
      const startDefault = trial % 2 === 0;
      await rt.runtime.switchAgent({
        sessionId: sid,
        targetAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: startDefault ? null : 'openai-alt',
        agentDeviceId: null,
        effort: 'medium',
      });
      const revBeforeFail = rt.runtime.pendingSwitches.revision!(sid);
      assert.equal(revBeforeFail, 1);

      const failTarget = pick(next, [
        { targetAgentKind: 'codex' as const, model: 'gpt-5.4-mini', providerId: null },
        { targetAgentKind: 'pi' as const, model: 'pi-default-1', providerId: null },
        { targetAgentKind: 'codex' as const, model: 'gpt-5.4-mini', providerId: 'openai-alt' },
      ]);
      const needsSidecarRename = startDefault || failTarget.providerId === null;
      if (needsSidecarRename) {
        fs.renameSync = ((f: fs.PathLike, t: fs.PathLike) => {
          if (String(t).includes(SIDECAR_DIR_NAME)) {
            throw Object.assign(new Error('EIO: synthetic rename failure'), { code: 'EIO' });
          }
          return origRename.call(fs, f, t);
        }) as typeof fs.renameSync;
        try {
          await assert.rejects(() =>
            rt.runtime.switchAgent({
              sessionId: sid,
              targetAgentKind: failTarget.targetAgentKind,
              model: failTarget.model,
              providerId: failTarget.providerId,
              agentDeviceId: null,
            }),
          );
        } finally {
          fs.renameSync = origRename;
        }
        const revAfterFail = rt.runtime.pendingSwitches.revision!(sid);
        assert.equal(revAfterFail, revBeforeFail, `trial ${trial}: failed rollback must not bump revision (${revBeforeFail} -> ${revAfterFail})`);
      }

      if (trial % 2 === 0) {
        const clearedRev = await rt.runtime.pendingSwitches.clearIfRevision!(sid, revBeforeFail);
        assert.equal(clearedRev, revBeforeFail + 1, `trial ${trial}: valid pre-fail token must succeed in clearIfRevision`);
        assert.equal(rt.runtime.pendingSwitches.get(sid), undefined);
      } else {
        await rt.runtime.switchAgent({
          sessionId: sid,
          targetAgentKind: 'pi',
          model: 'pi-default-1',
          providerId: null,
          agentDeviceId: null,
        });
        const revAfterSuccess = rt.runtime.pendingSwitches.revision!(sid);
        assert.ok(revAfterSuccess > revBeforeFail, `trial ${trial}: real concurrent success must advance revision`);

        fs.renameSync = ((f: fs.PathLike, t: fs.PathLike) => {
          if (String(t).includes(SIDECAR_DIR_NAME)) {
            throw Object.assign(new Error('EIO: second rename failure'), { code: 'EIO' });
          }
          return origRename.call(fs, f, t);
        }) as typeof fs.renameSync;
        try {
          await assert.rejects(() =>
            rt.runtime.switchAgent({
              sessionId: sid,
              targetAgentKind: 'codex',
              model: 'gpt-5.4-mini',
              providerId: null,
              agentDeviceId: null,
            }),
          );
        } finally {
          fs.renameSync = origRename;
        }
        assert.equal(rt.runtime.pendingSwitches.revision!(sid), revAfterSuccess);

        const staleClear = await rt.runtime.pendingSwitches.clearIfRevision!(sid, revBeforeFail);
        assert.equal(staleClear, null, `trial ${trial}: stale token must not overwrite real concurrent success`);
        assert.equal(rt.runtime.pendingSwitches.get(sid)?.model, 'pi-default-1');

        const validClear = await rt.runtime.pendingSwitches.clearIfRevision!(sid, revAfterSuccess);
        assert.equal(validClear, revAfterSuccess + 1);
      }
    }
  } finally {
    fs.renameSync = origRename;
    cleanupStores(sids);
    clearCurrentDbClient();
    active.sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('V34-3 property(seed=202612227): corrupt or EIO sidecar isolates blast radius to affected session while unrelated old/new named, same-engine, and explicit-default sessions work independently and repaired stale intents never resurrect', async () => {
  const next = makePrng(202612227);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v34-blast-'));
  const dbPath = path.join(profileDir, 'blast.sqlite');
  const ownerId = 'owner-v34-blast';
  const sids: string[] = [];
  const origRead = fs.readFileSync;
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  let active = openSqlite(ownerId, dbPath, { journalMode: 'WAL' });
  try {
    const rt = bootRuntime(active.sqlite, profileDir);
    const sCorrupt = 'blast-old-corrupt';
    const sEio = 'blast-old-eio';
    const sSwapped = 'blast-old-swapped';
    const sKeep = 'blast-old-keep';
    const sOldNamed = 'blast-old-named';
    const sOldSame = 'blast-old-same';
    const sOldWasDefault = 'blast-old-was-default';
    for (const s of [sCorrupt, sEio, sSwapped, sKeep, sOldNamed, sOldSame, sOldWasDefault]) {
      sids.push(s);
      seedSession(active.sqlite, s, profileDir);
    }

    await rt.runtime.switchAgent({ sessionId: sCorrupt, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null });
    const corruptPath = existingSidecarFile(sCorrupt) ?? sessionSidecarPath(sCorrupt);
    const sCorruptValidRaw = fs.readFileSync(corruptPath, 'utf8');
    await rt.runtime.switchAgent({ sessionId: sEio, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null });
    await rt.runtime.switchAgent({ sessionId: sKeep, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null });
    await rt.runtime.switchAgent({ sessionId: sOldWasDefault, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, agentDeviceId: null });
    const wasDefaultPath = existingSidecarFile(sOldWasDefault) ?? sessionSidecarPath(sOldWasDefault);
    const sOldWasDefaultOldRaw = fs.readFileSync(wasDefaultPath, 'utf8');
    await rt.runtime.switchAgent({ sessionId: sOldWasDefault, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: 'openai-alt', agentDeviceId: null });

    fs.writeFileSync(corruptPath, '{ broken-json', 'utf8');
    if (fs.existsSync(path.dirname(sessionSidecarPath(sSwapped)))) {
      fs.writeFileSync(sessionSidecarPath(sSwapped), sCorruptValidRaw, 'utf8');
    }

    const eioPathResolved = path.resolve(existingSidecarFile(sEio) ?? sessionSidecarPath(sEio));
    const distinctEioFile = path.resolve(corruptPath) !== eioPathResolved;
    let injectEio = distinctEioFile;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...a: unknown[]) => {
      if (injectEio && typeof p === 'string' && path.resolve(p) === eioPathResolved) {
        throw Object.assign(new Error('EIO: disk sector error'), { code: 'EIO' });
      }
      return (origRead as (...args: unknown[]) => unknown).call(fs, p, ...a);
    }) as typeof fs.readFileSync;

    await assert.rejects(
      () => rt.runtime.switchAgent({ sessionId: sCorrupt, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: 'openai-alt', agentDeviceId: null }),
      /PRECONDITION_FAILED/,
    );
    await assert.rejects(
      () => rt.runtime.setModel(sCorrupt, 'claude-haiku-4-5', 'anthropic', undefined, undefined, { useStoredRoute: true }),
      /PRECONDITION_FAILED/,
    );
    assert.equal(origRead.call(fs, corruptPath, 'utf8'), '{ broken-json', 'corrupt file bytes must stay untouched');

    if (distinctEioFile) {
      await assert.rejects(
        () => rt.runtime.switchAgent({ sessionId: sEio, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: 'openai-alt', agentDeviceId: null }),
        /INTERNAL/,
      );
      await assert.rejects(
        () => rt.runtime.restoreAndProjectIntent(sSwapped),
        /PRECONDITION_FAILED/,
        'swapped sessionId file must be rejected as corrupt',
      );
    }

    await rt.runtime.switchAgent({ sessionId: sOldNamed, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai-alt', agentDeviceId: null });
    const sOldSameRes = await rt.runtime.setModel(sOldSame, 'claude-haiku-4-5', 'anthropic', undefined, undefined, { useStoredRoute: true });
    assert.ok(sOldSameRes, 'unrelated same-engine setModel must succeed despite sCorrupt/sEio');
    const sOldSameRow = active.sqlite.prepare('SELECT model, pending_model_choice FROM sessions WHERE id=?').get(sOldSame) as {
      model: string;
      pending_model_choice: string | null;
    };
    assert.ok(
      sOldSameRow.model === 'claude-haiku-4-5' || Boolean(sOldSameRow.pending_model_choice?.includes('claude-haiku-4-5')),
      'unrelated same-engine setModel must persist claude-haiku-4-5 in SQLite',
    );

    for (let i = 0; i < 6; i++) {
      const sNew = `blast-new-${i}`;
      sids.push(sNew);
      seedSession(active.sqlite, sNew, profileDir);
      const mode = pick(next, ['named', 'same-engine', 'explicit-default'] as const);
      if (mode === 'named') {
        await rt.runtime.switchAgent({ sessionId: sNew, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai-alt', agentDeviceId: null });
      } else if (mode === 'same-engine') {
        await rt.runtime.setModel(sNew, 'claude-haiku-4-5', 'anthropic', undefined, undefined, { useStoredRoute: true });
      } else {
        await rt.runtime.switchAgent({ sessionId: sNew, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null });
      }
    }

    clearCurrentDbClient();
    active.sqlite.close();
    active = openSqlite(ownerId, dbPath, { journalMode: 'WAL' });
    const rtMid = bootRuntime(active.sqlite, profileDir);
    assert.equal((await rtMid.runtime.restoreAndProjectIntent(sKeep))?.model, 'gpt-5.4');
    assert.equal((await rtMid.runtime.restoreAndProjectIntent(sKeep))?.providerId, null);
    assert.equal((await rtMid.runtime.restoreAndProjectIntent(sOldNamed))?.providerId, 'openai-alt');

    active.sqlite.prepare('UPDATE sessions SET model = ?, updated_at = ? WHERE id = ?').run('claude-haiku-4-5', 1_700_000_001_000, sCorrupt);
    active.sqlite.prepare('UPDATE sessions SET model = ?, updated_at = ? WHERE id = ?').run('claude-haiku-4-5', 1_700_000_002_000, sEio);
    fs.writeFileSync(sessionSidecarPath(sCorrupt), sCorruptValidRaw, 'utf8');
    fs.writeFileSync(sessionSidecarPath(sOldWasDefault), sOldWasDefaultOldRaw, 'utf8');
    injectEio = false;
    fs.readFileSync = origRead;

    clearCurrentDbClient();
    active.sqlite.close();
    active = openSqlite(ownerId, dbPath, { journalMode: 'WAL' });
    const rtRecovered = bootRuntime(active.sqlite, profileDir);
    assert.equal(await rtRecovered.runtime.restoreAndProjectIntent(sCorrupt), null, 'repaired stale sCorrupt intent must not resurrect');
    assert.equal(await rtRecovered.runtime.restoreAndProjectIntent(sEio), null, 'recovered stale sEio intent must not resurrect');
    assert.equal((await rtRecovered.runtime.restoreAndProjectIntent(sOldWasDefault))?.providerId, 'openai-alt', 'stale backup must not override newer named switch');
    assert.equal(fs.existsSync(sessionSidecarPath(sCorrupt)), false);
    assert.equal(fs.existsSync(sessionSidecarPath(sEio)), false);
    assert.equal(fs.existsSync(sessionSidecarPath(sOldWasDefault)), false);
    assert.equal((await rtRecovered.runtime.restoreAndProjectIntent(sKeep))?.model, 'gpt-5.4');
  } finally {
    fs.readFileSync = origRead;
    cleanupStores(sids);
    clearCurrentDbClient();
    try { active.sqlite.close(); } catch {}
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('V34-1b property(seed=202612229): in-doubt session blocks passive read/apply/axis/revision/unauthorized/held calls preserving evidence, while authorized explicit user clearIntent, switchAgent (named/default), and revisionless setModel recover cleanly across restart without affecting siblings', async () => {
  const next = makePrng(202612229);
  const modes = ['clear', 'reselect-named', 'reselect-default', 'reselect-same-engine'] as const;
  for (let i = 0; i < modes.length; i++) {
    const recoveryMode = modes[i]!;
    const direction = i % 2 === 0 ? 'default-to-named' : 'named-to-default';
    const crashWindow = direction === 'default-to-named' ? 'before-commit' : 'after-commit';
    const journalMode = pick(next, ['WAL', 'DELETE'] as const);
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `cindy-v34-recover-${recoveryMode}-`));
    const dbPath = path.join(profileDir, 'recover.sqlite');
    const ownerId = `owner-v34-rec-${i}`;
    const sid = `sid-rec-${i}`;
    const sibSid = `sib-rec-${i}`;
    try {
      const res = spawnSync(
        process.execPath,
        [
          '--import', './apps/host/src/loaders/test-region.mjs',
          '--import', 'tsx',
          '--import', './apps/host/src/loaders/register-raw.mjs',
          CRASH_CHILD_PATH,
          REPO_ROOT, profileDir, dbPath, ownerId, sid, direction, journalMode, crashWindow,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
      );
      assert.equal(res.status, 99, `${recoveryMode}: child must exit 99`);

      configureAppDataDir(profileDir);
      configureUserDataDir(profileDir);
      configureHostOwner({ userDataDir: profileDir, ownerId });
      commitVolatileAppSession('cloud', ownerId, true);
      const sfPath = sessionSidecarPath(sid);
      const rawInDoubt = fs.readFileSync(sfPath, 'utf8');

      let held = false;
      let active = openSqlite(ownerId, dbPath, { journalMode });
      try {
        seedSession(active.sqlite, sibSid, profileDir);
        const rt = bootRuntime(active.sqlite, profileDir, {
          isHeldForDesktop: () => held,
          profileHoldReason: () => (held ? { reason: 'desktop-active', message: 'Desktop active' } : null),
        });
        await rt.runtime.switchAgent({ sessionId: sibSid, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null });

        await assert.rejects(() => rt.runtime.restoreAndProjectIntent(sid), (err) => isInDoubtError(err));
        await assert.rejects(() => rt.runtime.applyPendingAgentSwitch(sid), (err) => isInDoubtError(err));
        await assert.rejects(() => rt.runtime.setEffort(sid, 'high'), (err) => isInDoubtError(err));
        await assert.rejects(() => rt.runtime.setModel(sid, 'claude-haiku-4-5', 'anthropic', 0, undefined, { useStoredRoute: true }), (err) => isInDoubtError(err));

        held = true;
        await assert.rejects(async () => { await rt.runtime.clearIntent(sid); });
        await assert.rejects(() => rt.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: 'openai-alt', agentDeviceId: null }));
        held = false;
        assert.equal(fs.readFileSync(sfPath, 'utf8'), rawInDoubt, `${recoveryMode}: held calls must preserve in-doubt evidence`);

        await assert.rejects(() =>
          runDeviceLinkInvokeContext(
            {
              controllerDeviceId: 'ctrl-revoked',
              channel: 'maker:switch-session-agent',
              controllerName: 'Revoked',
              assertSessionModelSelectionAccess: () => { throw new Error('[ACCESS_REVOKED] revoked'); },
            },
            () => rt.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: 'openai-alt', agentDeviceId: null }),
          ),
          /ACCESS_REVOKED/,
        );
        await assert.rejects(() =>
          runDeviceLinkInvokeContext(
            {
              controllerDeviceId: 'ctrl-revoked',
              channel: 'maker:clear-intent',
              controllerName: 'Revoked',
              assertSessionModelSelectionAccess: () => { throw new Error('[ACCESS_REVOKED] revoked'); },
            },
            async () => { await rt.runtime.clearIntent(sid); },
          ),
          /ACCESS_REVOKED/,
        );
        await assert.rejects(() =>
          rt.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'pi', model: 'pi-disabled-model', providerId: null, agentDeviceId: null }),
        );
        await assert.rejects(() =>
          rt.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'missing-provider', agentDeviceId: null }),
        );
        assert.equal(fs.readFileSync(sfPath, 'utf8'), rawInDoubt, `${recoveryMode}: revoked/invalid calls must preserve in-doubt evidence`);

        if (recoveryMode === 'clear') {
          await rt.runtime.clearIntent(sid);
          assert.equal(fs.existsSync(sfPath), false);
        } else if (recoveryMode === 'reselect-named') {
          await rt.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'codex', model: 'gpt-5.4-mini', providerId: 'openai-alt', agentDeviceId: null, effort: 'high' });
          assert.equal(fs.existsSync(sfPath), false);
        } else if (recoveryMode === 'reselect-default') {
          await rt.runtime.switchAgent({ sessionId: sid, targetAgentKind: 'pi', model: 'pi-default-1', providerId: null, agentDeviceId: null, effort: 'low' });
          assert.equal(fs.existsSync(sfPath), true);
        } else {
          await rt.runtime.setModel(sid, 'claude-haiku-4-5', 'anthropic', undefined, undefined, { useStoredRoute: true });
          assert.equal(fs.existsSync(sfPath), false);
        }

        clearCurrentDbClient();
        active.sqlite.close();
        active = openSqlite(ownerId, dbPath, { journalMode });
        const rtRestart = bootRuntime(active.sqlite, profileDir);
        const restored = await rtRestart.runtime.restoreAndProjectIntent(sid);
        if (recoveryMode === 'clear') {
          assert.equal(restored, null);
        } else if (recoveryMode === 'reselect-named') {
          assert.equal(restored?.model, 'gpt-5.4-mini');
          assert.equal(restored?.providerId, 'openai-alt');
          active.sqlite.prepare('UPDATE sessions SET pending_model_choice = NULL WHERE id=?').run(sid);
          clearCurrentDbClient();
          active.sqlite.close();
          active = openSqlite(ownerId, dbPath, { journalMode });
          const rtAfterCancel = bootRuntime(active.sqlite, profileDir);
          assert.equal(await rtAfterCancel.runtime.restoreAndProjectIntent(sid), null, 'cancelled recovered named switch must never resurrect old in-doubt choice');
        } else if (recoveryMode === 'reselect-default') {
          assert.equal(restored?.model, 'pi-default-1');
          assert.equal(restored?.providerId, null);
        } else {
          assert.equal(restored?.model === 'claude-haiku-4-5' || restored === null, true);
          const rowAfter = active.sqlite.prepare('SELECT model, pending_model_choice FROM sessions WHERE id=?').get(sid) as {
            model: string;
            pending_model_choice: string | null;
          };
          assert.ok(
            rowAfter.model === 'claude-haiku-4-5' || Boolean(rowAfter.pending_model_choice?.includes('claude-haiku-4-5')),
            'same-engine recovery must persist claude-haiku-4-5',
          );
        }

        const sibRestored = await bootRuntime(active.sqlite, profileDir).runtime.restoreAndProjectIntent(sibSid);
        assert.equal(sibRestored?.model, 'pi-default-1', `${recoveryMode}: sibling session must remain untouched`);
      } finally {
        try { active.sqlite.close(); } catch {}
      }
    } finally {
      cleanupStores([sid, sibSid]);
      clearCurrentDbClient();
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
    }
  }
});
