import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  SETUP_KILL_POINTS, type SetupExecutionCatalog, type SetupExecutionMode,
} from '../../test-support/setup-execution-points.js';

type Effect = { key: string; target?: string; result: 'pending' | 'returned' | 'unknown' };
type Run = { run: string; source: string; effects: Effect[]; settled: boolean };
type Ledger = { current: Run; interrupted?: Run; outstanding?: Run[] };
type Reply = { ok: true; results: [string, string, string | null][] } | { ok: false; code: string };

function account(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'setup-execution-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function start(dir: string, mode: SetupExecutionMode, catalog: SetupExecutionCatalog = 'market', keys?: string[]) {
  const worker = new URL('../../test-support/setup-execution-process.ts', import.meta.url);
  const child = fork(worker, [dir, mode, catalog, ...(keys ? [keys.join(',')] : [])], {
    execArgv: [...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', './src/loaders/test-slow-fs.ts'] : []),
      '--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const messages: unknown[] = [];
  const waiters: Array<() => void> = [];
  child.on('message', message => { messages.push(message); waiters.splice(0).forEach(wake => wake()); });
  const exit = once(child, 'exit').then(([code, signal]) => ({ code: code as number | null, signal: signal as string | null }));
  return {
    child, exit,
    async next<T>() {
      while (!messages.length) {
        const arrived = new Promise<void>(resolve => waiters.push(resolve));
        if (await Promise.race([arrived.then(() => false), exit.then(() => true)]) && !messages.length) {
          assert.fail('the migration process exited without answering');
        }
      }
      return messages.shift() as T;
    },
  };
}

const killedAt = (dir: string) => path.join(dir, 'killed-at');

async function run(dir: string, mode: SetupExecutionMode, catalog: SetupExecutionCatalog = 'market', keys?: string[]) {
  fs.rmSync(killedAt(dir), { force: true });
  const child = start(dir, mode, catalog, keys);
  const point = SETUP_KILL_POINTS[mode];
  if (point) {
    const { code, signal } = await child.exit;
    assert.ok(signal === 'SIGKILL' || (process.platform === 'win32' && signal === null && code === 1),
      JSON.stringify({ code, signal }));
    assert.equal(fs.readFileSync(killedAt(dir), 'utf8'), point, 'the process died at the intended breakpoint');
    const locks = fs.readdirSync(dir).filter(name => name.endsWith('.lock')).map(name => path.join(dir, name));
    assert.ok(locks.length > 0, 'the dead process left its lock behind');
    const stamp = (offsetMs: number) => {
      const at = (Date.now() + offsetMs) / 1000;
      for (const lock of locks) fs.utimesSync(lock, at, at);
    };
    stamp(60_000);
    assert.deepEqual(await run(dir, 'normal', catalog, keys), { ok: false, code: 'PRECONDITION_FAILED' },
      'a restart while the dead lock is still fresh waits instead of racing it');
    stamp(-60_000);
    return null;
  }
  const reply = await child.next<Reply>();
  assert.equal((await child.exit).code, 0);
  assert.ok(!fs.existsSync(killedAt(dir)), 'a normal run never reaches a kill point');
  return reply;
}

const ledgerOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'setup-migration-apply.json'), 'utf8')) as Ledger;
const stateOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'setup-migration-state.json'), 'utf8')) as {
  lastRun: { applyReceipt?: string; checklist: unknown[] } | null;
};
const hasState = (dir: string) => fs.existsSync(path.join(dir, 'setup-migration-state.json'));
const lines = <T = string>(dir: string, name: string): T[] => fs.existsSync(path.join(dir, name))
  ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line) as T) : [];
const installs = (dir: string) => lines(dir, 'installs.log');
const transfers = (dir: string) => lines<{ skills: string[]; ssh: string[] }>(dir, 'transfers.log');
const results = (reply: Reply | null) => {
  assert.ok(reply?.ok, JSON.stringify(reply));
  return Object.fromEntries(reply.results.map(([key, outcome, code]) => [key, code ? outcome + ':' + code : outcome]));
};
const unchanged = (reply: Reply | null) => {
  const answer = results(reply);
  assert.ok(Object.values(answer).every(outcome => outcome === 'skipped'), JSON.stringify(answer));
};
const pendingIn = (entry?: Run) => (entry?.effects ?? []).filter(item => item.result === 'pending').length;
const blocked = 'failed:PRECONDITION_FAILED';

test('a crash right after the summary commit is settled from its own receipt on restart without repeating any item', async t => {
  const dir = account(t);
  await run(dir, 'kill-after-summary');
  const crashed = ledgerOf(dir).current;
  assert.equal(crashed.settled, false, 'the ledger did not record the summary before the crash');
  assert.equal(pendingIn(crashed), 1, 'only the summary receipt is still open');
  assert.equal(stateOf(dir).lastRun?.applyReceipt, crashed.run, 'the committed summary names the run that wrote it');
  assert.deepEqual(installs(dir), ['alpha', 'beta']);

  assert.deepEqual(results(await run(dir, 'normal')), { 'skill:alpha': 'skipped', 'skill:beta': 'skipped' });
  assert.deepEqual(installs(dir), ['alpha', 'beta'], 'completed items are read back, never installed again');
  const recovered = ledgerOf(dir);
  assert.equal(recovered.current.settled, true);
  assert.equal(recovered.interrupted?.run, crashed.run);
  assert.equal(recovered.interrupted?.settled, true, 'the crashed run is settled by its committed receipt');
  assert.equal(pendingIn(recovered.interrupted), 0);
  assert.equal(stateOf(dir).lastRun?.applyReceipt, recovered.current.run);

  unchanged(await run(dir, 'normal'));
  assert.deepEqual(installs(dir), ['alpha', 'beta'], 'a second recovery is idempotent');
  assert.equal(ledgerOf(dir).current.settled, true);
});

test('a crash just before the summary commit never reports the run as finished and is not settled later', async t => {
  const dir = account(t);
  await run(dir, 'kill-before-summary');
  const crashed = ledgerOf(dir).current;
  assert.equal(crashed.settled, false);
  assert.ok(!hasState(dir) || stateOf(dir).lastRun === null, 'no summary claims completion after the crash');

  assert.deepEqual(results(await run(dir, 'normal')), { 'skill:alpha': 'skipped', 'skill:beta': 'skipped' });
  assert.deepEqual(installs(dir), ['alpha', 'beta']);
  const recovered = ledgerOf(dir);
  const stale = [recovered.interrupted, ...(recovered.outstanding ?? [])].find(entry => entry?.run === crashed.run);
  assert.ok(!stale?.settled, 'a summary that never landed does not settle its run');
  assert.equal(pendingIn(stale), 0, 'the unlanded summary receipt is released instead of blocking later runs');
  assert.equal(stateOf(dir).lastRun?.applyReceipt, recovered.current.run);
});

test('an item published without its receipt is confirmed by readback, and an unconfirmed one stays failed instead of done', async t => {
  const confirmed = account(t);
  await run(confirmed, 'kill-after-item');
  assert.equal(pendingIn(ledgerOf(confirmed).current), 1, 'beta was published but its receipt is pending');
  assert.ok(!hasState(confirmed) || stateOf(confirmed).lastRun === null);
  assert.deepEqual(results(await run(confirmed, 'normal')), { 'skill:alpha': 'skipped', 'skill:beta': 'skipped' });
  assert.deepEqual(installs(confirmed), ['alpha', 'beta']);

  const control = account(t);
  await run(control, 'kill-after-item');
  fs.writeFileSync(path.join(control, 'installed.json'), JSON.stringify(['alpha']));
  const answer = results(await run(control, 'normal'));
  assert.deepEqual(answer, { 'skill:alpha': 'skipped', 'skill:beta': blocked });
  assert.deepEqual(installs(control), ['alpha', 'beta'], 'an unresolved item is never dispatched again');
  const ledger = ledgerOf(control);
  const open = [ledger.interrupted, ...(ledger.outstanding ?? [])].filter(entry => entry && !entry.settled);
  assert.equal(open.length, 1, 'the crashed run stays open while its item cannot be read back');
  assert.equal(pendingIn(open[0]), 1);
  assert.deepEqual(stateOf(control).lastRun?.applyReceipt, ledger.current.run, 'the summary only claims the run that wrote it');
  assert.deepEqual(results(await run(control, 'normal')), { 'skill:beta': blocked }, 'it stays unresolved on every later attempt');
  assert.deepEqual(installs(control), ['alpha', 'beta']);
});

for (const mode of ['revoke-at-summary', 'hold-at-summary'] as const) {
  test(`${mode} leaves no summary, and the next authorized run finishes without repeating items`, async t => {
    const dir = account(t);
    const refused = await run(dir, mode);
    assert.equal(refused?.ok, false);
    assert.ok(!hasState(dir) || stateOf(dir).lastRun === null, 'a refused summary claims nothing');
    const crashed = ledgerOf(dir).current;
    assert.equal(crashed.settled, false);
    assert.deepEqual(results(await run(dir, 'normal')), { 'skill:alpha': 'skipped', 'skill:beta': 'skipped' });
    assert.deepEqual(installs(dir), ['alpha', 'beta']);
    const ledger = ledgerOf(dir);
    assert.equal(stateOf(dir).lastRun?.applyReceipt, ledger.current.run);
    assert.ok(![ledger.interrupted, ...(ledger.outstanding ?? [])].some(entry => entry?.run === crashed.run && entry.settled),
      'the refused run is never settled by the later summary');
  });
}

test('a second process cannot apply while the first holds the summary, and recovers once the first finishes', async t => {
  const dir = account(t);
  const first = start(dir, 'pause-at-summary');
  assert.deepEqual(await first.next(), { at: 'summary' });
  const blockedRun = await run(dir, 'normal');
  assert.deepEqual(blockedRun, { ok: false, code: 'PRECONDITION_FAILED' });
  first.child.send('go');
  const reply = await first.next<Reply>();
  assert.deepEqual(results(reply), { 'skill:alpha': 'done', 'skill:beta': 'done' });
  assert.equal((await first.exit).code, 0);
  assert.equal(ledgerOf(dir).current.settled, true);
  unchanged(await run(dir, 'normal'));
  assert.deepEqual(installs(dir), ['alpha', 'beta']);
});

test('separate previews from one computer move a second local skill after the first finished', async t => {
  const dir = account(t);
  assert.deepEqual(results(await run(dir, 'normal', 'local', ['skill:alpha'])), { 'skill:alpha': 'done' });
  assert.equal(ledgerOf(dir).current.settled, true);
  assert.deepEqual(results(await run(dir, 'normal', 'local', ['skill:beta'])), { 'skill:beta': 'done' });
  assert.deepEqual(transfers(dir), [{ skills: ['alpha'], ssh: [] }, { skills: ['beta'], ssh: [] }]);
  assert.deepEqual(installs(dir), ['alpha', 'beta']);
  assert.equal(ledgerOf(dir).current.settled, true);
});

test('separate previews add a second SSH host with its own key after the first host finished', async t => {
  const dir = account(t);
  assert.deepEqual(results(await run(dir, 'normal', 'local', ['ssh:h1'])), { 'ssh:h1': 'done' });
  assert.deepEqual(results(await run(dir, 'normal', 'local', ['ssh:h2'])), { 'ssh:h2': 'done' });
  assert.deepEqual(transfers(dir), [{ skills: [], ssh: ['h1'] }, { skills: [], ssh: ['h2'] }]);
  assert.deepEqual(lines(dir, 'ssh-keys.log'), [0, 1]);
  assert.deepEqual(lines(dir, 'ssh-hosts.log'), ['h1', 'h2']);
});

test('a finished item that is gone again is not republished, while a new item in the same selection is moved', async t => {
  const dir = account(t);
  assert.deepEqual(results(await run(dir, 'normal', 'local', ['skill:alpha', 'ssh:h1'])), { 'skill:alpha': 'done', 'ssh:h1': 'done' });
  fs.writeFileSync(path.join(dir, 'installed.json'), '[]');
  fs.writeFileSync(path.join(dir, 'ssh.json'), '[]');
  assert.deepEqual(results(await run(dir, 'normal', 'local', ['skill:alpha', 'skill:beta', 'ssh:h1', 'ssh:h2'])),
    { 'skill:alpha': blocked, 'skill:beta': 'done', 'ssh:h1': blocked, 'ssh:h2': 'done' });
  assert.deepEqual(transfers(dir), [{ skills: ['alpha'], ssh: ['h1'] }, { skills: ['beta'], ssh: ['h2'] }]);
  assert.deepEqual(installs(dir), ['alpha', 'beta']);
  assert.deepEqual(lines(dir, 'ssh-hosts.log'), ['h1', 'h2']);
});

test('a transfer with an unknown result is not repeated for its items, and other items still move', async t => {
  const dir = account(t);
  assert.deepEqual(results(await run(dir, 'fail-transfer', 'local', ['skill:alpha', 'ssh:h1'])),
    { 'skill:alpha': 'failed:SETUP_TRANSFER_DECLINED', 'ssh:h1': 'failed:SETUP_TRANSFER_DECLINED' });
  assert.equal(ledgerOf(dir).current.settled, true, 'the run itself finished with an unknown transfer');
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(results(await run(dir, 'normal', 'local', ['skill:alpha', 'skill:beta', 'ssh:h1', 'ssh:h2'])),
      attempt ? { 'skill:alpha': blocked, 'ssh:h1': blocked }
        : { 'skill:alpha': blocked, 'skill:beta': 'done', 'ssh:h1': blocked, 'ssh:h2': 'done' });
  }
  assert.deepEqual(transfers(dir), [{ skills: ['alpha'], ssh: ['h1'] }, { skills: ['beta'], ssh: ['h2'] }]);
  assert.deepEqual(installs(dir), ['beta']);
});

for (const mode of ['kill-in-transfer', 'kill-after-transfer'] as const) {
  test(`${mode} keeps the interrupted items unresolved after restart while new items move`, async t => {
    const dir = account(t);
    await run(dir, mode, 'local', ['skill:alpha', 'ssh:h1']);
    assert.ok(!hasState(dir) || stateOf(dir).lastRun === null);
    assert.equal(ledgerOf(dir).current.settled, false);
    assert.deepEqual(results(await run(dir, 'normal', 'local', ['skill:alpha', 'skill:beta', 'ssh:h1', 'ssh:h2'])),
      { 'skill:alpha': blocked, 'skill:beta': 'done', 'ssh:h1': blocked, 'ssh:h2': 'done' });
    assert.deepEqual(transfers(dir), [{ skills: ['alpha'], ssh: ['h1'] }, { skills: ['beta'], ssh: ['h2'] }]);
    assert.deepEqual(installs(dir), ['beta']);
    assert.deepEqual(lines(dir, 'ssh-hosts.log'), ['h2']);
  });
}

test('an interrupted local import that landed is read back once and the rest of the selection continues', async t => {
  const dir = account(t);
  await run(dir, 'kill-after-item', 'local', ['skill:alpha', 'skill:beta']);
  assert.deepEqual(installs(dir), ['alpha', 'beta']);
  assert.deepEqual(results(await run(dir, 'normal', 'local', ['skill:alpha', 'skill:beta', 'ssh:h2'])), { 'ssh:h2': 'done' },
    'landed imports are no longer offered, and the new host moves');
  assert.deepEqual(transfers(dir), [{ skills: ['alpha', 'beta'], ssh: [] }, { skills: [], ssh: ['h2'] }]);
  assert.deepEqual(installs(dir), ['alpha', 'beta']);
  const ledger = ledgerOf(dir);
  const released = ['skill:alpha', 'skill:beta', 'transfer|skill:alpha', 'transfer|skill:beta']
    .map(key => createHash('sha256').update(key).digest('hex'));
  const left = [ledger.current, ledger.interrupted, ...(ledger.outstanding ?? [])]
    .flatMap(entry => entry?.effects ?? []).filter(effect => released.includes(effect.key));
  assert.deepEqual(left, [], 'receipts for both skills are released once their imports are read back');
});
