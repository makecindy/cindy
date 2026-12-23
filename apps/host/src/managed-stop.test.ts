import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishHostEndpoint, readHostEndpoint } from './control.mjs';
import { createOwnerBoundaryStop } from './agent/owner-boundary.ts';
import { finishHostShutdown } from './finish-host-shutdown.ts';
import { assembleHostStop } from './assembly/host-stop.ts';
import { createHostServer } from './server.mjs';

test('managed stop retains the original endpoint until accepted business work drains', { timeout: 5000 }, async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'managed stop '));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const instanceId = 'synthetic-stop';
  const token = 'synthetic-stop-token';
  let withdrawals = 0;
  let completed = false;
  const hostStop = assembleHostStop(() => {
    stopped.resolve(finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), server, {
      async handoff() {}, async prepare() {}, async dispose() {}, async stopProxy() {}, closeResources() {},
      releaseService() { withdrawals++; withdraw(); },
    }));
  }, { once() {} });
  const server = createHostServer({
    token, instanceId,
    async listSessions() { entered.resolve(); await release.promise; completed = true; return []; },
    cancelPendingAuth: waiting.resolve,
    claimStop: hostStop.claimStop,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const withdraw = publishHostEndpoint(profile, origin, instanceId);
  t.after(() => { release.resolve(); server.closeAllConnections(); server.close(); });
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-cindy-host-instance': instanceId };
  const business = fetch(origin + '/sessions', { headers });
  await entered.promise;
  const stop = await fetch(origin + '/control/stop', { method: 'POST', headers, body: JSON.stringify({ instanceId }) });
  assert.equal(stop.status, 202);
  assert.deepEqual(await stop.json(), { stopping: true });
  await waiting.promise;
  assert.equal(completed, false);
  assert.deepEqual(readHostEndpoint(profile), { instanceId, pid: process.pid, baseUrl: origin });
  assert.equal(withdrawals, 0);
  release.resolve();
  assert.deepEqual(await (await business).json(), { sessions: [] });
  await stopped.promise;
  assert.ok(completed);
  assert.equal(withdrawals, 1);
  assert.equal(readHostEndpoint(profile), null);
});
