import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [
  targetRootArg,
  profileDirArg,
  dbPathArg,
  ownerId,
  sessionId,
  direction,
  journalMode,
  crashWindow,
] = process.argv.slice(2);
const targetRoot = path.resolve(targetRootArg);
const profileDir = path.resolve(profileDirArg);
const dbPath = path.resolve(dbPathArg);

const imp = (rel) => import(pathToFileURL(path.join(targetRoot, rel)).href);
const desktopReq = createRequire(path.join(targetRoot, 'apps', 'desktop', 'package.json'));
const impPkg = (pkg) => import(pathToFileURL(desktopReq.resolve(pkg)).href);

const { default: Database } = await impPkg('better-sqlite3');
const { drizzle } = await impPkg('drizzle-orm/better-sqlite3');
const { getTableColumns, getTableName } = await impPkg('drizzle-orm');

const { commitVolatileAppSession } = await imp('apps/desktop/src/main/appSessionState.ts');
const { setCurrentDbClient } = await imp('apps/desktop/src/main/localDb/client/current.ts');
const { createDbClientForHandle } = await imp('apps/desktop/src/main/localDb/client/createDbClientForHandle.ts');
const schema = await imp('apps/desktop/src/main/localDb/schema.ts');
const { setSessionProvider } = await imp('apps/desktop/src/main/maker-host/session-provider-store.ts');
const { createAgentHandoffPendingRegistry } = await imp('apps/desktop/src/main/maker-ipc/agentHandoff.ts');
const { configureAppDataDir, configureUserDataDir } = await imp('apps/desktop/src/main/userDataPath.ts');
const { configureHostOwner } = await imp('apps/host/src/agent/claude-auth.mjs');
const { createHostRuntimeSelection } = await imp('apps/host/src/agent/runtime-selection.ts');

configureAppDataDir(profileDir);
configureUserDataDir(profileDir);
configureHostOwner({ userDataDir: profileDir, ownerId });
commitVolatileAppSession('cloud', ownerId, true);

const sqlite = new Database(dbPath);
sqlite.pragma(`journal_mode = ${journalMode}`);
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

const rawDrizzle = drizzle(sqlite);
const baseDb = createDbClientForHandle({ db: sqlite, drizzle: rawDrizzle });

let armed = false;
const db = crashWindow === 'after-commit'
  ? Object.create(baseDb, {
      withMemberDatabase: {
        value: (operation) => {
          const proxySqlite = new Proxy(sqlite, {
            get(target, prop, receiver) {
              if (prop === 'transaction') {
                return (fn) => {
                  const wrapped = target.transaction(fn);
                  const runWithExit = (runner) => (...args) => {
                    const res = runner(...args);
                    if (armed) process.exit(99);
                    return res;
                  };
                  const exec = runWithExit(wrapped);
                  exec.immediate = runWithExit(wrapped.immediate);
                  return exec;
                };
              }
              const v = Reflect.get(target, prop, receiver);
              return typeof v === 'function' ? v.bind(target) : v;
            },
          });
          return operation(proxySqlite);
        },
        enumerable: true,
      },
    })
  : baseDb;
setCurrentDbClient(db, ownerId);

const now = 1_700_000_000_000;
sqlite.prepare(
  `INSERT INTO sessions(id,title,status,source,agent_kind,model,provider_id,effort,fast_mode,working_dir,permission_mode,created_at,updated_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
).run(sessionId, `Task ${sessionId}`, 'active', 'desktop', 'cc', 'claude-sonnet-4-6', 'anthropic', 'medium', 0, profileDir, 'ask', now, now);
setSessionProvider(sessionId, 'anthropic');

const providers = [
  {
    id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true,
    agents: ['claude-code'], routing: { 'claude-code': { kind: 'api' } },
    models: {
      'claude-code': [
        { id: 'claude-sonnet-4-6', name: 'Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, contextWindow: 200_000 },
      ],
    },
  },
  {
    id: 'openai', name: 'OpenAI', source: 'builtin', connected: true,
    agents: ['codex'], routing: { codex: { kind: 'api' } },
    models: {
      codex: [
        { id: 'gpt-5.4', name: 'GPT 5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
        { id: 'gpt-5.4-mini', name: 'GPT 5.4 Mini', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
      ],
    },
  },
  {
    id: 'openai-alt', name: 'OpenAI Alt', source: 'user', connected: true,
    agents: ['codex'], routing: { codex: { kind: 'api' } },
    models: {
      codex: [
        { id: 'gpt-5.4', name: 'GPT 5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
        { id: 'gpt-5.4-mini', name: 'GPT 5.4 Mini', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true, supportsFastMode: true, contextWindow: 200_000 },
      ],
    },
  },
];

const runtime = createHostRuntimeSelection({
  getMaker: () => ({
    getSession: () => undefined,
    getSessionMeta: async (id) => {
      const row = sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
      return row ? {
        id: row.id,
        agentKind: row.agent_kind === 'cc' ? 'claude-code' : row.agent_kind,
        model: row.model, workDir: row.working_dir, title: row.title,
        permissionMode: row.permission_mode ?? 'ask',
      } : null;
    },
    listActiveSessions: () => [],
    closeSession: async () => {},
    closeSessionIfCurrent: async () => {},
    getCapabilities: () => ({ permissionModes: [{ id: 'ask' }] }),
  }),
  getMakerIfReady: () => null,
  publish: () => {},
  createDbMessage: async () => ({ id: 'msg-1' }),
  pendingHandoff: createAgentHandoffPendingRegistry(async () => null),
  listProviderViews: async () => providers,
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
      buildCreateOptsWithStderr: (o) => o,
      synthesizeOrcaVendorOptionsFromDb: async (_id, o) => o,
      readSessionExtraDirsFromDb: async () => [],
      readSessionWritableDirsFromDb: async () => [],
      checkWorkDirExists: async () => ({ exists: true }),
      ensureRemoteReadyForSessionStart: async () => undefined,
      bootstrapSession: async () => ({ session: null }),
      broadcastSessionCreated: () => {},
    }),
    contextRecoveryRollover: () => ({ clear: () => {}, cancel: () => {} }),
    profileRouteStartupSignal: () => new AbortController().signal,
    accountSelectionReplay: () => undefined,
    isHeldForDesktop: () => false,
    profileHoldReason: () => null,
    cancelUsageLimitWait: () => {},
    recordRuntimeControlError: () => {},
  },
  log: { debug() {}, info() {}, warn() {}, error() {} },
});

if (direction === 'default-to-named') {
  await runtime.switchAgent({
    sessionId,
    targetAgentKind: 'codex',
    model: 'gpt-5.4',
    providerId: null,
    agentDeviceId: null,
    effort: 'medium',
  });
} else {
  await runtime.switchAgent({
    sessionId,
    targetAgentKind: 'codex',
    model: 'gpt-5.4',
    providerId: 'openai-alt',
    agentDeviceId: null,
    effort: 'low',
  });
}

if (crashWindow === 'before-commit') {
  const origRenameSync = fs.renameSync;
  fs.renameSync = (from, to) => {
    origRenameSync.call(fs, from, to);
    if (String(to).includes('host-pending-default-switches')) {
      process.exit(99);
    }
  };
} else {
  armed = true;
}

if (direction === 'default-to-named') {
  await runtime.switchAgent({
    sessionId,
    targetAgentKind: 'codex',
    model: 'gpt-5.4-mini',
    providerId: 'openai-alt',
    agentDeviceId: null,
    effort: 'high',
  });
} else {
  await runtime.switchAgent({
    sessionId,
    targetAgentKind: 'codex',
    model: 'gpt-5.4-mini',
    providerId: null,
    agentDeviceId: null,
    effort: 'high',
  });
}
process.exit(0);
