import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { analyticsFamily } from './analytics.ts';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-analytics-disable-'));
configureUserDataDir(profile);
const databases = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-analytics-db-'));
after(() => {
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(databases, { recursive: true, force: true });
});
const grantsFile = path.join(profile, 'product-token-grants-v1.json');
const temporaryGrants = () => fs.readdirSync(profile).filter(name => name.startsWith('product-token-grants-v1.json.') && name.endsWith('.tmp'));
const schema = fs.readFileSync(new URL('../../../desktop/drizzle/0155_account_usage_first_day.sql', import.meta.url), 'utf8');

function openAccount(t, name) {
  const db = new Database(path.join(databases, `${name}-${process.hrtime.bigint()}.db`));
  for (const statement of schema.split('--> statement-breakpoint')) db.exec(statement);
  db.prepare('INSERT INTO token_reporting_window(id,generation,day,starts_at) VALUES(1,?,?,?)').run('a'.repeat(64), '2026-12-01', 1);
  const row = db.prepare('INSERT INTO token_reporting_first_day VALUES(?,?,?,?,1,1,0,0)');
  row.run('cindy', 'plan', 'auto', 'a'.repeat(64));
  row.run('byok', 'key', 'other', 'b'.repeat(64));
  const client = {
    exec: async (sql, params = [], preSend) => {
      await Promise.resolve();
      preSend?.();
      const result = db.prepare(sql).run(...params);
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
    query: async (sql, params = []) => db.prepare(sql).all(...params),
    queryOne: async (sql, params = []) => db.prepare(sql).get(...params),
  };
  t.after(() => db.close());
  return { db, client };
}

function fixture(t) {
  const owner = { dataOwnerId: 'member', ownerGeneration: 1 };
  const account = openAccount(t, 'member');
  setCurrentDbClient(account.client, 'member');
  t.after(() => clearCurrentDbClient());
  fs.writeFileSync(grantsFile, JSON.stringify({ member: { secret: 'grant', day: '2026-12-01' } }));
  const state = { hold: 0, allowed: true, steps: [], finished: null, onStep: {} };
  const bindings = analyticsFamily.bind({
    localDbAdmission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => state.hold, assertWritable() {} },
    analyticsReporter: { allowed: () => { state.onAllowed?.(); return state.allowed; }, version: () => '1.0', call: async (peer, op) => {
      assert.equal(peer, 'desktop');
      state.steps.push(op.step);
      await Promise.resolve();
      await state.onStep[op.step]?.(op);
      if (op.step === 'drain') return op.ticket;
      if (op.step === 'apply') {
        state.allowed = op.action !== 'disable';
        return { ticket: op.ticket, baseline: null };
      }
      state.finished = { action: op.action, grants: fs.readFileSync(grantsFile, 'utf8'), rows: counts(account.db) };
      return op.ticket;
    } },
  });
  const controller = new AbortController();
  const send = raw => bindings['analytics:settings-set-enabled']([raw], { owner: { ...owner }, signal: controller.signal });
  const request = enabled => send({ peer: 'desktop', ticket: 'gesture', enabled });
  return { owner, state, account, controller, request, send };
}

function counts(db) {
  return {
    window: db.prepare('SELECT count(*) AS n FROM token_reporting_window').get().n,
    firstDay: db.prepare('SELECT count(*) AS n FROM token_reporting_first_day').get().n,
  };
}

function assertUntouched(f) {
  assert.deepEqual(counts(f.account.db), { window: 1, firstDay: 2 });
  assert.equal(JSON.parse(fs.readFileSync(grantsFile, 'utf8')).member.secret, 'grant');
  assert.equal(f.state.steps.includes('finish'), false);
}

test('turning statistics off revokes grants and the account window before the reporter receipt', async t => {
  const f = fixture(t);
  await f.request(false);
  assert.deepEqual(f.state.steps, ['drain', 'apply', 'finish']);
  assert.deepEqual(f.state.finished, { action: 'disable', grants: '{}', rows: { window: 0, firstDay: 0 } });
  assert.equal(fs.readFileSync(grantsFile, 'utf8'), '{}');
  assert.deepEqual(temporaryGrants(), []);
});

test('turning statistics on keeps grants and the account window', async t => {
  const f = fixture(t);
  await f.request(true);
  assert.equal(f.state.finished.action, 'enable');
  assert.deepEqual(f.state.finished.rows, { window: 1, firstDay: 2 });
  assert.notEqual(f.state.finished.grants, '{}');
});

test('hold, account switch, cancellation or a reporter that stays on write and delete nothing', async t => {
  const cases = {
    hold: f => { f.state.onStep.apply = () => { f.state.hold++; }; },
    owner: f => { f.state.onStep.apply = () => { f.owner.ownerGeneration++; }; },
    database: (f, st) => { f.state.onStep.apply = () => { setCurrentDbClient(openAccount(st, 'other').client, 'member'); }; },
    cancel: f => { f.state.onStep.drain = () => { f.controller.abort(); }; },
    stillAllowed: f => { f.state.onStep.apply = op => { op.action = 'enable'; }; },
  };
  for (const [name, arm] of Object.entries(cases)) {
    await t.test(name, async st => {
      const f = fixture(st);
      arm(f, st);
      await assert.rejects(f.request(false));
      assertUntouched(f);
    });
  }
});

test('a missing or non-boolean enabled value is rejected before any reporter call or write', async t => {
  const f = fixture(t);
  for (const raw of [undefined, { peer: 'desktop', ticket: 'gesture' }, ...['false', 0, null, 'true', 1].map(enabled =>
    ({ peer: 'desktop', ticket: 'gesture', enabled }))]) {
    await assert.rejects(f.send(raw), /enabled must be a boolean/);
  }
  assert.deepEqual(f.state.steps, []);
  assertUntouched(f);
});

test('a profile replaced while the reporter applies keeps both the old and the new grants file', async t => {
  const f = fixture(t);
  const moved = profile + '.moved';
  const fresh = JSON.stringify({ other: { secret: 'fresh' } });
  f.state.onStep.apply = () => {
    fs.renameSync(profile, moved);
    fs.mkdirSync(profile, { mode: 0o700 });
    fs.writeFileSync(grantsFile, fresh);
  };
  t.after(() => {
    if (!fs.existsSync(moved)) return;
    fs.rmSync(profile, { recursive: true, force: true });
    fs.renameSync(moved, profile);
  });
  await assert.rejects(f.request(false), /Profile directory changed/);
  assert.equal(fs.readFileSync(grantsFile, 'utf8'), fresh);
  assert.equal(JSON.parse(fs.readFileSync(path.join(moved, 'product-token-grants-v1.json'), 'utf8')).member.secret, 'grant');
  assert.deepEqual(counts(f.account.db), { window: 1, firstDay: 2 });
  assert.equal(f.state.steps.includes('finish'), false);
});

test('a reporter turned back on after the temporary grant file is written stops publication and removes it', async t => {
  const f = fixture(t);
  let staged = false;
  f.state.onAllowed = () => {
    if (staged || !temporaryGrants().length) return;
    staged = true;
    f.state.allowed = true;
  };
  await assert.rejects(f.request(false), /permission changed/);
  assert.equal(staged, true);
  assert.deepEqual(temporaryGrants(), []);
  assertUntouched(f);
});

test('a profile replaced after the directory is pinned clears only the pinned original', async t => {
  const f = fixture(t);
  const moved = profile + '.moved';
  const fresh = JSON.stringify({ other: { secret: 'fresh' } });
  let renameRefused = false;
  f.state.onAllowed = () => {
    if (renameRefused || fs.existsSync(moved) || !temporaryGrants().length) return;
    if (process.platform === 'win32') {
      assert.throws(() => fs.renameSync(profile, moved), { code: /^(EBUSY|EPERM|EACCES)$/ });
      renameRefused = true;
      return;
    }
    fs.renameSync(profile, moved);
    fs.mkdirSync(profile, { mode: 0o700 });
    fs.writeFileSync(grantsFile, fresh);
  };
  t.after(() => {
    if (!fs.existsSync(moved)) return;
    fs.rmSync(profile, { recursive: true, force: true });
    fs.renameSync(moved, profile);
  });
  await f.request(false);
  if (process.platform === 'win32') {
    assert.equal(renameRefused, true);
    assert.equal(fs.existsSync(moved), false);
    assert.equal(fs.readFileSync(grantsFile, 'utf8'), '{}');
    assert.deepEqual(temporaryGrants(), []);
  } else {
    assert.equal(fs.existsSync(moved), true);
    assert.equal(fs.readFileSync(grantsFile, 'utf8'), fresh);
    assert.equal(fs.readFileSync(path.join(moved, 'product-token-grants-v1.json'), 'utf8'), '{}');
    assert.deepEqual(fs.readdirSync(moved).filter(name => name.endsWith('.tmp')), []);
  }
  assert.deepEqual(counts(f.account.db), { window: 0, firstDay: 0 });
});

test('a hold that lands between the grant reset and the database delete stops before deleting rows', async t => {
  const f = fixture(t);
  const exec = f.account.client.exec;
  f.account.client.exec = async (sql, params, preSend) => {
    f.state.hold++;
    return exec(sql, params, preSend);
  };
  await assert.rejects(f.request(false), /ownership changed/);
  assert.equal(fs.readFileSync(grantsFile, 'utf8'), '{}');
  assert.deepEqual(counts(f.account.db), { window: 1, firstDay: 2 });
  assert.equal(f.state.steps.includes('finish'), false);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.ok(slow.first.some(delay => delay > 0));
    t.diagnostic('positive slow-fs delay ' + Math.max(...slow.first) + ' ms');
  }
});
