import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { SCHEDULE_WEBHOOK_LIMITS, Scheduler, type CreateScheduleInput, type FireContext, type Schedule } from '@cindy/maker-scheduler';
import { prStatusKey, type PrStatusResult } from '@cindy/maker-shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { WebSocketServer, type WebSocket } from 'ws';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { createPrFollowRuntime } from '../../../../desktop/src/main/git-context/prFollowRuntimeCore.js';
import type { PrStatusQuery } from '../../../../desktop/src/main/git-context/prStatusService.js';
import { DrizzleScheduleStorage } from '../../../../desktop/src/main/scheduler-host/storage.js';
import { createMaintenanceServices, type ReceiverPorts } from '../../assembly/maintenance-services.js';

const deadline = { timeout: 30_000 };
const limits = SCHEDULE_WEBHOOK_LIMITS as unknown as Record<'debounceMs' | 'minGapMs' | 'retryMs', number>;
const productLimits = { ...limits };
before(() => { Object.assign(limits, { debounceMs: 20, minGapMs: 20, retryMs: 50 }); });
after(() => { Object.assign(limits, productLimits); });

const PR = 'https://github.com/fixture/repo/pull/7';
const WATCH = '__github_pr_watch__';

async function until(predicate: () => boolean, label: string, ms = 8_000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

// real-wait: a run that must not happen has no event to await, so a repeated delivery gets time to start one.
const quiet = () => new Promise(resolve => setTimeout(resolve, 200));
// real-wait: the start comparison waits 400 ms in these tests and reports nothing when it decides not to run.
const comparisonOver = () => new Promise(resolve => setTimeout(resolve, 700));

async function fakeCloud(t: TestContext) {
  const requests: string[] = [], acked: string[] = [], sockets: Array<{ token: string; socket: WebSocket }> = [];
  const endpoints = new Map<string, Record<string, unknown>>();
  const github = { available: true, login: 'fixture', endpointId: 'whk-github', repositories: [] as string[], prSubscriptions: true };
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const route = `${req.method} ${req.url}`, token = req.headers.authorization!.replace('Bearer ', '');
      requests.push(`${token} ${route}`);
      const body = () => JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const reply = (status: number, value?: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(value === undefined ? undefined : JSON.stringify(value));
      const scheduleId = /^PUT \/api\/v1\/endpoints\/by-schedule\/(.+)$/.exec(route)?.[1];
      if (scheduleId) {
        const endpoint = { id: `whk-${scheduleId}`, url: `https://webhook.invalid/${scheduleId}`, scheduleId, ...body(),
          hasSecret: false, status: 'active', lastReceivedAt: null };
        endpoints.set(scheduleId, endpoint);
        return reply(201, endpoint);
      }
      if (route === 'GET /api/v1/endpoints') return reply(200, { endpoints: [...endpoints.values()] });
      if (route === 'GET /api/v1/github') return reply(200, github);
      if (route === 'PUT /api/v1/github/repositories') {
        github.repositories = body().repositories;
        return reply(200, github);
      }
      if (req.method === 'DELETE') return reply(204);
      return reply(404, { error: { code: 'NOT_FOUND' } });
    });
  });
  const wss = new WebSocketServer({ server: http, path: '/ws' });
  wss.on('connection', (socket, req) => {
    sockets.push({ token: req.headers.authorization!.replace('Bearer ', ''), socket });
    socket.on('message', raw => { const frame = JSON.parse(String(raw)); if (frame.type === 'ack') acked.push(frame.batchId); });
    socket.send(JSON.stringify({ type: 'welcome', version: 1 }));
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, requests, acked, sockets, github,
    live: () => sockets.filter(({ socket }) => socket.readyState === socket.OPEN),
    push(scheduleId: string, batchId: string, events: Array<Record<string, unknown>>) {
      sockets.at(-1)!.socket.send(JSON.stringify({ type: 'events', batchId, scheduleId, omitted: 0,
        endpointId: scheduleId === WATCH ? 'whk-github' : `whk-${scheduleId}`,
        events: events.map(event => ({ receivedAt: Date.now(), ...event })) }));
    },
  };
}

async function fixture(t: TestContext, { graceMs = 30 } = {}) {
  const cloud = await fakeCloud(t);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schedule-cloud-'));
  const fires: Array<{ owner: string; scheduleId: string; ctx: FireContext }> = [], skipped: string[] = [];
  let outcome: (ctx: FireContext) => Promise<{ sessionId: string; deferred?: boolean }> = async () => ({ sessionId: 'session' });
  const closers: Array<() => Promise<void>> = [];
  const open = async (owner: string) => {
    const ownerRoot = path.join(root, owner);
    await fs.mkdir(ownerRoot, { recursive: true });
    const db = new Database(path.join(ownerRoot, 'account.sqlite'));
    for (const table of [schema.schedules, schema.scheduleRuns, schema.sessions, schema.messages]) {
      const { name, columns } = getTableConfig(table);
      db.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
    }
    const sql = drizzle(db, { schema });
    const storage = new DrizzleScheduleStorage(() => sql, () => {});
    const scheduler = new Scheduler({ storage, runner: { fire: async (schedule: Schedule, ctx: FireContext) => {
      fires.push({ owner, scheduleId: schedule.id, ctx });
      return outcome(ctx);
    } } });
    closers.push(async () => { await scheduler.stop(); db.close(); });
    const resources: ReceiverPorts = {
      ownerRoot, logger: {},
      credentials: { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() },
      options: { local: false, remote: {
        isSignedIn: () => true, baseUrl: () => cloud.url, getAccessToken: async () => owner, refreshAccessToken: async () => false,
        fetch, socketOptions: async () => ({}), logger: {}, githubPrHeads: urls => follow.githubPrHeads(urls),
        onGithubPrs: (urls, isCurrent, refresh) => follow.notifyGithubPrEvents(urls, isCurrent, refresh),
      } },
    };
    return { owner, db, storage, scheduler, resources };
  };
  let account = await open('owner-a');
  const state = { held: false, passive: false, offline: false };
  const status = { failed: 0, unresolved: 0, updated: '' };
  const results = (queries: readonly PrStatusQuery[]) => queries.map((query): PrStatusResult => ({
    ok: true, ...query, provider: 'github', status: 'open', title: 'Fixture', headSha: 'head-1',
    checks: { total: 2, failed: status.failed, passed: 2 - status.failed, pending: 0, skipped: 0 },
    unresolvedCount: status.unresolved, conflicts: false, metadata: { updated_at: `${status.failed}-${status.unresolved}${status.updated}` },
  } as unknown as PrStatusResult));
  const seen = new Map<string, PrStatusResult>();
  const follow = createPrFollowRuntime({
    scheduler: () => account.scheduler, storage: () => account.storage, scope: async () => account.owner, catchUpGraceMs: graceMs,
    statuses: () => ({
      async getStatuses(queries) {
        if (state.offline) throw new Error('fixture GitHub is offline');
        const found = results(queries);
        queries.forEach((query, index) => { seen.set(prStatusKey(query), found[index]!); follow.observe(query, found[index]!); });
        return found;
      },
      cachedStatuses: async queries => queries.map(query => seen.get(prStatusKey(query))),
    }),
    log: { info() {}, warn() {} },
  });
  const lease = { assertCurrent() { if (state.held) throw new Error('held'); } };
  let started: (() => void) | undefined;
  const maintenance = createMaintenanceServices({
    current: () => (state.held ? null : lease),
    holdGeneration: () => 1,
    assertWritable() { if (state.held) throw new Error('profile held'); },
    provisioning: () => null,
    receiver: () => (state.held ? null : account.resources),
    pluginEventRetryMs: 20,
    catchUpPullRequests: isCurrent => follow.catchUp(isCurrent),
    scheduler: {
      getSchedulerIfInitialized: () => (state.held ? null : account.scheduler),
      createFromTemplate: async () => assert.fail('unexpected template'),
      onStarted(listener) { started = listener; return () => { started = undefined; }; },
      skipWebhookBacklog: async id => { skipped.push(id); },
    },
  });
  t.after(async () => {
    state.held = true;
    follow.watch.reset();
    await maintenance.retire();
    await maintenance.pluginEventsIdle();
    for (const close of closers) await close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const create = (input: Partial<CreateScheduleInput>) => account.scheduler.create({
    name: 'Cloud routine', prompt: 'Look', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: true,
    agentKind: 'claude-code', useWorktree: false, notify: { desktop: false, feishu: false }, ...input,
  });
  const existing = async (input: Partial<CreateScheduleInput>) => {
    const schedule = await create(input);
    account.db.prepare('UPDATE schedules SET created_at = ? WHERE id = ?').run(Date.now() - 60_000, schedule.id);
    return schedule;
  };
  return {
    cloud, fires, skipped, state, status, maintenance, follow, create, existing,
    account: () => account,
    start() { follow.open(); started!(); },
    waiting: () => (follow.watch as unknown as { pending: Map<string, unknown> }).pending,
    connected: () => until(() => cloud.live().length === 1, 'the cloud connection'),
    healthy: () => until(() => maintenance.githubEventsHealthy(PR), 'pull request delivery'),
    setOutcome(next: typeof outcome) { outcome = next; },
    async hold() {
      state.held = true;
      follow.watch.reset();
      await maintenance.retire();
    },
    reopen() { follow.open(); state.held = false; },
    async release() { this.reopen(); started!(); },
    async switchOwner(owner: string) {
      state.held = true;
      follow.watch.reset();
      await maintenance.retire();
      account = await open(owner);
      state.held = false;
    },
  };
}

test('a webhook event runs its automation once, and the same delivery sent again is only acknowledged', deadline, async t => {
  const f = await fixture(t);
  const routine = await f.create({ webhookTrigger: {} });
  f.start();
  await f.connected();
  await until(() => f.cloud.requests.some(line => line.includes(`by-schedule/${routine.id}`)), 'the endpoint');
  f.cloud.push(routine.id, 'b1', [{ deliveryId: 'd1', event: 'deploy' }]);
  await until(() => f.fires.length === 1 && f.cloud.acked.includes('b1'), 'the first run');
  assert.deepEqual(f.fires[0]!.ctx.webhook?.events.map(event => event.deliveryId), ['d1']);
  f.cloud.push(routine.id, 'b1-again', [{ deliveryId: 'd1', event: 'deploy' }]);
  await until(() => f.cloud.acked.includes('b1-again'), 'the repeated delivery');
  await quiet();
  assert.equal(f.fires.length, 1);
});

test('an ordinary webhook automation shows the same address and counters as the desktop once the Host listens', deadline, async t => {
  const f = await fixture(t);
  const plain = await f.create({});
  const shown = (schedule: Schedule) => f.maintenance.capture()?.webhookStatus(schedule) ?? null;
  const unlisted = { ...plain, webhookTrigger: { endpointId: 'not-listening' } } as Schedule;
  assert.equal(shown(unlisted), null);
  f.start();
  await f.maintenance.pluginEventsIdle();
  assert.equal(shown(unlisted), null, 'a cloud link that was never opened is not reported as signed out');
  const routine = await f.create({ webhookTrigger: {} });
  await f.connected();
  await until(() => shown(routine)?.url !== undefined, 'the endpoint address');
  f.cloud.push(routine.id, 'b1', [{ deliveryId: 'd1', event: 'deploy' }]);
  await until(() => f.fires.length === 1 && f.cloud.acked.includes('b1'), 'the run');
  const status = shown(routine);
  assert.deepEqual([status?.receiver, status?.url, status?.connected, status?.received],
    ['cloud', `https://webhook.invalid/${routine.id}`, true, 1]);
  const viewed = f.maintenance.capture()!.webhookReceiver()!.operations['maker:schedule:webhook-status'];
  assert.deepEqual(status, await viewed(routine.id));
  await f.hold();
  assert.equal(shown(routine), null);
});

test('events from before the Host first opened are recorded as skipped, and a paused automation never runs', deadline, async t => {
  const f = await fixture(t);
  const [open, paused] = [await f.create({ webhookTrigger: {} }), await f.create({ webhookTrigger: {} })];
  await f.account().scheduler.pause(paused.id);
  f.start();
  await f.connected();
  await until(() => f.cloud.requests.some(line => line.includes(`by-schedule/${open.id}`)), 'the endpoint');
  f.cloud.push(open.id, 'old', [{ deliveryId: 'old', event: 'deploy', receivedAt: Date.now() - 60_000 }]);
  await until(() => f.skipped.length === 1 && f.cloud.acked.includes('old'), 'the skipped backlog');
  f.cloud.push(paused.id, 'paused', [{ deliveryId: 'p1', event: 'deploy' }]);
  f.cloud.push(open.id, 'new', [{ deliveryId: 'new', event: 'deploy' }]);
  await until(() => f.fires.length === 1, 'the later event');
  await quiet();
  assert.deepEqual(f.fires.map(fire => [fire.scheduleId, fire.ctx.webhook?.events.map(event => event.deliveryId)]), [[open.id, ['new']]]);
  assert.deepEqual(f.skipped, [open.id]);
});

test('while writes are stopped nothing runs or is acknowledged, and the redelivered event runs once afterwards', deadline, async t => {
  const f = await fixture(t);
  const routine = await f.create({ webhookTrigger: {} });
  f.start();
  await f.connected();
  await until(() => f.cloud.requests.some(line => line.includes(`by-schedule/${routine.id}`)), 'the endpoint');
  const last = f.cloud.sockets.at(-1)!.socket;
  await f.hold();
  await until(() => last.readyState !== last.OPEN, 'the connection to close');
  await quiet();
  assert.equal(f.cloud.live().length, 0);
  assert.deepEqual([f.fires.length, f.cloud.acked.length], [0, 0]);
  await f.release();
  await f.connected();
  f.cloud.push(routine.id, 'kept', [{ deliveryId: 'kept', event: 'deploy' }]);
  await until(() => f.fires.length === 1 && f.cloud.acked.includes('kept'), 'the redelivered event');
  await quiet();
  assert.equal(f.fires.length, 1);
});

test('an event whose run was still being prepared when writes stopped runs once afterwards', deadline, async t => {
  const f = await fixture(t);
  const routine = await f.create({ webhookTrigger: {} });
  f.start();
  await f.connected();
  await until(() => f.cloud.requests.some(line => line.includes(`by-schedule/${routine.id}`)), 'the endpoint');
  const preparing = Promise.withResolvers<{ sessionId: string; deferred: boolean }>();
  f.setOutcome(() => preparing.promise);
  f.cloud.push(routine.id, 'b1', [{ deliveryId: 'd1', event: 'deploy' }]);
  await until(() => f.fires.length === 1 && f.cloud.acked.includes('b1'), 'the first attempt');
  const held = f.hold();
  preparing.resolve({ sessionId: '', deferred: true });
  await held;
  await quiet();
  assert.deepEqual([f.fires.length, (await f.account().scheduler.listRuns(routine.id)).length], [1, 0]);
  f.setOutcome(async () => ({ sessionId: 'session' }));
  await f.release();
  await until(() => f.fires.length === 2, 'the run after writes resumed');
  await quiet();
  assert.deepEqual(f.fires.map(fire => fire.ctx.webhook?.events.map(event => event.deliveryId)), [['d1'], ['d1']]);
  assert.deepEqual((await f.account().scheduler.listRuns(routine.id)).map(run => run.status), ['success']);
  await f.hold();
  await f.release();
  await f.connected();
  await quiet();
  assert.equal(f.fires.length, 2, 'a finished run is not repeated by the next start');
});

test('a run that had already opened its task when writes stopped is not repeated afterwards', deadline, async t => {
  const f = await fixture(t);
  const routine = await f.create({ webhookTrigger: {} });
  f.start();
  await f.connected();
  await until(() => f.cloud.requests.some(line => line.includes(`by-schedule/${routine.id}`)), 'the endpoint');
  const running = Promise.withResolvers<{ sessionId: string }>();
  f.setOutcome(async ctx => { await ctx.onSessionBound!('task-1'); return running.promise; });
  f.cloud.push(routine.id, 'b1', [{ deliveryId: 'd1', event: 'deploy' }]);
  await until(() => f.fires.length === 1 && f.cloud.acked.includes('b1'), 'the run');
  const held = f.hold();
  running.resolve({ sessionId: 'task-1' });
  await held;
  for (let index = 0; index < 60; index++) {
    await f.account().storage.insertRun({ id: `later-${index}`, scheduleId: routine.id, firedAt: Date.now() + index, status: 'skipped' });
  }
  await f.release();
  await f.connected();
  await quiet();
  assert.equal(f.fires.length, 1);
});

test('events for the only webhook automation are dropped while it is paused, not kept for when it resumes', deadline, async t => {
  const f = await fixture(t);
  const routine = await f.create({ webhookTrigger: {} });
  await f.account().scheduler.pause(routine.id);
  f.start();
  await f.connected();
  await until(() => f.cloud.requests.some(line => line.includes(`by-schedule/${routine.id}`)), 'the endpoint');
  f.cloud.push(routine.id, 'paused', [{ deliveryId: 'p1', event: 'deploy' }]);
  await until(() => f.cloud.acked.includes('paused'), 'the dropped event');
  await f.account().scheduler.resume(routine.id);
  await quiet();
  assert.equal(f.fires.length, 0);
});

test('an event accepted but not yet run when the account changes stays with the old account', deadline, async t => {
  const f = await fixture(t);
  const routine = await f.create({ webhookTrigger: {} });
  f.start();
  await f.connected();
  await until(() => f.cloud.requests.some(line => line.includes(`by-schedule/${routine.id}`)), 'the endpoint');
  limits.debounceMs = 60_000;
  t.after(() => { limits.debounceMs = 20; });
  f.cloud.push(routine.id, 'waiting', [{ deliveryId: 'waiting', event: 'deploy' }]);
  await until(() => f.cloud.acked.includes('waiting'), 'the stored event');
  limits.debounceMs = 20;
  await f.switchOwner('owner-b');
  const own = await f.create({ webhookTrigger: {} });
  await f.release();
  await until(() => f.cloud.live().some(({ token }) => token === 'owner-b'), 'the new account connection');
  assert.deepEqual(f.cloud.live().map(({ token }) => token), ['owner-b']);
  await until(() => f.cloud.requests.some(line => line.includes(`by-schedule/${own.id}`)), 'the endpoint');
  f.cloud.push(routine.id, 'stray', [{ deliveryId: 'stray', event: 'deploy' }]);
  f.cloud.push(own.id, 'own', [{ deliveryId: 'own', event: 'deploy' }]);
  await until(() => f.fires.length === 1, 'the new account event');
  await quiet();
  assert.deepEqual(f.fires.map(fire => [fire.owner, fire.scheduleId]), [['owner-b', own.id]]);
  assert.equal(f.account().db.prepare('SELECT count(*) AS n FROM schedule_runs WHERE schedule_id = ?').get(routine.id)!['n' as never], 0);
});

test('nothing contacts the cloud until an automation needs it, then one connection is used', deadline, async t => {
  const f = await fixture(t);
  await f.create({});
  f.start();
  await f.maintenance.pluginEventsIdle();
  await quiet();
  assert.deepEqual(f.cloud.requests, []);
  await f.create({ webhookTrigger: {} });
  await f.connected();
  await f.create({ webhookTrigger: {} });
  await quiet();
  assert.equal(f.cloud.sockets.length, 1);
});

test('a review or a CI change on a followed pull request runs only the automations that follow that change', deadline, async t => {
  const f = await fixture(t);
  const ci = await f.create({ prTrigger: { url: PR, change: 'ci' } });
  const review = await f.create({ prTrigger: { url: PR, change: 'review' } });
  f.start();
  await f.healthy();
  assert.equal(f.fires.length, 0);
  f.status.failed = 1;
  f.cloud.push(WATCH, 'ci', [{ deliveryId: 'c1', event: 'check_suite', repository: 'fixture/repo', headSha: 'head-1' }]);
  await until(() => f.fires.length === 1, 'the CI run');
  f.status.unresolved = 1;
  f.cloud.push(WATCH, 'review', [{ deliveryId: 'r1', event: 'pull_request_review', repository: 'fixture/repo', number: 7 }]);
  await until(() => f.fires.length === 2 && f.cloud.acked.includes('review'), 'the review run');
  await quiet();
  assert.deepEqual(f.fires.map(fire => fire.scheduleId), [ci.id, review.id]);
  assert.deepEqual(f.fires[0]!.ctx.trigger, { kind: 'watch', source: 'pr-status', detail: PR });
});

test('a change missed while nobody was watching runs once after start, and the next start does not repeat it', deadline, async t => {
  const f = await fixture(t, { graceMs: 400 });
  const [missed, handled] = [await f.existing({ prTrigger: { url: PR, change: 'ci' } }), await f.existing({ prTrigger: { url: PR, change: 'review' } })];
  const otherKind = await f.existing({ prTrigger: { url: PR, change: 'review' }, name: 'Follows reviews only' });
  const seenBefore = async (id: string, checks: string, threads: number) => f.account().storage.insertRun({
    id: `before-${id}`, scheduleId: id, firedAt: Date.now() - 30_000, finishedAt: Date.now() - 20_000, status: 'success', triggerSource: 'pr-status',
    mrObservation: { url: PR, signature: ['open', 'head-1', checks, threads, '', 'false', ''].join('|') },
  } as Parameters<DrizzleScheduleStorage['insertRun']>[0]);
  await seenBefore(missed.id, '2,0,2,0,0', 1);
  await seenBefore(handled.id, '2,1,1,0,0', 1);
  await seenBefore(otherKind.id, '2,0,2,0,0', 1);
  Object.assign(f.status, { failed: 1, unresolved: 1 });
  f.start();
  await f.healthy();
  await until(() => f.fires.length === 1, 'the missed CI change');
  await comparisonOver();
  assert.deepEqual(f.fires.map(fire => fire.scheduleId), [missed.id]);
  const stored = await f.account().storage.lastSuccessfulMrObservation(missed.id);
  assert.match(stored!.signature, /^open\|head-1\|2,1,1,0,0\|1\|/);
  await f.hold();
  await f.release();
  await f.healthy();
  await comparisonOver();
  assert.equal(f.fires.length, 1, 'the same state is not run again after the next start');
});

test('an event kept by the cloud for a missed change replaces the start comparison instead of adding a run', deadline, async t => {
  const f = await fixture(t, { graceMs: 60_000 });
  const review = await f.existing({ prTrigger: { url: PR, change: 'review' } });
  f.status.unresolved = 2;
  f.start();
  await f.healthy();
  await until(() => f.waiting().has(review.id), 'the start comparison to wait');
  f.cloud.push(WATCH, 'kept', [{ deliveryId: 'r1', event: 'pull_request_review', repository: 'fixture/repo', number: 7, receivedAt: Date.now() - 60_000 }]);
  await until(() => f.fires.length === 1, 'the kept review');
  await quiet();
  assert.deepEqual([f.fires.map(fire => fire.scheduleId), f.waiting().size], [[review.id], 0]);
});

test('an event that brings the first status read is the only run for what it reports', deadline, async t => {
  const f = await fixture(t);
  await f.existing({ prTrigger: { url: PR, change: 'review' } });
  f.state.offline = true;
  f.status.unresolved = 2;
  f.start();
  await f.connected();
  await f.maintenance.pluginEventsIdle();
  await quiet();
  f.state.offline = false;
  f.cloud.push(WATCH, 'first', [{ deliveryId: 'r1', event: 'pull_request_review', repository: 'fixture/repo', number: 7 }]);
  await until(() => f.fires.length === 1, 'the review run');
  await quiet();
  assert.deepEqual([f.fires.length, f.waiting().size], [1, 0]);
});

test('a missed change is found at start even when the cloud cannot watch pull requests', deadline, async t => {
  const f = await fixture(t);
  f.cloud.github.available = false;
  const ci = await f.existing({ prTrigger: { url: PR, change: 'ci' } });
  f.status.failed = 1;
  f.start();
  await until(() => f.fires.length === 1, 'the start comparison');
  assert.equal(f.fires[0]!.scheduleId, ci.id);
});

test('an automation made after the Host opened is not run for what the pull request already showed', deadline, async t => {
  const f = await fixture(t);
  f.start();
  await f.maintenance.pluginEventsIdle();
  await quiet();
  f.status.failed = 1;
  await f.create({ prTrigger: { url: PR, change: 'ci' } });
  await f.healthy();
  await quiet();
  assert.deepEqual([f.fires.length, f.waiting().size], [0, 0]);
});

test('an automation made while the Host is still connecting is not run for what the pull request already showed', deadline, async t => {
  const f = await fixture(t);
  const older = await f.existing({ prTrigger: { url: PR, change: 'ci' } });
  f.status.failed = 1;
  const { scheduler } = f.account();
  const list = scheduler.list.bind(scheduler);
  const connecting = Promise.withResolvers<void>();
  t.mock.method(scheduler, 'list', async (filter?: Parameters<typeof list>[0]) => { await connecting.promise; return list(filter); });
  f.start();
  await new Promise(resolve => setTimeout(resolve, 5));
  await f.create({ prTrigger: { url: PR, change: 'ci' }, name: 'Made while connecting' });
  await new Promise(resolve => setTimeout(resolve, 5));
  connecting.resolve();
  await f.healthy();
  await until(() => f.fires.length > 0, 'the start comparison');
  await quiet();
  assert.deepEqual(f.fires.map(fire => fire.scheduleId), [older.id]);
});

test('an event that arrives after the start comparison already ran is not run again, but a newer one is', deadline, async t => {
  const f = await fixture(t);
  const review = await f.existing({ prTrigger: { url: PR, change: 'review' } });
  f.status.unresolved = 2;
  f.start();
  await f.healthy();
  await until(() => f.fires.length === 1, 'the start comparison');
  f.cloud.push(WATCH, 'late', [{ deliveryId: 'r1', event: 'pull_request_review', repository: 'fixture/repo', number: 7, receivedAt: Date.now() - 60_000 }]);
  await until(() => f.cloud.acked.includes('late'), 'the late event');
  await quiet();
  assert.deepEqual([f.fires.length, f.waiting().size], [1, 0]);
  f.status.updated = 'commented';
  f.cloud.push(WATCH, 'newer', [{ deliveryId: 'r2', event: 'pull_request_review', repository: 'fixture/repo', number: 7 }]);
  await until(() => f.waiting().has(review.id), 'the newer review to be queued');
});

for (const [place, repository, number] of [['another pull request', 'fixture/repo', 8], ['the same number in another repository', 'fixture/other', 7]] as const) {
  test(`an automation moved to ${place} after its start comparison runs for reviews there`, deadline, async t => {
    const f = await fixture(t);
    const review = await f.existing({ prTrigger: { url: PR, change: 'review' } });
    f.status.unresolved = 2;
    f.start();
    await f.healthy();
    await until(() => f.fires.length === 1, 'the start comparison');
    const url = `https://github.com/${repository}/pull/${number}`;
    await f.account().scheduler.update(review.id, { prTrigger: { url, change: 'review' } });
    await f.follow.refreshSchedulePr(url);
    await quiet();
    assert.deepEqual([f.fires.length, f.waiting().size], [1, 0]);
    f.cloud.push(WATCH, 'moved', [{ deliveryId: 'r1', event: 'pull_request_review', repository, number }]);
    await until(() => f.waiting().has(review.id), 'the review there to be queued');
  });
}

test('an automation moved away and back is not run again for what it already caught up on, but a newer review is', deadline, async t => {
  const f = await fixture(t);
  const review = await f.existing({ prTrigger: { url: PR, change: 'review' } });
  f.status.unresolved = 2;
  f.start();
  await f.healthy();
  await until(() => f.fires.length === 1, 'the start comparison');
  const away = 'https://github.com/fixture/repo/pull/8';
  for (const url of [away, PR]) {
    await f.account().scheduler.update(review.id, { prTrigger: { url, change: 'review' } });
    await f.follow.refreshSchedulePr(url);
    await quiet();
  }
  f.cloud.push(WATCH, 'late', [{ deliveryId: 'r1', event: 'pull_request_review', repository: 'fixture/repo', number: 7, receivedAt: Date.now() - 60_000 }]);
  await until(() => f.cloud.acked.includes('late'), 'the late event');
  await quiet();
  assert.deepEqual([f.fires.length, f.waiting().size], [1, 0]);
  f.status.updated = 'commented';
  f.cloud.push(WATCH, 'newer', [{ deliveryId: 'r2', event: 'pull_request_review', repository: 'fixture/repo', number: 7 }]);
  await until(() => f.waiting().has(review.id), 'the newer review to be queued');
});

test('an automation made on the desktop while the Host was held is compared once the Host resumes', deadline, async t => {
  const f = await fixture(t);
  await f.create({ webhookTrigger: {} });
  f.start();
  await f.connected();
  await f.hold();
  await f.follow.refreshSchedulePr('https://github.com/fixture/repo/pull/8');
  await new Promise(resolve => setTimeout(resolve, 5));
  const ci = await f.create({ prTrigger: { url: PR, change: 'ci' } });
  f.status.failed = 1;
  await new Promise(resolve => setTimeout(resolve, 5));
  await f.release();
  await until(() => f.fires.length === 1, 'the change missed before the Host resumed');
  const fresh = await f.create({ prTrigger: { url: PR, change: 'ci' }, name: 'Made afterwards' });
  await f.follow.refreshSchedulePr(PR);
  await quiet();
  assert.deepEqual(f.fires.map(fire => fire.scheduleId), [ci.id], `${fresh.id} follows only later changes`);
});

test('an automation made as soon as a hold ends is not run for what the pull request already showed', deadline, async t => {
  const f = await fixture(t);
  await f.create({ webhookTrigger: {} });
  f.start();
  await f.connected();
  await f.hold();
  const older = await f.create({ prTrigger: { url: PR, change: 'ci' } });
  f.status.failed = 1;
  await new Promise(resolve => setTimeout(resolve, 5));
  f.reopen();
  await f.create({ prTrigger: { url: PR, change: 'ci' }, name: 'Made while the rest resumes' });
  await new Promise(resolve => setTimeout(resolve, 5));
  await f.maintenance.retire();
  await until(() => f.fires.length > 0, 'the comparison after the hold');
  await quiet();
  assert.deepEqual(f.fires.map(fire => fire.scheduleId), [older.id]);
});

test('a pull request that cannot be read at start is compared the next time it is read', deadline, async t => {
  const f = await fixture(t);
  const ci = await f.existing({ prTrigger: { url: PR, change: 'ci' } });
  const fresh = await f.create({ prTrigger: { url: PR, change: 'ci' }, name: 'Created after start' });
  f.account().db.prepare('UPDATE schedules SET created_at = ? WHERE id = ?').run(Date.now() + 60_000, fresh.id);
  f.state.offline = true;
  f.status.failed = 1;
  f.start();
  await f.connected();
  await quiet();
  assert.equal(f.fires.length, 0);
  f.state.offline = false;
  await f.follow.refreshSchedulePr(PR);
  await until(() => f.fires.length === 1, 'the later comparison');
  await quiet();
  assert.deepEqual(f.fires.map(fire => fire.scheduleId), [ci.id]);
});
