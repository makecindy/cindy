import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runTaskTagsTransaction } from '../../apps/desktop/src/main/localDb/worker/opHandlers/taskTagsTx.ts';
import { createHostService } from '../../apps/host/src/service.mjs';
import { ownerRows, verifyLifecycle, type Controller, type Observation } from './aqua-lifecycle.mts';

test('managed login, recovery, stop and disable are verified across login domains and two throttle windows', async t => {
  async function run(fault: string) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqua-contract-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'synthetic.sqlite');
    const writer = new DatabaseSync(file);
    t.after(() => writer.close());
    writer.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY)');
    const rows = ownerRows(file, 'H', 'D');
    const insert = (id: string) => writer.prepare('INSERT INTO sessions VALUES (?)').run(id);
    let clock = 0;
    const host = (pid: number) => ({ pid, instanceId: String(pid), started: String(pid), ready: true, owner: 'A' });
    let s: Observation = { domain: 'first', loaded: true, launches: 1, host: host(10), endpointPresent: true,
      ownerLocked: true, processCount: 1, lastExit: null };
    let expectedCrash = false;
    let recorded: number | undefined;
    let step = 'logout';
    const c: Controller = {
      now: () => clock,
      async sample() { return { ...s }; },
      async wait() {
        clock += 15_000;
        if (step === 'logout' || step === 'disabled') {
          s.domain = null;
          step = step === 'logout' ? 'login' : 'final';
        } else if (step === 'login') {
          s.domain = fault === 'same-login' ? 'first' : 'second';
          s.host = host(11); step = 'active';
        } else if (step === 'final') { s.domain = 'third'; step = 'done'; }
        else if (step === 'stopped' && fault === 'transient-restart' && clock >= 90_000) s.launches++;
      },
      expectRestart(previous, domain, launches) {
        assert.deepEqual(previous, s.host); assert.equal(domain, s.domain); assert.equal(launches, s.launches);
        expectedCrash = true;
      },
      async crash(previous) {
        assert(expectedCrash);
        assert.deepEqual(previous, s.host);
        if (fault === 'no-restart') return;
        s.host = host(12); s.launches += fault === 'extra-launch' ? 2 : 1; s.lastExit = fault === 'clean-exit' ? 0 : 42;
      },
      restarted(next) { recorded = next.pid; },
      async stop(previous) {
        assert.deepEqual(previous, s.host);
        s = { ...s, host: null, processCount: 0, endpointPresent: false, ownerLocked: false, lastExit: fault === 'forced-stop' ? 9 : 0 };
        step = 'stopped';
        return { stopping: fault !== 'no-stop-ack' };
      },
      async disable() {
        assert(clock >= 90_000);
        s.loaded = false;
        step = 'disabled';
      },
    };
    await verifyLifecycle(c, 240_000, 'A', async () => {
      insert('H');
      if (fault === 'double-writer') insert('D');
      rows(1, 0);
    }, () => { assert.equal(recorded, 12); rows(1, 0); });
    assert.equal(step, 'done');
  }
  await run('');
  for (const [fault, message] of [
    ['same-login', 'deadline'], ['no-restart', 'deadline'], ['no-stop-ack', 'acknowledge'], ['forced-stop', 'deadline'],
    ['clean-exit', 'abnormal'], ['extra-launch', 'abnormal'],
    ['transient-restart', 'restarted'], ['double-writer', 'Desktop marker count'],
  ]) await assert.rejects(run(fault), new RegExp(message));
});

test('a service requires the isolated console identity and a pinned original', async () => {
  const { admit, assertCandidate } = await import('./aqua-controller.mts');
  const user = 'cindy-qualification';
  admit('darwin',user,502,502,502);
  assert.throws(()=>admit('darwin','daily',502,502,502),{blocked:true});
  assert.throws(()=>admit('darwin',user,502,502,501),{blocked:true});
  assert.throws(()=>admit('linux',user,502,502,502),{blocked:true});
  assert.throws(()=>assertCandidate(Buffer.from('substitute'),'0'.repeat(64)),{blocked:true});
});

test('the Host task-tag write leaves a durable marker in the same database', async t => {
  const { createQualificationMarker } = await import('./aqua-controller.mts');
  const load = createRequire(new URL('../../apps/desktop/package.json', import.meta.url));
  const Database: typeof import('better-sqlite3') = load('better-sqlite3');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqua-marker-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'marker.sqlite');
  const db = new Database(file);
  t.after(() => { if (db.open) db.close(); });
  db.exec(
    'CREATE TABLE task_tags (id TEXT PRIMARY KEY, name TEXT UNIQUE, name_customized INTEGER DEFAULT 0, ' +
    'color TEXT, favorite_order INTEGER, sort_order INTEGER, revision INTEGER DEFAULT 1)',
  );
  const rows = ownerRows(file, 'qualification-marker', 'qualification-marker-other', 'tag');
  rows(0, 0);
  const invoke = createHostService({ executeTaskTags(request: Record<string, unknown>) {
    return runTaskTagsTransaction(db, { ...request, newId: 'marker-id' });
  } });
  const post = t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:31415/api/task-tags/execute');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(request.headers, {
      authorization: 'Bearer synthetic-token', 'x-cindy-host-instance': 'instance', 'content-type': 'application/json',
    });
    const body = JSON.parse(String(request.body));
    assert.deepEqual(body, { request: { action: 'create', name: 'qualification-marker', color: 'blue' } });
    const result = await invoke(new URL(url).pathname, body);
    return Response.json(result.body, { status: result.status });
  });
  await createQualificationMarker('http://127.0.0.1:31415', 'synthetic-token', 'instance', 'qualification-marker');
  assert.equal(post.mock.callCount(), 1);
  rows(1, 0);
  db.close();
  rows(1, 0);
});

test('an absolute symlink to the controller directory still reports a blocked invocation', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aqua-entry-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const link = path.join(home, 'tools');
  fs.symlinkSync(import.meta.dirname, link, 'dir');
  const run = spawnSync(process.execPath, ['--no-warnings', '--import', 'tsx', path.join(link, 'aqua-controller.mts')], {
    env: { ...process.env, HOME: home, XDT_OFFICIAL_SHARED_PROFILE: '1' }, encoding: 'utf8', timeout: 15_000,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 4, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { status: 'blocked', stage: 'service' });
});
