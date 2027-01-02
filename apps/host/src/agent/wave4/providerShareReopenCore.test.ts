import assert from 'node:assert/strict';
import test from 'node:test';
import { createShareActivation, type ShareSwitchDecision } from './providerShareActivationCore.ts';
import { createShareReopen } from './providerShareReopenCore.ts';

function latch() {
  const reached = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  return { reached: reached.promise, release: () => gate.resolve(), async pass() { reached.resolve(); await gate.promise; } };
}
async function turns(count = 64) { for (let turn = 0; turn < count; turn++) await Promise.resolve(); }

type Owner = { readonly account: string; stopLink(): Promise<void> };
type Directory = { readonly account: string };

function harness(change: { on?: boolean; held?: boolean } = {}) {
  const state = {
    on: change.on ?? true, held: change.held ?? false, account: 'a',
    async starting() {}, async stoppingLink(_id: number) {}, async stoppingShare() {}, building(_shared: boolean) {},
  };
  const log: string[] = [], warnings: string[] = [];
  const links: Array<{ id: number; shared: boolean; account: string; stops: number; alive: boolean }> = [];
  const signals = new Set<() => void>(), watchers = new Set<() => void>();
  let running = 0;
  const activation = createShareActivation<Owner, { providerDirectory: Directory }, object>({
    decide: (): ShareSwitchDecision => !state.on ? { state: 'off' } : state.held ? { state: 'refused', reason: 'desktop-not-retired' } : { state: 'ready' },
    scope: ({ account }) => () => state.account === account,
    watch(_owner, changed) { watchers.add(changed); return () => { watchers.delete(changed); }; },
    prepare({ account, stopLink }, run) {
      log.push(`open ${account}`);
      run.onRelease(async () => { await state.stoppingShare(); log.push(`close ${account}`); });
      run.onRelease(asked => asked ? stopLink() : undefined);
      return { providerDirectory: { account } };
    },
    async start(_prepared, { account }, run) {
      await state.starting();
      run.check();
      assert.equal(++running, 1, 'sharing runs twice');
      run.onRelease(() => { running--; });
      log.push(`start ${account}`);
      return {};
    },
    closed() { log.push('closed'); },
    warn(message) { warnings.push(message); },
  });
  const reopen = createShareReopen<Directory>({
    decide: activation.decide, active: () => activation.ready() !== null, scope: () => state.account,
    open: stopLink => activation.open({ account: state.account, stopLink }),
    build(directory) {
      state.building(directory !== null);
      assert.deepEqual(links.filter(link => link.alive), [], 'two device links at once');
      const link = { id: links.length + 1, shared: directory !== null, account: state.account, stops: 0, alive: true };
      if (directory) assert.equal(directory.account, state.account);
      links.push(link);
      log.push(`link ${link.id}${link.shared ? ' shared' : ''}`);
      return {
        async stop() {
          assert.equal(++link.stops, 1, 'a link was stopped twice');
          log.push(`stop ${link.id}`);
          await state.stoppingLink(link.id);
          link.alive = false;
        },
      };
    },
    retire: activation.retire, close: activation.close,
    onReleased(listener) { signals.add(listener); return () => { signals.delete(listener); }; },
    warn(message) { warnings.push(message); },
  });
  const signal = () => { for (const listener of [...signals]) listener(); };
  return {
    state, log, warnings, links, signals, reopen, activation, signal,
    hold() { state.held = true; },
    release() { state.held = false; signal(); },
    enter(account: string) { state.account = account; for (const changed of [...watchers]) changed(); },
    alive: () => links.filter(link => link.alive).map(link => link.id),
    sharing: () => activation.ready() !== null,
  };
}

test('with sharing switched off the link is built at once from the existing wiring and nothing is ever opened', async () => {
  const f = harness({ on: false });
  const begun = f.reopen.begin();
  assert.deepEqual(f.log, ['link 1']);
  await begun;
  f.release();
  f.signal();
  await f.reopen.settled();
  assert.deepEqual([f.log, f.warnings], [['link 1'], []]);
  const retired = f.reopen.retire();
  assert.deepEqual(f.log, ['link 1', 'stop 1']);
  await retired;
  assert.deepEqual(f.alive(), []);
});

test('with every proof in place sharing opens before its link, and later holds and releases rebuild nothing', async () => {
  const f = harness();
  await Promise.all([f.reopen.begin(), f.reopen.begin()]);
  assert.deepEqual([f.log, f.sharing()], [['open a', 'link 1 shared', 'start a'], true]);
  for (let round = 0; round < 3; round++) { f.hold(); f.signal(); f.release(); f.release(); }
  await f.reopen.begin();
  await turns();
  assert.deepEqual([f.log.length, f.alive(), f.warnings], [3, [1], []]);
  await f.reopen.retire();
  assert.deepEqual([f.log.slice(3), f.alive()], [['stop 1', 'close a'], []]);
});

test('a first start during a hold serves the plain link, and any number of releases open sharing exactly once on one new link', async () => {
  const f = harness({ held: true });
  const begun = f.reopen.begin();
  assert.deepEqual(f.log, ['link 1']);
  await begun;
  f.signal();
  await f.reopen.settled();
  assert.deepEqual([f.log, f.sharing()], [['link 1'], false]);
  f.release();
  f.release();
  await turns(2);
  f.release();
  await f.reopen.settled();
  f.release();
  await turns();
  assert.deepEqual([f.log, f.alive(), f.sharing(), f.warnings], [['link 1', 'open a', 'stop 1', 'link 2 shared', 'start a'], [2], true, []]);
});

test('a hold that lands while the links are swapped, or a start that fails, puts the existing wiring back and is retried on the next release only', async () => {
  const f = harness({ held: true });
  await f.reopen.begin();
  f.state.stoppingLink = async () => { f.hold(); };
  f.release();
  await f.reopen.settled();
  assert.deepEqual([f.log, f.alive()], [['link 1', 'open a', 'stop 1', 'close a', 'link 2'], [2]]);

  f.state.stoppingLink = async () => {};
  f.state.starting = async () => { throw new Error('hold'); };
  f.log.length = 0;
  f.release();
  await f.reopen.settled();
  await turns();
  assert.deepEqual([f.log, f.alive(), f.sharing()], [['open a', 'stop 2', 'link 3 shared', 'close a', 'stop 3', 'link 4'], [4], false]);
  assert.match(f.warnings.at(-1)!, /did not start/);

  f.state.starting = async () => {};
  f.log.length = 0;
  f.signal();
  await f.reopen.settled();
  assert.deepEqual([f.log, f.alive(), f.sharing()], [['open a', 'stop 4', 'link 5 shared', 'start a'], [5], true]);
});

test('sharing that opened into a hold is withdrawn without touching the link in use', async () => {
  const f = harness({ held: true });
  await f.reopen.begin();
  const { open } = f.activation;
  let opens = 0;
  const reopen = createShareReopen<Directory>({
    decide: f.activation.decide, active: () => f.sharing(), scope: () => f.state.account,
    async open(stopLink) { opens++; const opened = await open({ account: 'a', stopLink }); f.hold(); return opened; },
    build: () => assert.fail('no link may be built'), retire: f.activation.retire, close: f.activation.close,
    onReleased(listener) { f.signals.add(listener); return () => {}; }, warn() {},
  });
  f.state.held = false;
  await assert.rejects(reopen.begin(), /no link may be built/);
  assert.deepEqual([opens, f.alive(), f.log], [1, [1], ['link 1', 'open a', 'close a']]);
});

test('a release that arrives while an attempt is failing earns one more try, not a loop', async () => {
  const f = harness({ held: true });
  await f.reopen.begin();
  let starts = 0;
  const first = latch();
  f.state.starting = async () => { if (++starts === 1) await first.pass(); throw new Error('not yet'); };
  f.release();
  await first.reached;
  f.release();
  f.release();
  first.release();
  await f.reopen.settled();
  await turns();
  assert.deepEqual([starts, f.alive().length, f.sharing()], [2, 1, false]);
});

test('after the account changes, an old round opens nothing and a waiting open is dropped; the new round starts once', async () => {
  const f = harness({ held: true });
  await f.reopen.begin();
  f.enter('b');
  f.release();
  await f.reopen.settled();
  assert.deepEqual(f.log, ['link 1']);
  const retired = f.reopen.retire(), begun = f.reopen.begin();
  f.release();
  await Promise.all([retired, begun]);
  await f.reopen.settled();
  assert.deepEqual([f.log, f.alive(), f.sharing()], [['link 1', 'stop 1', 'open b', 'link 2 shared', 'start b'], [2], true]);

  const stopping = latch();
  f.state.stoppingShare = stopping.pass;
  const leaving = f.reopen.retire(), next = f.reopen.begin();
  await stopping.reached;
  f.enter('c');
  f.release();
  await turns();
  assert.deepEqual([f.links.length, f.alive()], [2, []]);
  stopping.release();
  await Promise.all([leaving, next]);
  assert.deepEqual([f.links.length, f.sharing()], [2, false]);
  await f.reopen.retire();
  await f.reopen.begin();
  assert.deepEqual([f.alive(), f.links.at(-1)?.account, f.sharing()], [[3], 'c', true]);
});

test('retiring at any step of a reopen ends with no link and no sharing, and no later release revives either', async () => {
  for (const step of ['open', 'old link', 'start'] as const) {
    const f = harness({ held: true });
    await f.reopen.begin();
    const gate = latch();
    if (step === 'open') {
      f.state.starting = async () => {};
      f.release();
    } else {
      if (step === 'start') f.state.starting = gate.pass; else f.state.stoppingLink = gate.pass;
      f.release();
      await gate.reached;
    }
    const retired = Promise.all([f.reopen.retire(), f.reopen.retire()]);
    f.release();
    gate.release();
    await retired;
    const { length } = f.log;
    for (let round = 0; round < 3; round++) { f.hold(); f.release(); }
    await turns();
    assert.deepEqual([f.alive(), f.sharing(), f.log.length, f.warnings], [[], false, length, []], step);
    assert.equal(f.log.includes('start a'), false, step);
  }
});

test('closing is final: signals are dropped, a new round is not started and the entry is closed once', async () => {
  const f = harness();
  await f.reopen.begin();
  await Promise.all([f.reopen.close(), f.reopen.close()]);
  assert.deepEqual([f.log.slice(3), f.signals.size], [['stop 1', 'close a', 'closed'], 0]);
  f.release();
  await f.reopen.begin();
  await f.reopen.retire();
  assert.deepEqual([f.log.length, f.alive()], [6, []]);
});

test('a link that cannot carry sharing falls back to the existing wiring; when that fails too the caller hears it and may begin again', async () => {
  const f = harness();
  f.state.building = shared => { if (shared) throw new Error('no directory'); };
  await f.reopen.begin();
  assert.deepEqual([f.log, f.alive(), f.sharing()], [['open a', 'close a', 'link 1'], [1], false]);
  f.state.building = () => { throw new Error('no endpoint'); };
  f.release();
  await turns();
  assert.deepEqual([f.alive(), f.warnings.includes('Provider sharing could not reopen')], [[], true]);
  f.state.building = shared => { if (shared) throw new Error('no directory'); };
  f.release();
  await f.reopen.settled();
  assert.deepEqual([f.alive().length, f.links.at(-1)?.shared], [1, false]);
  await f.reopen.retire();
  f.state.building = () => { throw new Error('no endpoint'); };
  await assert.rejects(f.reopen.begin(), /no endpoint/);
  f.state.on = false;
  assert.throws(() => f.reopen.begin(), /no endpoint/);
  f.state.on = true;
  f.state.building = () => {};
  await f.reopen.begin();
  assert.deepEqual([f.alive().length, f.sharing()], [1, true]);
});

test('errors while stopping are reported after everything has stopped', async () => {
  const f = harness();
  await f.reopen.begin();
  f.state.stoppingShare = async () => { throw new Error('share'); };
  await assert.rejects(f.reopen.retire(), /share/);
  assert.deepEqual([f.alive(), f.sharing()], [[], false]);
  f.state.stoppingShare = async () => {};
  await f.reopen.begin();
  assert.deepEqual([f.alive(), f.sharing()], [[2], true]);
});

test('no order of holds, releases, account changes, retires and begins ever runs two links or two shares, or revives an old one', async () => {
  for (let seed = 1; seed <= 300; seed++) {
    let random = seed;
    const pick = (count: number) => { random = (random * 48_271) % 2_147_483_647; return random % count; };
    const f = harness({ held: pick(2) === 0 });
    const pause = async () => turns(pick(6));
    Object.assign(f.state, { starting: pause, stoppingLink: pause, stoppingShare: pause });
    const failures: unknown[] = [];
    const watch = (work: Promise<unknown>) => { work.catch(error => { failures.push(error); }); };
    let begun = false;
    for (let step = 0; step < 24; step++) {
      switch (pick(7)) {
        case 0: f.hold(); break;
        case 1: case 2: f.release(); break;
        case 3: f.enter(`account-${step}`); watch(f.reopen.retire()); watch(f.reopen.begin()); begun = true; break;
        case 4: watch(f.reopen.retire()); begun = false; break;
        case 5: watch(f.reopen.begin()); begun = true; break;
        default: await turns(pick(12));
      }
    }
    await turns(200);
    f.release();
    await turns(200);
    await f.reopen.settled();
    assert.deepEqual([failures, f.alive().length, f.sharing()], [[], begun ? 1 : 0, begun], `seed ${seed}`);
    if (begun) assert.deepEqual([f.links.at(-1)?.alive, f.links.at(-1)?.shared, f.links.at(-1)?.account], [true, true, f.state.account], `seed ${seed}`);
    await f.reopen.close();
    assert.deepEqual([f.alive(), f.sharing()], [[], false], `seed ${seed}`);
  }
});
