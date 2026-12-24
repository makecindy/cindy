import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostToolService } from './host-tools.js';

const OWNER = 'host-inbox-owner';

test('Node Host registers list_tasks with live inbox projection and omits desktop-only open_session', async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-inbox-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'app-data');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  configureUserDataDir(profile);
  configureAppDataDir(appData);
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const dbPath = path.join(profile, `cindy-${OWNER}.db`);
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(
    path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`),
  );
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const sqlite = new Database(dbPath);
  loadSqliteVec(sqlite);
  await runMigrations(sqlite, dbPath);
  const db = drizzle(sqlite, { schema });
  const client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, OWNER);
  t.after(() => {
    clearCurrentDbClient(client);
    sqlite.close();
  });

  const nowMs = Date.now();
  await db.insert(schema.sessions).values([
    {
      id: 'caller-host',
      title: 'Caller task',
      agentKind: 'claude-code',
      workingDir: root,
      projectDir: root,
      status: 'active',
      source: 'desktop',
      pinnedAt: nowMs - 100_000,
      userSendAt: nowMs - 60_000,
      lastActivityAt: nowMs - 30_000,
      inboxHandledAt: nowMs - 10_000,
      createdAt: nowMs - 120_000,
      updatedAt: nowMs - 30_000,
    },
    {
      id: 'pending-host',
      title: 'Pending Host Task',
      agentKind: 'claude-code',
      workingDir: root,
      projectDir: root,
      status: 'active',
      source: 'feishu',
      userSendAt: nowMs - 40_000,
      lastActivityAt: nowMs - 20_000,
      createdAt: nowMs - 100_000,
      updatedAt: nowMs - 20_000,
    },
    {
      id: 'followed-host',
      title: 'Followed Host Task',
      agentKind: 'claude-code',
      workingDir: root,
      projectDir: root,
      status: 'active',
      source: 'desktop',
      userSendAt: nowMs - 50_000,
      lastActivityAt: nowMs - 25_000,
      inboxHandledAt: nowMs - 10_000,
      createdAt: nowMs - 110_000,
      updatedAt: nowMs - 25_000,
    },
  ]);

  await db.insert(schema.schedules).values({
    id: 'sched-follow',
    name: 'Follow PR',
    prompt: 'check',
    cronExpr: '*/5 * * * *',
    timezone: 'UTC',
    workingDir: root,
    agentKind: 'claude-code',
    targetSessionId: 'followed-host',
    status: 'active',
    createdAt: nowMs - 50_000,
    updatedAt: nowMs - 50_000,
  });

  const toolService = createHostToolService({
    readProviderAccountUsage: async () => ({ status: 'unavailable', accounts: [] }),
    profileDir: profile,
    ownerId: OWNER,
    owner: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
    current: () => true,
    getGhost: () => null,
    getSession: () => undefined,
    confirmations: createHostConfirmations({ current: () => true }),
    taskActions: { input: () => ({ key: 'input', ownerInput: true, boundary: 'input' }) },
    sessionControl: {
      getLiveActivity: (id: string) =>
        id === 'pending-host'
          ? {
              sessionId: id,
              phase: 'waiting_interaction',
              currentTurnActive: false,
              attention: true,
              currentActionSummary: '等待确认',
            }
          : null,
      listQueuedCounts: async () => ({ 'pending-host': 1 }),
    } as never,
    t: (k) => k,
  });
  t.after(() => toolService.close());

  const helperProvider = toolService.providers.find((p) => p.name === 'cindy_helper');
  assert.ok(helperProvider?.toHostTools);
  const helperRuntime = helperProvider.toHostTools({
    sessionId: 'caller-host',
    agentKind: 'claude-code',
    workingDir: root,
  });
  t.after(() => helperRuntime.close());

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await helperRuntime.call(name, args);
    return JSON.parse((res.content.find((item) => item.type === 'text') as { text: string }).text);
  };

  const inbox = await callTool('list_tasks', { view: 'inbox' });
  assert.equal(inbox.ok, true, JSON.stringify(inbox));
  assert.equal(inbox.counts.inbox, 1);
  assert.equal(inbox.counts.working, 1);
  assert.equal(inbox.tasks.length, 1);
  assert.equal(inbox.tasks[0].id, 'pending-host');
  assert.equal(inbox.tasks[0].waiting, true);
  assert.equal(inbox.tasks[0].queuedCount, 1);
  assert.equal(inbox.tasks[0].action, '等待确认');

  const working = await callTool('list_tasks', { view: 'working' });
  assert.equal(working.ok, true, JSON.stringify(working));
  assert.deepEqual(working.tasks.map((item: { id: string }) => item.id), ['followed-host']);
  assert.equal(working.tasks[0].following, true);

  const openRes = await callTool('open_session', { session_id: 'pending-host' });
  assert.equal(openRes.ok, false);
});
