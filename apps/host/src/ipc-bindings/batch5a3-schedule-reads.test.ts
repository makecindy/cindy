import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { BUILTIN_TEMPLATES } from '@cindy/maker-scheduler';
import {
  HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_ENTRIES,
  hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  clearCurrentDbClient, setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { projectAutomationConsents } from '../../../desktop/src/main/localDb/schema.js';
import { assembleHostFamilies, createHostReplyScopes } from '../assembly/manifest.js';
import { makerProjectAutomationAssembly } from '../assembly/maker-project-automation.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { makerScheduleIpcBindings } from './maker-schedule.js';

const TEMPLATE = 'maker:schedule:list-templates';
const COST = 'maker:schedule:list-cost-summaries';
const SCRIPT = 'maker:schedule:script-capability-status';
const CONSENTS = 'maker:project-automation:list-consents';
const DELIVERY = 'maker:schedule:feishu-delivery';
const CHANNELS = [TEMPLATE, COST, SCRIPT, CONSENTS, DELIVERY] as const;
const TOKEN = 'fixture-schedule-token';
const INSTANCE = 'fixture-schedule-instance';

async function fixture(t: TestContext) {
  let owner = { dataOwnerId: 'owner-a', ownerGeneration: 0, canEnterApp: true };
  let pending = false;
  let held = true;
  let writableChecks = 0;
  let reads = 0;
  const installed = [
    { id: 'xd-atlassian', name: 'Fixture Jira', enabled: false },
    { id: 'xd-feishu', name: 'Fixture Feishu', enabled: true },
  ];
  let ghosts: { ownerId: string; readScheduleGhosts(): typeof installed } | null = {
    ownerId: owner.dataOwnerId,
    readScheduleGhosts: () => { reads++; return installed; },
  };
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE project_automation_consents (working_dir TEXT PRIMARY KEY, consented_at INTEGER, config_hash TEXT)');
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(client, owner.dataOwnerId);
  const row = { workingDir: '/fixture/project', consentedAt: 121, configHash: 'fixture-hash' };
  client.drizzle.insert(projectAutomationConsents).values(row).run();
  const storageWrites = () => (sqlite.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  const assertWritable = () => {
    writableChecks++;
    if (held) throw new Error('Profile held');
  };
  const isOwnerBoundaryPending = () => pending;
  const scopes = testAssemblyContext();
  const families = assembleHostFamilies([makerProjectAutomationAssembly], scopes);
  const bindings = {
    ...families['maker-project-automation'],
    ...makerScheduleIpcBindings({
      assertWritable, isOwnerBoundaryPending,
      isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
      getScheduleOperations: () => ({ [TEMPLATE]: () => BUILTIN_TEMPLATES,
        [DELIVERY]: () => { reads++; return { state: 'unavailable' }; } }),
      getScheduleGhosts: () => ghosts,
    }),
  };
  const entries = HOST_IPC_ENTRIES.filter(entry => CHANNELS.some(channel => channel === entry.channel));
  const logs: { channel: string; outcome: string }[] = [];
  const route = createHostIpcRoute({
    instanceId: INSTANCE, entries, assertWritable,
    bindings: Object.fromEntries(entries.map(entry => [entry.channel, bindings[entry.channel]!])),
    captureReplyScope: createHostReplyScopes(scopes),
    readOwnerStamp: () => owner, isOwnerBoundaryPending,
    log: event => logs.push(event),
  });
  let beforeReply: (() => Promise<void>) | undefined;
  const server = createHostServer({
    token: TOKEN, instanceId: INSTANCE, probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true,
    ipcRoute: {
      ...route,
      async handle(request: Parameters<typeof route.handle>[0]) {
        const result = await route.handle(request);
        await beforeReply?.();
        return result;
      },
    },
  });
  const releases: (() => void)[] = [];
  const requests = new Set<Promise<unknown>>();
  t.after(async () => {
    releases.forEach(release => release());
    await Promise.allSettled(requests);
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    clearCurrentDbClient(client);
    sqlite.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;

  function invoke(channel: typeof CHANNELS[number], options: { origin?: string; args?: unknown[] } = {}) {
    const entry = entries.find(candidate => candidate.channel === channel);
    assert.ok(entry, channel);
    const result = fetch(base + hostIpcPath(channel), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json',
        [HOST_INSTANCE_HEADER]: INSTANCE, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        ...(options.origin ? { origin: options.origin } : {}),
      },
      body: JSON.stringify({ args: options.args ?? [], owner }),
    }).then(async response => ({ status: response.status, body: await response.json() }));
    requests.add(result);
    void result.then(() => requests.delete(result), () => requests.delete(result));
    return result;
  }
  return {
    invoke, row, logs, storageWrites,
    rejectUntrusted(channel: typeof CHANNELS[number]) {
      const entry = entries.find(candidate => candidate.channel === channel)!;
      return route.handle({
        channel, caller: 'local-api:fixture', trustedNativeClient: false,
        headers: { [HOST_INSTANCE_HEADER]: INSTANCE, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
        body: { owner, args: [] },
      });
    },
    counts: () => ({ writableChecks, reads }),
    pauseReply() {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      releases.push(release.resolve);
      beforeReply = () => { entered.resolve(); return release.promise; };
      return { entered: entered.promise, release: release.resolve };
    },
    hold(value: boolean) { held = value; },
    pendingOwner() { pending = true; },
    switchOwner(dataOwnerId: string) { owner = { ...owner, dataOwnerId, ownerGeneration: owner.ownerGeneration + 1 }; },
    replaceDb() { setCurrentDbClient(client, owner.dataOwnerId); },
    clearGhosts() { ghosts = null; },
    disableFeishu() { installed[1]!.enabled = false; },
  };
}

test('5A-3a: the four local projections retain shapes and remain read-only under hold', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const baseline = f.storageWrites();
  const ok = (result: unknown) => ({ status: 200, body: { ok: true, result } });
  assert.deepEqual(await f.invoke(TEMPLATE), ok(BUILTIN_TEMPLATES));
  assert.deepEqual(await f.invoke(COST), ok([]));
  assert.deepEqual(await f.invoke(CONSENTS), ok([f.row]));
  const script = await f.invoke(SCRIPT);
  assert.equal(script.status, 200);
  assert.equal(script.body.ok, true);
  assert.deepEqual(script.body.result.statuses.filter((item: { capability: string }) =>
    item.capability === 'feishu.read' || item.capability === 'jira.read'), [
    { capability: 'jira.read', state: 'ghost-asleep', ghostName: 'Fixture Jira' },
    { capability: 'feishu.read', state: 'ok' },
  ]);
  f.clearGhosts();
  assert.deepEqual(await f.invoke(SCRIPT), ok({ statuses: [] }));
  assert.equal(f.counts().writableChecks, 0);
  assert.equal(f.counts().reads, 2);
  assert.equal(f.storageWrites(), baseline);
  assert.equal(f.logs.some(log => log.outcome === 'result_mismatch'), false);
});

test('5A-3a: browser-origin calls and invalid arguments cannot reach the read ports', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  for (const channel of CHANNELS) {
    assert.equal((await f.rejectUntrusted(channel)).status, 403, channel);
    const res = await f.invoke(channel, { origin: 'http://127.0.0.1' });
    assert.equal(res.status, 403, channel);
    const invalid = await f.invoke(channel, { args: ['extra', 'fixture-confirmation-secret'] });
    assert.equal(invalid.status, 400, channel);
  }
  assert.deepEqual(f.counts(), { writableChecks: 0, reads: 0 });
});

for (const boundary of ['owner generation', 'DB swap', 'Ghost runtime swap', 'hold'] as const) {
  test(`5A-3a: ${boundary} at HTTP writeout settles the read in its original scope`, { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    const channel = boundary === 'DB swap' ? CONSENTS : boundary === 'Ghost runtime swap' ? SCRIPT : COST;
    const gate = f.pauseReply();
    f.hold(false);
    const pending = f.invoke(channel);
    await Promise.race([gate.entered, pending.then(() => assert.fail('response bypassed the reply latch'))]);
    if (boundary === 'owner generation') { f.switchOwner('owner-b'); f.switchOwner('owner-a'); }
    if (boundary === 'DB swap') f.replaceDb();
    if (boundary === 'Ghost runtime swap') f.clearGhosts();
    if (boundary === 'hold') f.hold(true);
    gate.release();
    const response = await pending;
    assert.equal(response.status, boundary === 'hold' ? 200 : 409);
    assert.equal(response.body.ok, boundary === 'hold');
  });
}

test('5A-3a: disabling a Ghost in the same runtime before HTTP writeout updates capability status', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const gate = f.pauseReply();
  const pending = f.invoke(SCRIPT);
  await Promise.race([gate.entered, pending.then(() => assert.fail('response bypassed the reply latch'))]);
  assert.equal(f.counts().reads, 1);
  f.disableFeishu();
  gate.release();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.result.statuses.find((status: { capability: string }) => status.capability === 'feishu.read'),
    { capability: 'feishu.read', state: 'ghost-asleep', ghostName: 'Fixture Feishu' });
  assert.equal(f.counts().reads, 2);
});

test('5A-3a: pending owner re-entry refuses every projection', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  f.pendingOwner();
  for (const channel of CHANNELS) assert.equal((await f.invoke(channel, { args: channel === DELIVERY ? ['plan'] : [] })).status, 409, channel);
  assert.deepEqual(f.counts(), { writableChecks: 0, reads: 0 });
});

test('Feishu status rejects tokens before reading and discards a previous DB reply after a swap', async t => {
  const f = await fixture(t);
  for (const token of ['', null, 'fixture-confirmation-secret']) {
    const response = await f.invoke(DELIVERY, { args: ['plan', token] });
    assert.equal(response.status, 400);
    assert.ok(!JSON.stringify(response.body).includes('fixture-confirmation-secret'));
  }
  assert.deepEqual(f.counts(), { writableChecks: 0, reads: 0 });
  assert.ok(!JSON.stringify(f.logs).includes('fixture-confirmation-secret'));
  assert.deepEqual(await f.invoke(DELIVERY, { args: ['plan'] }),
    { status: 200, body: { ok: true, result: { state: 'unavailable' } } });
  const gate = f.pauseReply();
  const pending = f.invoke(DELIVERY, { args: ['plan'] });
  await Promise.race([gate.entered, pending.then(() => assert.fail('reply bypassed the latch'))]);
  f.replaceDb();
  gate.release();
  assert.equal((await pending).status, 409);
});

test('5A-3a: consent revocation stays unregistered while template creation and pre-run hook test stay connection-bound native writers', () => {
  assert.equal(
    HOST_IPC_ENTRIES.some(entry => entry.channel === 'maker:project-automation:revoke-consent'),
    false,
    'maker:project-automation:revoke-consent',
  );
  const template = HOST_IPC_ENTRIES.filter(entry => entry.channel === 'maker:schedule:create-from-template');
  assert.equal(template.length, 1);
  assert.equal(template[0].documentScope, 'connection');
  assert.equal(template[0].nativeOnly, true);
  const preRunHookTest = HOST_IPC_ENTRIES.filter(entry => entry.channel === 'maker:schedule:test-pre-run-hook');
  assert.equal(preRunHookTest.length, 1);
  assert.equal(preRunHookTest[0].nativeOnly, true);
  assert.equal(preRunHookTest[0].documentScope, 'connection');
  assert.equal(preRunHookTest[0].access, 'write');
  assert.equal(preRunHookTest[0].awaitsAcceptedWork, true);
  assert.deepEqual(preRunHookTest[0].audience, ['local']);
  assert.equal(preRunHookTest[0].sender, 'trusted-app-renderer');
});
