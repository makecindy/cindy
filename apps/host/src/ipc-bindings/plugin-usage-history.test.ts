import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { findHostIpcEntry, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { runPluginUsageTransaction } from '../../../desktop/src/main/localDb/worker/opHandlers/pluginUsageTx.js';
import { deliverPluginRead } from '../../../desktop/src/main/plugin-usage/historyDelivery.js';
import type { PluginUsageSummary } from '../../../desktop/src/shared/pluginUsage.js';
import { ghostsFamily } from '../assembly/ghosts.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const subject = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const history = 'ghosts:usage-history';
const detail = 'ghosts:usage-history-summary';

test('window history uses one WAL snapshot across a clear and rejects a previous account receipt', async context => {
  const t = lifoCleanup(context);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = (name: string) => {
    const db = new Database(path.join(dir, name));
    t.after(() => db.close());
    db.pragma('journal_mode = WAL');
    for (const migration of ['0128_demonic_odin', '0132_abnormal_dazzler']) {
      db.exec(fs.readFileSync(new URL('../../../desktop/drizzle/' + migration + '.sql', import.meta.url), 'utf8'));
    }
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,status TEXT)');
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    t.after(() => clearCurrentDbClient(client));
    const seed = () => {
      db.prepare("INSERT INTO plugin_usage_subjects(id,ghost_id,display_name,source_kind,recording_started_at) VALUES (?,'plugin','Installed','manual',1)").run(subject);
      db.prepare("INSERT INTO sessions VALUES ('task',?,'active')").run(name);
      db.prepare("INSERT INTO plugin_usage_events(call_id,subject_id,history_generation,occurred_at,tool_name,session_id) VALUES ('call',?,0,2,'tool','task')").run(subject);
    };
    return { db, client, seed };
  };
  const a = open('A'), b = open('B');
  let owner = { dataOwnerId: 'A', ownerGeneration: 1 };
  const readOwner = () => ({ ...owner, canEnterApp: true });
  setCurrentDbClient(a.client, 'A');
  const instanceId = 'usage-fixture';
  const token = 'fixture-token';
  const route = createHostIpcRoute({
    entries: HOST_IPC_FAMILIES.ghosts, instanceId, bindings: ghostsFamily.bind(testAssemblyContext()),
    readOwnerStamp: readOwner, assertWritable: () => assert.fail('Unexpected write'),
    captureReplyScope: () => () => true,
  });
  let beforeReply: (() => void) | undefined;
  const server = createHostServer({ token, instanceId, getAuthState: readOwner, isOwnerReady: () => true, probe: () => ({}),
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const reply = await route.handle(request);
      beforeReply?.();
      return reply;
    } },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const proxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    token, instanceId, readOwner, applyAuthState() {} });
  const invoke = (key: string, args: string[]) => proxy.invoke(findHostIpcEntry(key)!, args);
  const summary = () => invoke(detail, [subject]) as Promise<PluginUsageSummary | null>;
  assert.deepEqual(await invoke(history, []), []);
  assert.equal(await summary(), null);
  await assert.rejects(invoke(detail, ['invalid']), /INVALID_PARAMS/);
  a.seed(); b.seed();
  assert.deepEqual(await invoke(history, []), [{ subjectId: subject, ghostId: 'plugin', displayName: 'Installed', sourceKind: 'manual' }]);
  const writer = new Database(a.db.name);
  t.after(() => writer.close());
  let clears = 0;
  a.db.function('observe_start', (start: number) => {
    if (!clears) {
      runPluginUsageTransaction(writer, { action: 'clear', now: 9, subjectId: subject });
      clears++;
    }
    return start;
  });
  a.db.exec(`CREATE TEMP VIEW plugin_usage_subjects AS
    SELECT id, observe_start(recording_started_at) AS recording_started_at,ghost_id,display_name,source_kind
    FROM main.plugin_usage_subjects`);
  const first = await summary();
  assert.equal(clears, 1);
  assert.equal(first?.totalCalls, 1);
  assert.deepEqual(first?.recentTasks, [{ sessionId: 'task', title: 'A', lastUsedAt: 2 }]);
  const next = await summary();
  assert.equal(next?.totalCalls, 0);
  assert.deepEqual(next?.recentTasks, []);
  assert.equal(next?.recordingStartedAt, 9);
  beforeReply = () => setCurrentDbClient(a.client, 'A');
  await assert.rejects(summary(), /OWNER_CHANGED/);
  beforeReply = undefined;
  const arrived = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>();
  const old = deliverPluginRead(new AbortController().signal, readOwner, async () => {
    const value = await summary();
    arrived.resolve();
    await deliver.promise;
    return value;
  });
  await arrived.promise;
  owner = { dataOwnerId: 'B', ownerGeneration: 2 };
  setCurrentDbClient(b.client, 'B');
  deliver.resolve();
  await assert.rejects(old, /OWNER_CHANGED/);
  assert.equal((await summary())?.recentTasks[0]?.title, 'B');
  assert.equal(HOST_IPC_FAMILIES.ghosts.some(entry => entry.channel === 'ghosts:usage-summary'), false);
  assert.equal(findHostIpcEntry('ghosts:usage-summary')?.nativeOnly, true);
  assert.equal(findHostIpcEntry('ghosts:usage-clear'), undefined);
});
