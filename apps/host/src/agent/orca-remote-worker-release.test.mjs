import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ORCA_REMOTE_WORKER_RELEASE_CHANNEL } from '@cindy/device-link';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { orcaRemoteOpens, orcaTeams, orcaWorkers, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { createOrcaRemoteWorkers } from '../../../desktop/src/main/maker-ipc/orcaRemoteWorkers.ts';

const retryMs = 5 * 60_000;
const device = (deviceId, online = true) => ({ deviceId, name: deviceId, online, platform: 'darwin',
  remoteControlEnabled: true, controlEnabled: true, isSelf: false, busy: false, lastSeenAt: null });

const ids = ['deleted', 'offline', 'receipt-second', 'receipt-first'];
const pending = { remote_stop_confirmed_at: null, remote_released_at: null };

function seed(sql) {
  for (const table of [sessions, orcaTeams, orcaWorkers, orcaRemoteOpens]) {
    const columns = Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`);
    sql.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  sql.exec("INSERT INTO sessions (id,status,orca_role) VALUES ('lead','active','lead'); INSERT INTO orca_teams (id,lead_session_id,status) VALUES ('team','lead','completed');");
  for (const id of ids) {
    sql.prepare('INSERT INTO sessions (id,status,orca_role) VALUES (?, ?, ?)').run(`proxy-${id}`, 'archived', 'worker');
    sql.prepare('INSERT INTO orca_workers (id,team_id,session_id,execution_device_id,remote_session_id) VALUES (?,?,?,?,?)')
      .run(id, 'team', `proxy-${id}`, id, `remote-${id}`);
  }
}

test('the persisted Worker release retry skips only devices absent from a fresh account directory', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worker-release-'));
  let sql = new Database(path.join(profile, 'workers.sqlite'));
  let workers;
  t.after(async () => {
    workers?.stop();
    clearCurrentDbClient();
    sql.close();
    await fs.rm(profile, { recursive: true, force: true });
  });
  seed(sql);
  const installDb = () => setCurrentDbClient(createDbClientForHandle({ db: sql, drizzle: drizzle(sql) }), 'fixture-account');
  installDb();
  const now = 10_000;
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now });
  const tick = async () => { t.mock.timers.tick(retryMs); await setImmediate(); };
  let directory = { devices: [device('offline', false), device('receipt-first'), device('receipt-second')], accountDirectory: true };
  let offlineRecovered = false;
  let releaseSecond;
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  const calls = [];
  let directoryReads = 0;
  const receipts = [];
  const start = async () => {
    workers = createOrcaRemoteWorkers({
      getOwnerToken: getCurrentDbClientSnapshot,
      async listDevices() {
        directoryReads++;
        if (!directory) throw new Error('Directory unavailable');
        return directory;
      },
      async remoteInvoke(deviceId, channel, args) {
        calls.push({ deviceId, channel, sessionId: channel === ORCA_REMOTE_WORKER_RELEASE_CHANNEL ? args[0].sessionId : args[0] });
        if (deviceId === 'deleted' || (deviceId === 'offline' && !offlineRecovered)) {
          return { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'DEVICE_OFFLINE' } };
        }
        if (deviceId === 'receipt-second' && channel === 'maker:abort-session') await secondGate;
        receipts.push({ deviceId, channel });
        return { ok: true, result: channel === ORCA_REMOTE_WORKER_RELEASE_CHANNEL ? { released: true } : undefined };
      },
      getTeamService: () => null,
      notifyBlockedInput: async () => false,
      broadcastOrcaWorkerChanged() {}, readLeadTitle: async () => 'fixture', log: { info() {}, warn() {} },
    });
    await workers.start();
    await setImmediate();
  };
  const status = id => sql.prepare('SELECT remote_stop_confirmed_at,remote_released_at FROM orca_workers WHERE id = ?').get(id);
  const counts = id => ['maker:abort-session', ORCA_REMOTE_WORKER_RELEASE_CHANNEL].map(channel =>
    calls.filter(call => call.deviceId === id && call.channel === channel).length);
  const observations = [];
  const observe = phase => observations.push({ phase, deleted: counts('deleted'), offline: counts('offline'),
    deletedState: status('deleted'), offlineState: status('offline'), directoryReads });
  await start();
  assert.deepEqual(status('receipt-first'), { remote_stop_confirmed_at: now, remote_released_at: now });
  assert.deepEqual(status('receipt-second'), pending);
  assert.deepEqual(calls.filter(call => call.deviceId.startsWith('receipt-') && call.channel === 'maker:abort-session')
    .map(call => call.deviceId), ['receipt-second', 'receipt-first']);
  releaseSecond();
  await setImmediate();
  assert.deepEqual(status('receipt-second'), { remote_stop_confirmed_at: now, remote_released_at: now });
  assert.deepEqual(receipts.map(({ deviceId, channel }) => [deviceId, channel]), [
    ['receipt-first', 'maker:abort-session'], ['receipt-first', ORCA_REMOTE_WORKER_RELEASE_CHANNEL],
    ['receipt-second', 'maker:abort-session'], ['receipt-second', ORCA_REMOTE_WORKER_RELEASE_CHANNEL],
  ]);
  observe('start');
  await tick();
  await tick();
  observe('two five-minute retries');
  workers.stop();
  clearCurrentDbClient();
  sql.close();
  sql = new Database(path.join(profile, 'workers.sqlite'));
  installDb();
  await start();
  observe('restart');
  directory = { ...directory, partial: true };
  await tick();
  observe('partial directory');
  directory = { ...directory, partial: false, stale: true };
  await tick();
  observe('stale directory');
  directory = undefined;
  await tick();
  observe('unavailable directory');
  directory = { devices: [device('offline', false)] };
  await tick();
  observe('directory without account authority');
  offlineRecovered = true;
  directory = { devices: [device('offline')], accountDirectory: true };
  await tick();
  observe('offline device recovers');
  await workers.releaseEnded([]);
  observe('explicit ended-worker retry');
  assert.ok(calls.every(call => call.sessionId === `remote-${call.deviceId}`));
  assert.deepEqual(counts('receipt-first'), [1, 1]);
  assert.deepEqual(counts('receipt-second'), [1, 1]);
  assert.deepEqual(status('receipt-first'), { remote_stop_confirmed_at: now, remote_released_at: now });
  assert.deepEqual(status('receipt-second'), { remote_stop_confirmed_at: now, remote_released_at: now });
  t.diagnostic(JSON.stringify(observations));
  for (const observation of observations) {
    assert.deepEqual(observation.deletedState, pending);
    assert.deepEqual(observation.offlineState, observation.offline[1] === 0 ? pending : {
      remote_stop_confirmed_at: now + retryMs * 7, remote_released_at: now + retryMs * 7,
    });
  }
  assert.deepEqual(observations.map(({ phase, deleted, offline }) => [phase, deleted, offline]), [
    ['start', [0, 0], [1, 0]],
    ['two five-minute retries', [0, 0], [3, 0]],
    ['restart', [0, 0], [4, 0]],
    ['partial directory', [1, 0], [5, 0]],
    ['stale directory', [2, 0], [6, 0]],
    ['unavailable directory', [3, 0], [7, 0]],
    ['directory without account authority', [4, 0], [8, 0]],
    ['offline device recovers', [4, 0], [9, 1]],
    ['explicit ended-worker retry', [4, 0], [9, 1]],
  ]);
});

test('a delayed directory from the previous account cannot stop or release the new account Workers', async t => {
  const previous = new Database(':memory:');
  const current = new Database(':memory:');
  for (const sql of [previous, current]) seed(sql);
  const installDb = (sql, ownerId) => setCurrentDbClient(createDbClientForHandle({ db: sql, drizzle: drizzle(sql) }), ownerId);
  installDb(previous, 'fixture-previous');
  let finishPreviousDirectory;
  const previousDirectory = new Promise(resolve => { finishPreviousDirectory = resolve; });
  const calls = [];
  let oldDirectoryStarted = false;
  const workers = createOrcaRemoteWorkers({
    getOwnerToken: getCurrentDbClientSnapshot,
    async listDevices() {
      if (getCurrentDbClientSnapshot().userId === 'fixture-previous') {
        oldDirectoryStarted = true;
        return previousDirectory;
      }
      return { devices: [device('receipt-first')], accountDirectory: true };
    },
    async remoteInvoke(deviceId, channel, args) {
      calls.push({ owner: getCurrentDbClientSnapshot().userId, deviceId, channel,
        sessionId: channel === ORCA_REMOTE_WORKER_RELEASE_CHANNEL ? args[0].sessionId : args[0] });
      return { ok: true, result: channel === ORCA_REMOTE_WORKER_RELEASE_CHANNEL ? { released: true } : undefined };
    },
    getTeamService: () => null,
    notifyBlockedInput: async () => false,
    broadcastOrcaWorkerChanged() {}, readLeadTitle: async () => 'fixture', log: { info() {}, warn() {} },
  });
  t.after(() => {
    workers.stop();
    clearCurrentDbClient();
    previous.close();
    current.close();
  });
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  await workers.start();
  await setImmediate();
  assert.equal(oldDirectoryStarted, true);
  assert.deepEqual(calls, []);
  installDb(current, 'fixture-current');
  await workers.start();
  await setImmediate();
  finishPreviousDirectory({ devices: ids.map(id => device(id)), accountDirectory: true });
  await setImmediate();
  assert.deepEqual(calls, [
    { owner: 'fixture-current', deviceId: 'receipt-first', channel: 'maker:abort-session', sessionId: 'remote-receipt-first' },
    { owner: 'fixture-current', deviceId: 'receipt-first', channel: ORCA_REMOTE_WORKER_RELEASE_CHANNEL, sessionId: 'remote-receipt-first' },
  ]);
  for (const id of ids) {
    const read = sql => sql.prepare('SELECT remote_stop_confirmed_at,remote_released_at FROM orca_workers WHERE id = ?').get(id);
    assert.deepEqual(read(previous), pending);
    assert.deepEqual(read(current), id === 'receipt-first'
      ? { remote_stop_confirmed_at: 10_000, remote_released_at: 10_000 } : pending);
  }
});
