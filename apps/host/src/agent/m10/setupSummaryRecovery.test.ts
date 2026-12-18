import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { SetupSummaryMode } from '../../test-support/setup-summary-process.js';

type Effect = { key: string; target?: string; result: 'pending' | 'returned' | 'unknown' };
type Run = { run: string; source: string; effects: Effect[]; settled: boolean };
type Ledger = { current: Run; interrupted?: Run; outstanding?: Run[] };
type Reply = { ok: true; results: [string, string][] } | { ok: false; code: string };

function account(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'setup-summary-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function start(dir: string, mode: SetupSummaryMode) {
  const worker = new URL('../../test-support/setup-summary-process.ts', import.meta.url);
  const child = fork(worker, [dir, mode], {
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

async function run(dir: string, mode: SetupSummaryMode) {
  const child = start(dir, mode);
  if (mode.startsWith('kill-')) {
    const ended = await child.exit;
    assert.equal(ended.signal, 'SIGKILL');
    assert.deepEqual(await run(dir, 'normal'), { ok: false, code: 'PRECONDITION_FAILED' },
      'an immediate restart waits for the dead lock to age instead of racing it');
    const aged = (Date.now() - 60_000) / 1000;
    for (const name of fs.readdirSync(dir).filter(name => name.endsWith('.lock'))) {
      fs.utimesSync(path.join(dir, name), aged, aged);
    }
    return null;
  }
  const reply = await child.next<Reply>();
  assert.equal((await child.exit).code, 0);
  return reply;
}

const ledgerOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'setup-migration-apply.json'), 'utf8')) as Ledger;
const stateOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'setup-migration-state.json'), 'utf8')) as {
  lastRun: { applyReceipt?: string; checklist: unknown[] } | null;
};
const hasState = (dir: string) => fs.existsSync(path.join(dir, 'setup-migration-state.json'));
const installs = (dir: string) => fs.existsSync(path.join(dir, 'installs.log'))
  ? fs.readFileSync(path.join(dir, 'installs.log'), 'utf8').trim().split('\n') : [];
const results = (reply: Reply | null) => {
  assert.ok(reply?.ok, JSON.stringify(reply));
  return Object.fromEntries(reply.results);
};
const unchanged = (reply: Reply | null) => {
  const answer = results(reply);
  assert.ok(Object.values(answer).every(outcome => outcome === 'skipped'), JSON.stringify(answer));
};
const pendingIn = (entry?: Run) => (entry?.effects ?? []).filter(item => item.result === 'pending').length;

test('a crash right after the summary commit is settled from its own receipt on restart without repeating any item', async t => {
  const dir = account(t);
  await run(dir, 'kill-after-summary');
  assert.equal(fs.readFileSync(path.join(dir, 'killed-at'), 'utf8'), 'after-summary');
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
  assert.deepEqual(answer, { 'skill:alpha': 'skipped', 'skill:beta': 'failed' });
  assert.deepEqual(installs(control), ['alpha', 'beta'], 'an unresolved item is never dispatched again');
  const ledger = ledgerOf(control);
  const open = [ledger.interrupted, ...(ledger.outstanding ?? [])].filter(entry => entry && !entry.settled);
  assert.equal(open.length, 1, 'the crashed run stays open while its item cannot be read back');
  assert.equal(pendingIn(open[0]), 1);
  assert.deepEqual(stateOf(control).lastRun?.applyReceipt, ledger.current.run, 'the summary only claims the run that wrote it');
  assert.deepEqual(results(await run(control, 'normal')), { 'skill:beta': 'failed' }, 'it stays unresolved on every later attempt');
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
  const blocked = await run(dir, 'normal');
  assert.deepEqual(blocked, { ok: false, code: 'PRECONDITION_FAILED' });
  first.child.send('go');
  const reply = await first.next<Reply>();
  assert.deepEqual(results(reply), { 'skill:alpha': 'done', 'skill:beta': 'done' });
  assert.equal((await first.exit).code, 0);
  assert.equal(ledgerOf(dir).current.settled, true);
  unchanged(await run(dir, 'normal'));
  assert.deepEqual(installs(dir), ['alpha', 'beta']);
});
