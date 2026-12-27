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
import { claimRunNotification, readRunNotificationSummaries } from '../../../desktop/src/main/scheduler-host/runNotificationStoreCore.js';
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
