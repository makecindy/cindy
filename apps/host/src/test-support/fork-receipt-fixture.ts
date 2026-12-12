import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import type { ForkRequest, ForkTarget } from '@cindy/maker-shared/fork-request';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions, messages } from '../../../desktop/src/main/localDb/schema.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureOwnerContext } from '../../../desktop/src/main/ownerContext.js';
import { createForkOrchestration } from '../../../desktop/src/main/maker-orchestration/fork.js';
import { openHostForkRequests } from '../agent/fork-request-recovery.js';
import { HistoryWriteIsolation, physicalHistoryDirectory } from '../agent/history-write-isolation.js';

export const forkRequest: ForkRequest = {
  version: 1, action: 'create', requestId: '27430f47-7089-49d0-a7db-aac08969b092',
  sourceSessionId: 'source', messageClientId: 'reply',
};

export function openForkDatabase(root: string) {
  const raw = new Database(path.join(root, 'sessions.db'));
  const db = drizzle(raw, { schema });
  for (const table of [sessions, messages]) {
    const { name, columns } = getTableConfig(table);
    raw.exec(`CREATE TABLE IF NOT EXISTS "${name}" (${columns.map(column =>
      `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }
  const owner = 'fixture-owner';
  if (!db.select().from(sessions).all().length) {
    db.insert(sessions).values({
      id: 'source', title: 'Source', workingDir: root, agentKind: 'pi', sdkSessionId: 'source-native',
      model: 'fixture-model', providerId: 'fixture-provider', createdAt: 1, updatedAt: 1,
    }).run();
    db.insert(messages).values([
      { id: 'q', clientId: 'q', sessionId: 'source', role: 'user', content: '"question"', createdAt: 1 },
      { id: 'a', clientId: 'reply', sessionId: 'source', role: 'assistant', content: '"answer"', createdAt: 2 },
    ]).run();
  }
  configureUserDataDir(root);
  configureOwnerContext({ read: () => ({ dataOwnerId: owner, generation: 1, boundaryPending: false }), fallbackBaseDir: () => root });
  const client = createDbClientForHandle({ db: raw, drizzle: db });
  setCurrentDbClient(client, owner);
  return { client, db, raw, owner, async close() {
    clearCurrentDbClient(client);
    await client.dispose();
    raw.close();
  } };
}

export async function openForkFixture(root: string, atSharedAuthorization?: () => void, ownerDirectory = root) {
  const database = openForkDatabase(root);
  const { client, owner, raw, db } = database;
  const isolation = new HistoryWriteIsolation(path.join(root, 'targets.db'));
  const target = physicalHistoryDirectory(root);
  const scope = { owner, profileRoot: root, ownerDirectory, isolation, assertOwner() {}, assertEmbeddedWriterQuiesced() {} };
  const requests = await openHostForkRequests(scope);
  const calls = path.join(root, 'native-calls');
  const unsupported = async (): Promise<never> => { throw new Error('unexpected shared fork'); };
  const sdk = async () => {
    fs.appendFileSync(calls, 'native\n');
    return { newSdkSessionId: 'native-child', uuidMap: new Map<string, string>() };
  };
  const fork = createForkOrchestration({
    getMaker: () => ({ forkSdkSession: sdk }), resolveHandoffWindow: async () => null,
    sharedTask: { authorizeHistory: async () => { atSharedAuthorization?.(); return unsupported(); }, authorizeExecutor: unsupported, release: unsupported, invoke: unsupported },
  });
  const ports = {
    db: client, caller: 'fixture-caller', assertWrite() {}, assertReply() {},
    enqueue: <T>(work: () => Promise<T>) => work(),
    bindExecution: (child: string, execution: string) => ({
      target: { resources: [target], executor: execution, baseline: child },
      fork: fork.forkSessionAtMessage, admitTarget: async (target: ForkTarget) => target,
    }),
    verify: { terminated: async () => true, consistent: async () => db.select().from(sessions).all().length === 2 },
  };
  return {
    requests, ports, scope, db, raw, isolation, target, calls,
    async close() {
      await requests.close();
      isolation.close();
      await database.close();
    },
  };
}
