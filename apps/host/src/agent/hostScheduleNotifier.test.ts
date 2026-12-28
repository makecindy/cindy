import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName, type Table } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import {
  claimRunNotification,
  enqueuePendingRunNotifications,
  listPendingRunNotifications,
  readRunNotificationSummaries,
  runNotificationKey,
} from '../../../desktop/src/main/scheduler-host/runNotificationStoreCore.js';
import { WecomGroupNotificationCore } from '../../../desktop/src/main/wecomGroupNotificationCore.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostScheduleNotifier, type HostFeishuNotificationPort, type HostScheduleNotificationPorts } from './hostScheduleNotifierCore.js';

function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-schedule-notifier-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks] as Table[]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
      .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  const signIn = (ownerId: string) => {
    configureHostOwner({ userDataDir: root, ownerId });
    setCurrentDbClient(client, ownerId);
  };
  signIn('owner-a');
  t.after(() => { clearCurrentDbClient(client); configureHostOwner({ userDataDir: root, ownerId: null }); sqlite.close(); });
  const sent: string[] = [];
  const warnings: string[] = [];
  const state = { writable: true, checksLeft: Infinity, owner: 'ou_owner' as string | null, connected: true, feishuError: null as unknown, wecomError: null as unknown };
  const deliver = (label: string, markdown: string, error: unknown) => {
    sent.push(`${label}: ${markdown.split('\n')[0]}`);
    if (error) throw error;
  };
  const feishu: HostFeishuNotificationPort = {
    ownerOpenId: () => state.owner,
    async sendToOwner(openId, markdown) { deliver(`feishu ${openId}`, markdown, state.feishuError); },
    async sendForSession(sessionId, markdown) { deliver(`feishu task ${sessionId}`, markdown, state.feishuError); },
  };
  const ports: HostScheduleNotificationPorts = {
    feishu: check => { check(); return state.connected ? feishu : null; },
    async publishWecom(markdown, check) { check(); deliver('wecom', markdown, state.wecomError); },
  };
  const create = () => createHostScheduleNotifier({
    ports: () => ports,
    assertWritable() { if (!state.writable || state.checksLeft-- <= 0) throw new Error('profile held'); },
    hasUnrecoveredMatchingFailure: async run => run.errorMsg === 'known',
    logger: { warn: message => { warnings.push(message); } },
  });
  return { root, sqlite, sent, warnings, state, create, signIn };
}

const schedule = (notify: Partial<Schedule['notify']>, patch: Partial<Schedule> = {}) => ({
  id: 'schedule', name: 'Daily report', agentKind: 'codex', notify: { desktop: false, feishu: false, ...notify }, ...patch,
}) as Schedule;
const run = (id: string, patch: Partial<ScheduleRun> = {}) => ({
  id, scheduleId: 'schedule', status: 'success', firedAt: 1, finishedAt: 2, resultText: 'done', ...patch,
}) as ScheduleRun;
const both = { feishu: true, wecomGroup: true };

test('a finished run reaches Feishu and WeCom once, and a restarted Host never sends it again', async t => {
  const f = fixture(t);
  await f.create().notify(schedule(both), run('one', { sessionId: 'task' }));
  await f.create().notify(schedule(both), run('two'));
  const expected = ['feishu task task: ✅ **Daily report**', 'wecom: ✅ **Daily report**',
    'feishu ou_owner: ✅ **Daily report**', 'wecom: ✅ **Daily report**'];
  assert.deepEqual(f.sent, expected);
  const again = f.create();
  await Promise.all([again.notify(schedule(both), run('one')), again.notify(schedule(both), run('two'))]);
  assert.deepEqual(f.sent, expected);
  assert.equal(readRunNotificationSummaries()('one'), '');
  await f.create().notify(schedule({}), run('three'));
  assert.equal(f.sent.length, 4);
});

test('two simultaneous reports of one run send one message per channel', async t => {
  const f = fixture(t);
  const notifier = f.create();
  await Promise.all([notifier.notify(schedule(both), run('one')), notifier.notify(schedule(both), run('one')), f.create().notify(schedule(both), run('one'))]);
  assert.equal(f.sent.length, 2);
});

test('a message that could not leave never throws, keeps the reason, and does not stop the other channel', async t => {
  const f = fixture(t);
  const cases: Array<[string, () => void, RegExp]> = [
    ['no owner', () => { f.state.owner = null; }, /(绑定接收人|no recipient)/],
    ['offline', () => { f.state.connected = false; }, /(未连接|not connected)/],
    ['rejected', () => { f.state.feishuError = Object.assign(new Error('denied'), { name: 'FeishuApiError', code: 230001 }); }, /230001/],
    ['timed out', () => { f.state.feishuError = Object.assign(new Error('late'), { name: 'TimeoutError' }); }, /(送达未知|unconfirmed)/],
    ['wecom off', () => { f.state.wecomError = new Error('WECOM_GROUP_NOTIFICATIONS_DISABLED'); }, /(群通知已关闭|notifications are off)/],
    ['wecom refused', () => { f.state.wecomError = new Error('WECOM_GROUP_SEND_FAILED:93000'); }, /93000/],
  ];
  for (const [id, arrange, reason] of cases) {
    Object.assign(f.state, { owner: 'ou_owner', connected: true, feishuError: null, wecomError: null });
    arrange();
    f.sent.length = 0;
    await f.create().notify(schedule(both), run(id));
    assert.match(readRunNotificationSummaries()(id), reason, id);
    assert.equal(readRunNotificationSummaries()(id).split('\n').length, 1, id);
    assert.equal(f.sent.some(line => line.startsWith('wecom')), true, id);
    assert.doesNotMatch(readRunNotificationSummaries()(id), /ou_owner|https?:/, id);
  }
  Object.assign(f.state, { owner: 'ou_owner', connected: true, feishuError: null, wecomError: null });
  f.sent.length = 0;
  await f.create().notify(schedule(both), run('rejected'));
  assert.deepEqual(f.sent, []);
});

test('a run whose sender died mid-send is shown as unconfirmed and is not sent again', async t => {
  const f = fixture(t);
  assert.equal(await claimRunNotification('one', 'feishu', () => {}), true);
  assert.match(readRunNotificationSummaries()('one'), /(送达未知|unconfirmed)/);
  await f.create().notify(schedule({ feishu: true }), run('one'));
  assert.deepEqual(f.sent, []);
});

test('nothing leaves while writes are stopped, and a switched account keeps its own record', async t => {
  const f = fixture(t);
  f.state.writable = false;
  await assert.rejects(f.create().notify(schedule(both), run('held')), /profile held/);
  assert.deepEqual(f.sent, []);
  f.state.writable = true;
  assert.equal(readRunNotificationSummaries()('held'), '');
  f.state.feishuError = new Error('broken');
  await f.create().notify(schedule({ feishu: true }), run('one'));
  assert.notEqual(readRunNotificationSummaries()('one'), '');
  f.signIn('owner-b');
  assert.equal(readRunNotificationSummaries()('one'), '');
});

test('an unreadable record still allows one message per run in this process', async t => {
  const f = fixture(t);
  await f.create().notify(schedule({ feishu: true }), run('one'));
  fs.writeFileSync(ownerScopedUserDataPath('scheduled-run-notifications.json'), '{broken');
  const notifier = f.create();
  await Promise.all([notifier.notify(schedule({ feishu: true }), run('two')), notifier.notify(schedule({ feishu: true }), run('two'))]);
  await notifier.notify(schedule({ feishu: true }), run('two'));
  assert.equal(f.sent.length, 2);
  assert.ok(f.warnings.length > 0);
});

test('a message stopped by a hold before it was recorded can still be sent afterwards', async t => {
  const f = fixture(t);
  const notifier = f.create();
  for (const passing of [0, 1, 2]) {
    f.sent.length = 0;
    f.state.checksLeft = passing;
    await notifier.notify(schedule({ feishu: true }), run(`stopped-${passing}`)).catch(() => undefined);
    assert.deepEqual(f.sent, [], `stopped after ${passing} checks`);
    f.state.checksLeft = Infinity;
    await notifier.notify(schedule({ feishu: true }), run(`stopped-${passing}`));
    assert.equal(f.sent.length, 1, `sent after a stop at check ${passing}`);
  }
});

test('a task already answering in Feishu, a muted task and a repeated quiet failure send no extra Feishu message', async t => {
  const f = fixture(t);
  f.sqlite.prepare('INSERT INTO sessions (id, source) VALUES (?, ?)').run('chat', 'feishu');
  f.sqlite.prepare('INSERT INTO sessions (id, source) VALUES (?, ?)').run('plain', 'user');
  await f.create().notify(schedule({ feishu: true }, { targetSessionId: 'chat' }), run('one', { sessionId: 'chat' }));
  assert.deepEqual(f.sent, []);
  assert.equal(readRunNotificationSummaries()('one'), '');
  await f.create().notify(schedule({ feishu: true }, { targetSessionId: 'plain' }), run('two', { sessionId: 'plain' }));
  assert.equal(f.sent.length, 1);
  await f.create().notify(schedule(both, { silentWhenIdle: true }), run('three', { status: 'failed', errorMsg: 'known' }));
  assert.equal(f.sent.length, 1);
  await f.create().notify(schedule(both, { silentWhenIdle: true }), run('four', { status: 'failed', errorMsg: 'new' }));
  assert.equal(f.sent.length, 3);
});

test('a registered notification held before dispatch is redelivered once after hold release or Host restart', async t => {
  const f = fixture(t);
  const delivered: string[] = [];
  let allowDispatch = false;
  let readyHook: (() => Promise<void>) | undefined;
  const ports: HostScheduleNotificationPorts = {
    feishu: check => {
      check();
      return {
        ownerOpenId: () => f.state.owner,
        whenReady: () => readyHook ? readyHook() : Promise.resolve(),
        async sendToOwner(openId, markdown, beforeSend) {
          if (!allowDispatch) { f.state.writable = false; check(); }
          await beforeSend?.();
          delivered.push(`feishu ${openId}: ${markdown.split('\n')[0]}`);
        },
        async sendForSession(sessionId, markdown, beforeSend) {
          if (!allowDispatch) { f.state.writable = false; check(); }
          await beforeSend?.();
          delivered.push(`feishu task ${sessionId}: ${markdown.split('\n')[0]}`);
        },
      };
    },
    async publishWecom(markdown, check, beforeSend) {
      if (!allowDispatch) { f.state.writable = false; check(); }
      await beforeSend?.();
      delivered.push(`wecom: ${markdown.split('\n')[0]}`);
    },
  };
  const make = () => createHostScheduleNotifier({
    ports: () => ports,
    assertWritable() { if (!f.state.writable) throw new Error('profile held'); },
    hasUnrecoveredMatchingFailure: async () => false,
    logger: { warn: message => { f.warnings.push(message); } },
  });

  await make().notify(schedule(both), run('before-dispatch-restart', { sessionId: 'task-1' }));
  assert.deepEqual(delivered, []);
  assert.equal(readRunNotificationSummaries()('before-dispatch-restart'), '');
  assert.equal(listPendingRunNotifications().length, 2);

  f.state.writable = true;
  allowDispatch = true;
  const restarted = make();
  await restarted.flushPending();
  assert.deepEqual(delivered, [
    'feishu task task-1: ✅ **Daily report**',
    'wecom: ✅ **Daily report**',
  ]);
  assert.deepEqual(listPendingRunNotifications(), []);
  assert.equal(readRunNotificationSummaries()('before-dispatch-restart'), '');
  const rawAfter = JSON.parse(fs.readFileSync(ownerScopedUserDataPath('scheduled-run-notifications.json'), 'utf8'));
  assert.equal('pending' in rawAfter, false);

  await restarted.flushPending();
  await restarted.notify(schedule(both), run('before-dispatch-restart', { sessionId: 'task-1' }));
  assert.equal(delivered.length, 2);

  readyHook = async () => { f.state.writable = false; };
  const live = make();
  await live.notify(schedule({ feishu: true }), run('held-during-ready'));
  assert.equal(delivered.length, 2);
  assert.equal(listPendingRunNotifications().length, 1);
  assert.equal(readRunNotificationSummaries()('held-during-ready'), '');
  readyHook = undefined;
  f.state.writable = true;
  await live.flushPending();
  assert.equal(delivered.length, 3);
  await live.flushPending();
  assert.equal(delivered.length, 3);
});

test('a hold or failure after dispatch begins records unknown and never resends on recovery or restart', async t => {
  const f = fixture(t);
  let attempts = 0;
  let holdAfterClaim = true;
  let releaseBeforeSettle = false;
  const ports: HostScheduleNotificationPorts = {
    feishu: check => {
      check();
      return {
        ownerOpenId: () => 'ou_owner',
        async sendToOwner(_openId, _markdown, beforeSend) {
          await beforeSend?.();
          attempts += 1;
          if (holdAfterClaim) {
            f.state.writable = false;
            try { check(); }
            finally { if (releaseBeforeSettle) f.state.writable = true; }
          }
        },
        async sendForSession() {},
      };
    },
    async publishWecom(_markdown, check, beforeSend) {
      await beforeSend?.();
      attempts += 1;
      if (holdAfterClaim) { f.state.writable = false; check(); }
    },
  };
  const make = () => createHostScheduleNotifier({
    ports: () => ports,
    assertWritable() { if (!f.state.writable) throw new Error('profile held'); },
    hasUnrecoveredMatchingFailure: async () => false,
    logger: { warn: message => { f.warnings.push(message); } },
  });

  await make().notify(schedule(both), run('mid-feishu-hold'));
  assert.equal(attempts, 1);
  assert.match(readRunNotificationSummaries()('mid-feishu-hold'), /(送达未知|unconfirmed)/);
  assert.equal(listPendingRunNotifications().map(item => item.channel).join(','), 'wecom');

  f.state.writable = true;
  holdAfterClaim = false;
  await make().flushPending();
  assert.equal(attempts, 2);
  assert.deepEqual(listPendingRunNotifications(), []);
  assert.match(readRunNotificationSummaries()('mid-feishu-hold'), /(送达未知|unconfirmed)/);
  await make().flushPending();
  await make().notify(schedule(both), run('mid-feishu-hold'));
  assert.equal(attempts, 2);

  holdAfterClaim = true;
  releaseBeforeSettle = true;
  await make().notify(schedule({ feishu: true }), run('mid-feishu-released'));
  assert.match(readRunNotificationSummaries()('mid-feishu-released'), /(送达未知|unconfirmed)/);
  holdAfterClaim = false;
  releaseBeforeSettle = false;
  await make().flushPending();
  assert.equal(attempts, 3);
});

test('a run finishing during Desktop hold redelivers on release, stops cleanly on re-hold, and isolates accounts', async t => {
  const f = fixture(t);
  const notifier = f.create();
  f.state.writable = false;
  await assert.rejects(notifier.notify(schedule(both), run('held-run')), /profile held/);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(listPendingRunNotifications(), []);

  f.state.writable = true;
  await notifier.flushPending();
  assert.deepEqual(f.sent, ['feishu ou_owner: ✅ **Daily report**', 'wecom: ✅ **Daily report**']);
  await notifier.flushPending();
  assert.equal(f.sent.length, 2);

  f.state.writable = false;
  await assert.rejects(notifier.notify(schedule({ feishu: true }), run('owner-a-held')), /profile held/);
  f.signIn('owner-b');
  f.state.writable = true;
  await notifier.flushPending();
  assert.equal(f.sent.length, 2);

  f.signIn('owner-a');
  await enqueuePendingRunNotifications([
    { key: runNotificationKey('batch-1'), channel: 'feishu', markdown: 'msg-1' },
    { key: runNotificationKey('batch-2:auto-paused'), channel: 'wecom', markdown: 'msg-2' },
  ], () => {});
  let sentBatch = 0;
  const gatedPorts: HostScheduleNotificationPorts = {
    feishu: check => {
      check();
      return {
        ownerOpenId: () => 'ou_owner',
        async sendToOwner(_openId, markdown, beforeSend) {
          await beforeSend?.();
          sentBatch += 1;
          f.sent.push(`batch:${markdown}`);
          f.state.writable = false;
        },
        async sendForSession() {},
      };
    },
    async publishWecom(markdown, check, beforeSend) {
      check();
      await beforeSend?.();
      sentBatch += 1;
      f.sent.push(`batch:${markdown}`);
    },
  };
  const batchNotifier = createHostScheduleNotifier({
    ports: () => gatedPorts,
    assertWritable() { if (!f.state.writable) throw new Error('profile held'); },
    hasUnrecoveredMatchingFailure: async () => false,
    logger: { warn: message => { f.warnings.push(message); } },
  });
  await batchNotifier.flushPending();
  assert.equal(sentBatch, 1);
  assert.equal(listPendingRunNotifications().length, 1);
  f.state.writable = true;
  await batchNotifier.flushPending();
  assert.equal(sentBatch, 2);
  assert.deepEqual(listPendingRunNotifications(), []);
  assert.equal(readRunNotificationSummaries()('batch-2'), '');
});

test('concurrent flushPending and notify send each pending notification at most once', async t => {
  const f = fixture(t);
  await enqueuePendingRunNotifications([
    { key: runNotificationKey('race-1'), channel: 'feishu', markdown: 'race-msg' },
  ], () => {});
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let sendCount = 0;
  const slowPorts: HostScheduleNotificationPorts = {
    feishu: check => {
      check();
      return {
        ownerOpenId: () => 'ou_owner',
        async sendToOwner(_openId, _markdown, beforeSend) {
          await beforeSend?.();
          sendCount += 1;
          entered();
          await gate;
        },
        async sendForSession() {},
      };
    },
    async publishWecom() {},
  };
  const make = () => createHostScheduleNotifier({
    ports: () => slowPorts,
    assertWritable() { if (!f.state.writable) throw new Error('profile held'); },
    hasUnrecoveredMatchingFailure: async () => false,
    logger: { warn: message => { f.warnings.push(message); } },
  });
  const first = make();
  const p1 = first.flushPending();
  await enteredPromise;
  const p2 = first.flushPending();
  const p3 = first.notify(schedule({ feishu: true }), run('race-1'));
  const p4 = make().flushPending();
  release();
  await Promise.all([p1, p2, p3, p4]);
  assert.equal(sendCount, 1);
});

test('WecomGroupNotificationCore calls beforeDispatch only after checks and before fetch', async () => {
  const secrets = new Map<string, string>([
    ['wecom-group-webhook-url', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key'],
    ['wecom-group-notification-enabled', 'false'],
  ]);
  const events: string[] = [];
  const core = new WecomGroupNotificationCore(
    async () => {
      events.push('fetch');
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
    },
    {
      read: name => secrets.get(name) ?? null,
      write: (name, value) => { secrets.set(name, value); return true; },
      remove: name => { secrets.delete(name); },
    },
  );
  const controller = new AbortController();
  const guard = {
    signal: controller.signal,
    assertCurrent() {},
    assertDelivery() {},
    async beforeDispatch() { events.push('beforeDispatch'); },
  };
  await assert.rejects(core.publishMarkdown('hello', guard), /WECOM_GROUP_NOTIFICATIONS_DISABLED/);
  assert.deepEqual(events, []);

  secrets.set('wecom-group-notification-enabled', 'true');
  let writable = false;
  await assert.rejects(
    core.publishMarkdown('hello', { ...guard, assertCurrent() { if (!writable) throw new Error('held'); } }),
    /held/,
  );
  assert.deepEqual(events, []);

  writable = true;
  await core.publishMarkdown('hello', guard);
  assert.deepEqual(events, ['beforeDispatch', 'fetch']);
});

test('review regressions: persisted pending never sends on claim error, transient holdGeneration and collection hold preserve delivery, and oversized escaped pending stays within 512KB', async t => {
  const f = fixture(t);
  await enqueuePendingRunNotifications([
    { key: runNotificationKey('p0-persisted'), channel: 'feishu', markdown: 'must-not-double-send' },
  ], () => {});
  let sentCount = 0;
  let holdGen = 1;
  let bumpDuringReady = false;
  let bumpAfterClaim = false;
  let bumpDuringCollect = false;
  let holdDuringCollect = false;
  const ports: HostScheduleNotificationPorts = {
    feishu: check => {
      check();
      return {
        ownerOpenId: () => 'ou_owner',
        async whenReady() {
          if (bumpDuringReady) {
            bumpDuringReady = false;
            holdGen += 1;
            throw new Error('[IM_NOT_READY] IM connection stopped before operation ran');
          }
        },
        async sendToOwner(_openId, _markdown, beforeSend) {
          await beforeSend?.();
          sentCount += 1;
          if (bumpAfterClaim) {
            bumpAfterClaim = false;
            holdGen += 1;
            throw new Error('IM writer changed');
          }
        },
        async sendForSession() {},
      };
    },
    async publishWecom() {},
  };
  const make = () => createHostScheduleNotifier({
    ports: () => ports,
    assertWritable() { if (!f.state.writable) throw new Error('profile held'); },
    holdGeneration: () => holdGen,
    hasUnrecoveredMatchingFailure: async () => {
      if (bumpDuringCollect) {
        bumpDuringCollect = false;
        holdGen += 1;
        if (holdDuringCollect) f.state.writable = false;
      }
      return false;
    },
    logger: { warn: message => { f.warnings.push(message); } },
  });

  const ledgerPath = ownerScopedUserDataPath('scheduled-run-notifications.json');
  const savedLedger = fs.readFileSync(ledgerPath, 'utf8');
  let corruptBeforeClaim = true;
  const p0Ports: HostScheduleNotificationPorts = {
    feishu: check => {
      check();
      return {
        ownerOpenId: () => 'ou_owner',
        async whenReady() {
          if (corruptBeforeClaim) {
            corruptBeforeClaim = false;
            fs.writeFileSync(ledgerPath, '{broken');
          }
        },
        async sendToOwner(_openId, _markdown, beforeSend) {
          await beforeSend?.();
          sentCount += 1;
        },
        async sendForSession() {},
      };
    },
    async publishWecom() {},
  };
  await createHostScheduleNotifier({
    ports: () => p0Ports,
    assertWritable() { if (!f.state.writable) throw new Error('profile held'); },
    holdGeneration: () => holdGen,
    hasUnrecoveredMatchingFailure: async () => false,
    logger: { warn: message => { f.warnings.push(message); } },
  }).flushPending();
  assert.equal(sentCount, 0);
  fs.writeFileSync(ledgerPath, savedLedger);
  assert.equal(listPendingRunNotifications().length, 1);

  const notifier = make();
  bumpDuringReady = true;
  await notifier.flushPending();
  assert.equal(sentCount, 1);
  assert.deepEqual(listPendingRunNotifications(), []);
  assert.equal(readRunNotificationSummaries()('p0-persisted'), '');

  bumpAfterClaim = true;
  await notifier.notify(schedule({ feishu: true }), run('transient-after-claim'));
  assert.equal(sentCount, 2);
  assert.match(readRunNotificationSummaries()('transient-after-claim'), /(送达未知|unconfirmed)/);
  await make().flushPending();
  assert.equal(sentCount, 2);

  bumpDuringCollect = true;
  holdDuringCollect = true;
  await assert.rejects(
    notifier.notify(schedule({ feishu: true }, { silentWhenIdle: true }), run('hold-during-collect', { status: 'failed', errorMsg: 'err' })),
    /Profile hold changed/,
  );
  assert.equal(sentCount, 2);
  f.state.writable = true;
  holdDuringCollect = false;
  await notifier.flushPending();
  assert.equal(sentCount, 3);
  await notifier.flushPending();
  assert.equal(sentCount, 3);

  bumpDuringCollect = true;
  await notifier.notify(schedule({ feishu: true }, { silentWhenIdle: true }), run('transient-collect-hold', { status: 'failed', errorMsg: 'err' }));
  assert.equal(sentCount, 4);
  await notifier.flushPending();
  assert.equal(sentCount, 4);

  const entries = Array.from({ length: 1024 }, (_, i) => ({
    key: runNotificationKey(`bulk-entry-${i}`),
    value: { feishu: 'sent', wecom: 'sent' },
  }));
  fs.writeFileSync(ledgerPath, JSON.stringify({ entries }, null, 2));
  const heavyMarkdown = `"line\\with\\slashes"\n`.repeat(700);
  const heavyPending = Array.from({ length: 24 }, (_, i) => ({
    key: runNotificationKey(`bulk-pending-${i}`),
    channel: 'feishu' as const,
    markdown: heavyMarkdown,
  }));
  await enqueuePendingRunNotifications(heavyPending, () => {});
  assert.ok(fs.statSync(ledgerPath).size <= 512 * 1024);
  assert.ok(listPendingRunNotifications().length > 0);
});

test('Bugbot regressions: pre-ingress Feishu stays pending without blocking WeCom, and notify retries when hold ends mid-attempt', async t => {
  const f = fixture(t);
  let ingressOpen = false;
  let holdGen = 1;
  let transientInNotify = false;
  const delivered: string[] = [];
  const ports: HostScheduleNotificationPorts = {
    feishu: check => {
      check();
      if (!ingressOpen) throw new Error('[PRECONDITION_FAILED] Personal IM runtime retired');
      return {
        ownerOpenId: () => 'ou_owner',
        async whenReady() {
          if (transientInNotify) {
            transientInNotify = false;
            holdGen += 1;
            throw new Error('[IM_NOT_READY] IM connection stopped before operation ran');
          }
        },
        async sendToOwner(_openId, markdown, beforeSend) {
          await beforeSend?.();
          delivered.push(`feishu:${markdown.split('\n')[0]}`);
        },
        async sendForSession() {},
      };
    },
    feishuPendingStart: () => !ingressOpen,
    async publishWecom(markdown, check, beforeSend) {
      check();
      await beforeSend?.();
      delivered.push(`wecom:${markdown.split('\n')[0]}`);
    },
  };
  const notifier = createHostScheduleNotifier({
    ports: () => ports,
    assertWritable() { if (!f.state.writable) throw new Error('profile held'); },
    holdGeneration: () => holdGen,
    hasUnrecoveredMatchingFailure: async () => false,
    logger: { warn: message => { f.warnings.push(message); } },
  });

  await notifier.notify(schedule(both), run('pre-ingress'));
  assert.deepEqual(delivered, ['wecom:✅ **Daily report**']);
  assert.equal(readRunNotificationSummaries()('pre-ingress'), '');
  assert.deepEqual(listPendingRunNotifications().map(item => item.channel), ['feishu']);

  ingressOpen = true;
  await notifier.flushPending();
  assert.deepEqual(delivered, ['wecom:✅ **Daily report**', 'feishu:✅ **Daily report**']);
  assert.deepEqual(listPendingRunNotifications(), []);

  transientInNotify = true;
  await notifier.notify(schedule({ feishu: true }), run('transient-in-notify'));
  assert.equal(delivered.length, 3);
  assert.deepEqual(listPendingRunNotifications(), []);
  assert.equal(readRunNotificationSummaries()('transient-in-notify'), '');

  f.state.writable = false;
  await assert.rejects(notifier.notify(schedule({ feishu: true }), run('deferred-replay-retry')), /profile held/);
  f.state.writable = true;
  transientInNotify = true;
  await notifier.flushPending();
  assert.equal(delivered.length, 4);
  assert.deepEqual(listPendingRunNotifications(), []);
  assert.equal(readRunNotificationSummaries()('deferred-replay-retry'), '');
});

test('a pending item failing claim on both passes does not block later pending items', async t => {
  const f = fixture(t);
  const ledgerPath = ownerScopedUserDataPath('scheduled-run-notifications.json');
  await enqueuePendingRunNotifications([
    { key: runNotificationKey('blocked-first'), channel: 'feishu', markdown: 'first-msg' },
    { key: runNotificationKey('healthy-second'), channel: 'wecom', markdown: 'second-msg' },
  ], () => {});
  const events: string[] = [];
  const ports: HostScheduleNotificationPorts = {
    feishu: check => {
      check();
      return {
        ownerOpenId: () => 'ou_owner',
        async sendToOwner(_openId, markdown, beforeSend) {
          events.push(`feishu-try:${markdown}`);
          const backup = fs.readFileSync(ledgerPath, 'utf8');
          fs.writeFileSync(ledgerPath, '{broken');
          try { await beforeSend?.(); }
          finally { fs.writeFileSync(ledgerPath, backup); }
          events.push(`feishu-sent:${markdown}`);
        },
        async sendForSession() {},
      };
    },
    async publishWecom(markdown, check, beforeSend) {
      check();
      await beforeSend?.();
      events.push(`wecom-sent:${markdown}`);
    },
  };
  const notifier = createHostScheduleNotifier({
    ports: () => ports,
    assertWritable() { if (!f.state.writable) throw new Error('profile held'); },
    hasUnrecoveredMatchingFailure: async () => false,
    logger: { warn: message => { f.warnings.push(message); } },
  });

  await notifier.flushPending();
  assert.deepEqual(events, [
    'feishu-try:first-msg',
    'wecom-sent:second-msg',
    'feishu-try:first-msg',
  ]);
  assert.deepEqual(listPendingRunNotifications().map(item => [item.channel, item.markdown]), [['feishu', 'first-msg']]);
  assert.equal(readRunNotificationSummaries()('blocked-first'), '');
  assert.equal(readRunNotificationSummaries()('healthy-second'), '');
});
