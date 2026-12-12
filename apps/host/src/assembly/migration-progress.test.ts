import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { createHostServer } from '../server.mjs';
import { beginDbMigrationStartupProgress, getDbMigrationStartupProgress } from '../../../desktop/src/main/localDb/dbMigrationStartupState.js';
import { createMigrationProgress } from './migration-progress.js';

test('late readers use only the active in-memory opener; termination reclaims even unattached bindings', async t => {
  const projection = createMigrationProgress();
  const server = createHostServer({ service: {}, token: 'fixture', instanceId: 'pinned',
    migrationProgress: projection, isStartupSettled: () => false, isOwnerReady: () => false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  t.after(() => { projection.finish(); server.closeAllConnections(); server.close(); });
  const headers = { 'x-cindy-host-instance': 'pinned', authorization: 'Bearer fixture', [route.challenge]: randomUUID() };
  const send = (path: string, method: string, extra?: Record<string, string>) => fetch('http://127.0.0.1:' + port + path,
    { method, headers: { ...headers, ...extra } });
  const stopped = Promise.withResolvers<void>();
  const pending = send(route.bind, 'POST');
  let job!: ReturnType<typeof beginDbMigrationStartupProgress>;
  const opening = projection.open({ owner: 'alice', generation: 1, realm: 'global' }, () => true, () => {
    job = beginDbMigrationStartupProgress({ totalBytes: 120, totalMigrations: 2 });
    job.update({ progress: 30, copiedBytes: 32 });
    return stopped.promise;
  });
  t.after(() => { job.finish(); stopped.resolve(); });
  const unused = await (await pending).json();
  assert.ok(unused.handle);
  const rebound = { [route.challenge]: randomUUID() };
  const active = await (await send(route.bind, 'POST', rebound)).json();
  assert.notEqual(active.handle, unused.handle);
  const proof = { ...rebound, [route.header]: active.handle };
  assert.equal((await send(route.path, 'GET', { [route.header]: active.handle })).status, 403);
  const io = [t.mock.method(Database.prototype, 'prepare'), t.mock.method(Database.prototype, 'exec'),
    ...(['openSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'unlinkSync'] as const).map(k => t.mock.method(fs, k))];
  const expected = getDbMigrationStartupProgress();
  assert.deepEqual((await (await send(route.path, 'POST', proof)).json()).progress, expected);
  const stream = await send(route.path, 'GET', proof);
  const reader = stream.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.deepEqual(JSON.parse(first.slice('data: '.length)).progress, expected);
  for (const op of io) assert.equal(op.mock.callCount(), 0, op.name);
  assert.equal(projection.bindingCount, 2);
  const unrelated = beginDbMigrationStartupProgress({ totalBytes: 999, totalMigrations: 1 });
  try { assert.equal((await (await send(route.path, 'POST', proof)).json()).progress, null); }
  finally { unrelated.finish(); }
  job.finish();
  stopped.resolve();
  await opening;
  assert.equal(projection.bindingCount, 0);
  assert.equal((await send(route.path, 'POST', { [route.header]: unused.handle })).status, 403);
});
