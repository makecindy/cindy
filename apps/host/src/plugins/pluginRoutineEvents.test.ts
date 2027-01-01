import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { SCHEDULE_WEBHOOK_LIMITS, Scheduler, type FireContext, type Schedule } from '@cindy/maker-scheduler';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { DrizzleScheduleStorage } from '../../../desktop/src/main/scheduler-host/storage.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import {
  pluginEventSinkReady,
  pluginEventSourceStatus,
  pluginEventSubscriptionsFor,
} from '../../../desktop/src/main/scheduler-host/webhook/pluginEvents.js';
import { createMaintenanceServices, type ReceiverPorts } from '../assembly/maintenance-services.js';
import { bindMaintenanceScheduleMount } from '../assembly/maintenance-schedule-mount.js';
import { createHostPluginRoutineEvents, HOST_ROUTINE_EVENTS_NOT_READY } from './pluginRoutineEventsCore.js';

let fixtureCount = 0;
const limits = SCHEDULE_WEBHOOK_LIMITS as unknown as Record<'debounceMs' | 'pluginMinGapMs' | 'retryMs', number>;
const productLimits = { ...limits };
before(() => { Object.assign(limits, { debounceMs: 20, pluginMinGapMs: 20, retryMs: 50 }); });
after(() => { Object.assign(limits, productLimits); });

async function settle(predicate: () => boolean, label: string, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

function pluginGhost(id: string, revision = 'r1'): InstalledGhost {
  return {
    dir: `/plugins/${id}`,
    enabled: true,
    approval: { state: 'approved', revision },
    manifest: {
      id,
      name: id,
      version: '1.0.0',
      routineEvents: { events: [{ type: 'ticket.created', name: 'New ticket', fields: ['queue'] }] },
    },
  } as unknown as InstalledGhost;
}

async function createFixture(t: TestContext) {
  const id = `routine-${process.pid}-${++fixtureCount}`;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'routine-events-'));
  const db = new Database(path.join(root, 'account.sqlite'));
  for (const table of [schema.schedules, schema.scheduleRuns, schema.sessions]) {
    const { name, columns } = getTableConfig(table);
    db.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  const sql = drizzle(db, { schema });
  const fires: Array<{ scheduleId: string; webhook: FireContext['webhook'] }> = [];
  const scheduler = new Scheduler({
    storage: new DrizzleScheduleStorage(() => sql, () => {}),
    runner: {
      fire: async (schedule: Schedule, ctx: FireContext) => {
        fires.push({ scheduleId: schedule.id, webhook: ctx.webhook });
        return { sessionId: `session-${fires.length}` };
      },
    },
  });
  const remoteRequests: string[] = [];
  const resources: ReceiverPorts = {
    ownerRoot: root,
    logger: {},
    credentials: {
      encrypt: value => Buffer.from(value).toString('base64'),
      decrypt: value => Buffer.from(value, 'base64').toString(),
    },
    options: {
      local: false,
      remote: {
        isSignedIn: () => true,
        baseUrl: () => 'https://webhook.invalid',
        getAccessToken: async () => 'fixture-token',
        refreshAccessToken: async () => false,
        fetch: async input => {
          remoteRequests.push(String(input));
          throw new Error('fixture remote is offline');
        },
        socketOptions: async () => ({}),
        logger: {},
      },
    },
  };
  const state = { lease: { assertCurrent() {} } as { assertCurrent(): void } | null, hold: 1, writable: true,
    source: resources as ReceiverPorts | null };
  let started: (() => void) | undefined;
  const maintenance = createMaintenanceServices({
    current: () => state.lease,
    holdGeneration: () => state.hold,
    assertWritable() { if (!state.writable) throw new Error('profile held'); },
    provisioning: () => null,
    receiver: () => state.source,
    pluginEventRetryMs: 20,
    scheduler: {
      getSchedulerIfInitialized: () => (state.writable ? scheduler : null),
      createFromTemplate: async () => assert.fail('unexpected template'),
      onStarted(listener) { started = listener; return () => { started = undefined; }; },
    },
  });

  let installed: InstalledGhost | null = pluginGhost(id);
  const ghost = installed;
  const plugin = installedGhostStoragePart(ghost);
  let owner = 'owner-a';
  let running = true;
  const delivered: Array<[string, unknown]> = [];
  const spawned: string[] = [];
  const routines = createHostPluginRoutineEvents({
    getGhost: key => (installed && installedGhostStoragePart(installed) === key ? installed : null),
    isCurrent: candidate => owner === 'owner-a' && installed === candidate && state.writable,
    isRunning: () => running,
    deliver: (key, message) => { delivered.push([key, message]); },
    startResident: candidate => { spawned.push(installedGhostStoragePart(candidate)); },
  });
  routines.start();
  const isCurrent = () => owner === 'owner-a' && installed === ghost && state.writable;
  const publish = (eventId: string, data: Record<string, unknown> = { queue: 'billing' }, from = ghost) =>
    routines.handle(from, {
      action: 'publish', event: { id: eventId, type: 'ticket.created', occurredAt: 1, data },
    }, from === ghost ? isCurrent : () => owner === 'owner-a' && installed === from && state.writable);
  const createRoutine = (filters?: Array<{ field: string; operator: 'equals'; value: string }>) => scheduler.create({
    name: 'Triage tickets', prompt: 'Triage the new ticket', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: true, agentKind: 'claude-code', useWorktree: false, notify: { desktop: false, feishu: false },
    webhookTrigger: { source: { preset: 'plugin', sources: [{ plugin, events: ['ticket.created'], ...(filters ? { filters } : {}) }] } },
  });
  const counters = async (scheduleId: string) => {
    const handle = maintenance.capture()!.webhookReceiver('plugins')!;
    const status = await handle.operations['maker:schedule:webhook-status'](scheduleId) as { received: number; dispatched?: number };
    return { received: status.received, dispatched: status.dispatched ?? 0 };
  };
  const startScheduler = async () => {
    assert.ok(started, 'maintenance subscribed to scheduler start');
    started();
    await settle(() => pluginEventSinkReady(), 'plugin event receiver');
  };

  t.after(async () => {
    routines.close();
    await maintenance.retire();
    state.source = null;
    await maintenance.pluginEventsIdle();
    await maintenance.retire();
    await scheduler.stop();
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  return {
    scheduler, maintenance, routines, state, fires, remoteRequests, delivered, spawned, ghost, plugin, publish,
    createRoutine, startScheduler, isCurrent, root, counters,
    replaceInstall(next: InstalledGhost | null) { installed = next; },
    switchOwner(next: string) { owner = next; },
    setRunning(next: boolean) { running = next; },
    pluginGhost: (revision: string) => pluginGhost(id, revision),
  };
}

test('a declared plugin event fires its routine once on the Host and a repeat delivery is recognised', { timeout: 20000 }, async t => {
  const f = await createFixture(t);
  const routine = await f.createRoutine();
  assert.equal(pluginEventSinkReady(), false);
  assert.deepEqual(await f.publish('evt-before'), { ok: false, message: HOST_ROUTINE_EVENTS_NOT_READY });
  assert.equal(f.maintenance.capture()!.webhookStatus(routine), null);

  await f.startScheduler();
  const webhookStatus = f.maintenance.capture()!.webhookStatus(routine);
  assert.equal(webhookStatus?.hasSecret, true);
  assert.deepEqual(webhookStatus?.plugins?.map(item => item.plugin), [f.plugin]);
  assert.deepEqual(await f.publish('evt-1'), { ok: true, accepted: 1, duplicate: false });
  await settle(() => f.fires.length === 1, 'routine run');
  assert.equal(f.fires[0]!.scheduleId, routine.id);
  assert.equal(f.fires[0]!.webhook?.events.length, 1);
  assert.equal(f.fires[0]!.webhook?.events[0]!.source, `plugin:${f.plugin}`);
  assert.equal(f.fires[0]!.webhook?.events[0]!.event, 'ticket.created');

  assert.deepEqual(await f.publish('evt-1'), { ok: true, accepted: 0, duplicate: true });
  assert.deepEqual(await f.routines.handle(f.ghost, {
    action: 'publish', event: { id: 'evt-2', type: 'ticket.closed', occurredAt: 1, data: {} },
  }, f.isCurrent), { ok: false, message: 'Event type is undeclared' });
  assert.deepEqual(await f.counters(routine.id), { received: 1, dispatched: 1 });
  assert.equal(f.fires.length, 1);
  assert.deepEqual(f.remoteRequests, [], 'plugin events never wake the cloud webhook receiver');
});

test('plugins learn their own subscriptions, get started for them, and hear when they change', { timeout: 20000 }, async t => {
  const f = await createFixture(t);
  await f.startScheduler();
  assert.deepEqual(await f.routines.handle(f.ghost, { action: 'subscriptions' }, f.isCurrent), { ok: true, subscriptions: [] });
  await f.createRoutine([{ field: 'queue', operator: 'equals', value: 'billing' }]);
  await settle(() => f.delivered.length === 1, 'subscription push');
  const expected = [{ events: ['ticket.created'], filters: [{ field: 'queue', operator: 'equals', value: 'billing' }] }];
  assert.deepEqual(f.delivered[0], [f.plugin, { type: 'routine-subscriptions', subscriptions: expected }]);
  assert.ok(f.spawned.includes(f.plugin), 'an event-only plugin is started once it is subscribed');
  assert.equal(f.routines.isSubscribed(f.plugin), true);
  assert.deepEqual(await f.routines.handle(f.ghost, { action: 'subscriptions' }, f.isCurrent), { ok: true, subscriptions: expected });

  assert.deepEqual(await f.publish('evt-other-queue', { queue: 'sales' }), { ok: true, accepted: 0, duplicate: false });
  assert.deepEqual(await f.publish('evt-billing', { queue: 'billing' }), { ok: true, accepted: 1, duplicate: false });
  await settle(() => f.fires.length === 1, 'filtered routine run');
  assert.deepEqual(await f.routines.handle(f.ghost, { action: 'status', status: 'listening' }, f.isCurrent), { ok: true });
  assert.equal(pluginEventSourceStatus(f.plugin).state, 'listening');
  f.routines.stateChanged(f.plugin, 'crashed');
  assert.equal(pluginEventSourceStatus(f.plugin).reportedAt, undefined);
});

test('revoked approval, a replaced install and another account are all refused without a run', { timeout: 20000 }, async t => {
  const f = await createFixture(t);
  const routine = await f.createRoutine();
  await f.startScheduler();
  const pushes = f.delivered.length;

  const revoked = { ...f.ghost, enabled: false } as InstalledGhost;
  f.replaceInstall(revoked);
  assert.deepEqual(await f.publish('evt-revoked'), { ok: false, message: 'Plugin owner or installation changed' });
  assert.deepEqual(await f.publish('evt-revoked', undefined, revoked),
    { ok: false, message: 'Routine events are not declared or the plugin is disabled' });

  const replacement = f.pluginGhost('r2');
  f.replaceInstall(replacement);
  assert.deepEqual(await f.publish('evt-replaced'), { ok: false, message: 'Plugin owner or installation changed' });
  assert.deepEqual(await f.routines.handle(f.ghost, { action: 'subscriptions' }, f.isCurrent),
    { ok: false, message: 'Plugin owner or installation changed' });

  f.replaceInstall(f.ghost);
  f.switchOwner('owner-b');
  assert.deepEqual(await f.publish('evt-other-account'), { ok: false, message: 'Plugin owner or installation changed' });
  await f.createRoutine([{ field: 'queue', operator: 'equals', value: 'vip' }]);
  await settle(() => pluginEventSubscriptionsFor(f.plugin).length === 2, 'the receiver to see the new routine');
  assert.equal(f.delivered.length, pushes, 'subscriptions are not pushed into another account');

  f.switchOwner('owner-a');
  assert.deepEqual(await f.publish('evt-replaced'), { ok: true, accepted: 1, duplicate: false });
  await settle(() => f.fires.length === 1, 'run after the original install is current again');
  assert.deepEqual(await f.counters(routine.id), { received: 1, dispatched: 1 });
  assert.equal(f.fires.length, 1);
});

test('a hold stops intake, keeps a half-written event from running, and the receiver returns after release', { timeout: 20000 }, async t => {
  const f = await createFixture(t);
  const routine = await f.createRoutine();
  await f.startScheduler();

  f.state.writable = false;
  f.state.hold = 2;
  await f.maintenance.retire();
  assert.equal(pluginEventSinkReady(), false);
  assert.deepEqual(await f.publish('evt-held'), { ok: false, message: 'Plugin owner or installation changed' });
  f.state.writable = true;
  await settle(() => pluginEventSinkReady(), 'receiver after release');
  assert.deepEqual(await f.publish('evt-held'), { ok: true, accepted: 1, duplicate: false });
  await settle(() => f.fires.length === 1, 'run after release');

  const original = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f.scheduler), 'get')!.value as Scheduler['get'];
  let holdDuringWrite = true;
  t.mock.method(f.scheduler, 'get', async function (this: Scheduler, ...args: Parameters<Scheduler['get']>) {
    const value = await original.apply(this, args);
    if (holdDuringWrite) {
      holdDuringWrite = false;
      f.state.hold = 3;
    }
    return value;
  });
  const midWrite = await f.publish('evt-mid-hold');
  assert.deepEqual(midWrite, { ok: false, message: 'Routine request failed; please retry later' });
  await f.maintenance.retire();
  await settle(() => pluginEventSinkReady(), 'receiver after the mid-write hold');
  assert.deepEqual(await f.publish('evt-mid-hold'), { ok: true, accepted: 1, duplicate: false });
  await settle(() => f.fires.length === 2, 'retried event runs once');
  assert.deepEqual(await f.counters(routine.id), { received: 2, dispatched: 2 });
  assert.equal(f.fires.length, 2);
  assert.deepEqual(f.remoteRequests, []);
});

test('an event still matching a routine cannot be committed after its plugin begins stopping', { timeout: 20000 }, async t => {
  const f = await createFixture(t);
  const routine = await f.createRoutine();
  await f.startScheduler();

  const original = f.scheduler.get.bind(f.scheduler);
  const matched = Promise.withResolvers<void>();
  const continueRead = Promise.withResolvers<void>();
  const gate = t.mock.method(f.scheduler, 'get', async (id: string) => {
    const value = await original(id);
    if (id === routine.id) {
      matched.resolve();
      await continueRead.promise;
    }
    return value;
  });

  const pending = f.publish('evt-disable-during-match');
  try {
    await Promise.race([matched.promise, pending.then(() => assert.fail('event did not reach the pending lookup'))]);
    f.replaceInstall({ ...f.ghost, enabled: false });
    continueRead.resolve();
    const result = await pending;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(await f.counters(routine.id), { received: 0, dispatched: 0 });
  } finally {
    continueRead.resolve();
    await pending.catch(() => {});
    gate.mock.restore();
  }

  await f.maintenance.retire();
  await settle(() => pluginEventSinkReady(), 'receiver restart after stopping the plugin');
  f.replaceInstall(f.ghost);
  assert.deepEqual(await f.publish('evt-disable-during-match'), { ok: true, accepted: 1, duplicate: false });
  await settle(() => f.fires.length === 1, 'retry after re-enabling the plugin');
  assert.deepEqual(await f.publish('evt-disable-during-match'), { ok: true, accepted: 0, duplicate: true });
  assert.deepEqual(await f.counters(routine.id), { received: 1, dispatched: 1 });
});

test('queued plugin events survive a receiver restart and are not run twice', { timeout: 20000 }, async t => {
  const f = await createFixture(t);
  const routine = await f.createRoutine();
  await f.startScheduler();
  const busy = t.mock.method(f.scheduler, 'getInflightCount', () => 1);
  assert.deepEqual(await f.publish('evt-queued'), { ok: true, accepted: 1, duplicate: false });
  await settle(() => busy.mock.callCount() > 0, 'the queue to find the routine busy');
  assert.equal(f.fires.length, 0, 'a busy routine keeps the event queued');
  const saved = JSON.parse(await fs.readFile(path.join(f.root, 'schedule-webhooks', 'state.json'), 'utf8'));
  assert.equal(saved.endpoints[routine.id].pending.length, 1);

  f.replaceInstall({ ...f.ghost, enabled: false });
  await f.maintenance.retire();
  busy.mock.restore();
  await settle(() => pluginEventSinkReady(), 'receiver restart');
  await settle(() => f.fires.length === 1, 'accepted event runs after restart with its plugin stopped');
  f.replaceInstall(f.ghost);
  assert.deepEqual(await f.publish('evt-queued'), { ok: true, accepted: 0, duplicate: true });
  assert.deepEqual(await f.counters(routine.id), { received: 1, dispatched: 1 });
  assert.equal(f.fires.length, 1);
});

test('opening webhook settings switches the same receiver to the cloud without dropping plugin intake', { timeout: 20000 }, async t => {
  const f = await createFixture(t);
  const routine = await f.createRoutine();
  await f.startScheduler();
  const mount = bindMaintenanceScheduleMount(() => ({ capture: () => f.maintenance.capture(), getMaker: () => null }));
  const viewed = await mount['maker:schedule:webhook-status']!([routine.id], {} as never) as { plugins?: Array<{ plugin: string }> };
  assert.deepEqual(viewed.plugins?.map(item => item.plugin), [f.plugin]);
  const capture = f.maintenance.capture()!;
  const handle = capture.webhookReceiver()!;
  assert.equal(handle, capture.webhookReceiver('plugins'));
  assert.equal(await handle.operations['maker:schedule:webhook-receiver'](), 'signed-out',
    'viewing a plugin event automation does not turn on the cloud receiver');
  assert.deepEqual(f.remoteRequests, []);
  await mount['maker:schedule:webhook-receiver']!([], {} as never);
  assert.equal(await handle.operations['maker:schedule:webhook-receiver'](), 'cloud');
  await settle(() => f.remoteRequests.length > 0, 'cloud reconciliation');
  assert.deepEqual(await f.publish('evt-cloud'), { ok: true, accepted: 1, duplicate: false });
  await settle(() => f.fires.length === 1, 'plugin run with the cloud receiver active');

  f.state.source = { ...f.state.source!, credentials: null };
  await f.maintenance.retire();
  await settle(() => pluginEventSinkReady(), 'plugin-only receiver without a credential store');
  assert.equal(f.maintenance.capture()!.webhookReceiver(), null);
  const plain = await mount['maker:schedule:webhook-status']!([routine.id], {} as never) as { plugins?: unknown[] };
  assert.equal(plain.plugins?.length, 1, 'plugin automations still show their sources without a credential store');
  await assert.rejects(async () => mount['maker:schedule:webhook-receiver']!([], {} as never), /Schedule webhooks are unavailable/);
});
