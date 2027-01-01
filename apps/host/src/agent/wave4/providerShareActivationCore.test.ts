import assert from 'node:assert/strict';
import test from 'node:test';
import { createShareActivation, decideShareSwitch, type ShareActivationRun, type ShareSwitchDecision, type ShareSwitchFacts } from './providerShareActivationCore.ts';

const refused = { code: 'PRECONDITION_FAILED' };
const STEPS = ['prefs', 'events', 'domain', 'service', 'link', 'directory', 'entry'] as const;
type Step = typeof STEPS[number];

function setup() {
  const log: string[] = [];
  const state = {
    decision: { state: 'ready' } as ShareSwitchDecision, account: 'a', failAt: null as Step | null, asked: null as boolean | null, brokenRelease: [] as Step[],
    async beforeReady() {}, async beforeRelease(_step: Step) {},
  };
  const listeners = new Set<() => void>();
  const runs: ShareActivationRun[] = [];
  const add = (run: ShareActivationRun, step: Step) => {
    if (state.failAt === step) throw new Error(`${step} failed`);
    log.push(`+${step}`);
    run.onRelease(async asked => {
      state.asked = asked;
      await state.beforeRelease(step);
      log.push(`-${step}`);
      if (state.brokenRelease.includes(step)) throw new Error(`${step} did not stop`);
    });
  };
  const activation = createShareActivation({
    decide: () => state.decision,
    scope: (owner: string) => () => state.account === owner,
    watch(_owner, changed) { listeners.add(changed); return () => { listeners.delete(changed); }; },
    prepare(owner, run) {
      runs.push(run);
      for (const step of STEPS.slice(0, -1)) add(run, step);
      return { prepared: owner };
    },
    async start({ prepared }, _owner, run) {
      add(run, 'entry');
      await state.beforeReady();
      return { bindings: prepared };
    },
    closed: () => { log.push('closed'); },
    warn(message, error) { log.push(`warn ${message}: ${error instanceof Error ? error.message : error}`); },
  });
  return {
    log, state, runs, listeners, activation,
    change(account: string) { state.account = account; for (const listener of [...listeners]) listener(); },
    async started(owner = 'a') { const opened = (await activation.open(owner))!; await opened.start(); return opened; },
  };
}

const reversed = (upTo: number) => STEPS.slice(0, upTo).reverse().map(step => `-${step}`);
const started = (upTo: number = STEPS.length) => STEPS.slice(0, upTo).map(step => `+${step}`);

function facts(change: Partial<ShareSwitchFacts> = {}, asked: string[] = []): ShareSwitchFacts {
  return {
    channels: ['command', 'roster'], declared: () => true,
    assertGroupSwitched() { asked.push('group'); }, assertClientsMatchRelease() { asked.push('release'); }, assertDesktopRetired() { asked.push('desktop'); }, ...change,
  };
}

test('the switch is off without either channel and never looks at other evidence, and every missing piece of evidence refuses', () => {
  const asked: string[] = [];
  assert.deepEqual(decideShareSwitch(facts({ declared: () => false }, asked)), { state: 'off' });
  for (const only of ['command', 'roster']) {
    assert.deepEqual(decideShareSwitch(facts({ declared: channel => channel === only }, asked)), { state: 'refused', reason: 'contract-incomplete' });
  }
  assert.deepEqual(asked, []);
  const unknown = () => { throw new Error('unknown'); };
  assert.deepEqual(decideShareSwitch(facts({ assertGroupSwitched: unknown }, asked)), { state: 'refused', reason: 'group-not-switched' });
  assert.deepEqual(asked, []);
  assert.deepEqual(decideShareSwitch(facts({ assertClientsMatchRelease: unknown })), { state: 'refused', reason: 'release-unverified' });
  assert.deepEqual(decideShareSwitch(facts({ assertDesktopRetired: unknown })), { state: 'refused', reason: 'desktop-not-retired' });
  assert.deepEqual(decideShareSwitch(facts({}, asked)), { state: 'ready' });
  assert.deepEqual(asked, ['group', 'release', 'desktop']);
});

for (const [index, step] of STEPS.entries()) {
  test(`a failure at ${step} releases what already started in reverse and leaves a clean start`, async () => {
    const f = setup();
    f.state.failAt = step;
    const attempt = f.activation.open('a').then(opened => opened!.start());
    await assert.rejects(attempt, new RegExp(`^Error: ${step} failed$`));
    assert.deepEqual(f.log, [...started(index), ...reversed(index)]);
    assert.deepEqual([f.activation.ready(), f.listeners.size, f.runs[0].live(), f.state.asked], [null, 0, false, index ? false : null]);
    f.log.length = 0;
    f.state.failAt = null;
    await f.started();
    assert.deepEqual([f.log, f.activation.ready()], [started(), { bindings: 'a' }]);
  });
}

test('one part that will not stop does not keep the others running, and the failure is still reported', async () => {
  const f = setup();
  await f.started();
  f.state.brokenRelease = ['directory', 'domain'];
  f.log.length = 0;
  await assert.rejects(f.activation.retire(), (error: AggregateError) => error.errors.map(item => (item as Error).message).join() === 'directory did not stop,domain did not stop');
  assert.deepEqual(f.log, reversed(STEPS.length));
  f.state.brokenRelease = ['service'];
  f.log.length = 0;
  f.state.failAt = 'entry';
  await assert.rejects(f.started(), /^Error: entry failed$/);
  assert.deepEqual(f.log, [...started(6), ...reversed(6), 'warn Provider sharing did not roll back cleanly: service did not stop']);
});

test('nothing is ready before the last step, and stopping closes the gate before the first part drains', async () => {
  const f = setup();
  const gate = Promise.withResolvers<void>();
  f.state.beforeReady = () => gate.promise;
  const opened = (await f.activation.open('a'))!;
  const starting = opened.start();
  assert.equal(opened.start(), starting);
  assert.equal(f.activation.ready(), null);
  gate.resolve();
  await starting;
  assert.deepEqual(f.activation.ready(), { bindings: 'a' });
  f.state.beforeRelease = async () => { assert.deepEqual([f.runs[0].live(), f.activation.ready()], [false, null]); };
  const stopping = f.activation.retire();
  assert.deepEqual([f.runs[0].live(), f.activation.ready()], [false, null]);
  assert.equal(opened.retire(), stopping);
  await stopping;
  assert.equal(f.state.asked, true);
});

test('an account change stops the old instance at once, and the next one waits for it to finish', async () => {
  const f = setup();
  await f.started();
  const gate = Promise.withResolvers<void>();
  f.state.beforeRelease = step => step === 'service' ? gate.promise : Promise.resolve();
  f.state.account = 'b';
  assert.deepEqual([f.runs[0].live(), f.activation.ready()], [false, null]);
  f.log.length = 0;
  f.change('b');
  const next = f.activation.open('b');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([f.log, f.state.asked], [['-entry', '-directory', '-link'], false]);
  gate.resolve();
  await (await next)!.start();
  assert.deepEqual(f.log, [...reversed(STEPS.length), ...started()]);
  assert.deepEqual([f.activation.ready(), f.listeners.size], [{ bindings: 'b' }, 1]);
});

test('the account changing or the instance being retired while it starts ends in a full rollback, not a late start', async () => {
  for (const interrupt of [(f: ReturnType<typeof setup>) => f.change('b'), (f: ReturnType<typeof setup>) => void f.activation.retire()]) {
    const f = setup();
    const gate = Promise.withResolvers<void>();
    f.state.beforeReady = () => gate.promise;
    const starting = (await f.activation.open('a'))!.start();
    interrupt(f);
    gate.resolve();
    await assert.rejects(starting, refused);
    await f.activation.retire();
    assert.deepEqual([f.log, f.activation.ready(), f.listeners.size], [[...started(), ...reversed(STEPS.length)], null, 0]);
  }
});

test('an opening that is still waiting for the previous instance never starts once it is stopped or its account is gone', async () => {
  for (const interrupt of [(f: ReturnType<typeof setup>) => void f.activation.retire(), (f: ReturnType<typeof setup>) => f.change('b')]) {
    const f = setup();
    await f.started();
    const gate = Promise.withResolvers<void>();
    f.state.beforeRelease = step => step === 'service' ? gate.promise : Promise.resolve();
    f.log.length = 0;
    const waiting = f.activation.open('a');
    interrupt(f);
    gate.resolve();
    await assert.rejects(waiting, refused);
    assert.deepEqual([f.log, f.activation.ready(), f.listeners.size, f.runs.length], [reversed(STEPS.length), null, 0, 1]);
  }
});

test('evidence lost between opening and starting refuses and rolls back', async () => {
  const f = setup();
  const opened = (await f.activation.open('a'))!;
  f.state.decision = { state: 'refused', reason: 'desktop-not-retired' };
  await assert.rejects(opened.start(), { ...refused, message: /desktop-not-retired/ });
  assert.deepEqual(f.log, [...started(6), ...reversed(6)]);
});

test('only the latest of two openings survives, closing is final and repeating it is harmless', async () => {
  const f = setup();
  const [first, second] = [f.activation.open('a'), f.activation.open('a')];
  await assert.rejects(first, refused);
  await (await second)!.start();
  assert.deepEqual(f.log, started());
  f.log.length = 0;
  const closing = f.activation.close();
  assert.equal(f.activation.close(), closing);
  await Promise.all([closing, f.activation.retire()]);
  assert.deepEqual(f.log, [...reversed(STEPS.length), 'closed']);
  await assert.rejects(f.activation.open('a'), refused);
  const interrupted = setup();
  const opening = interrupted.activation.open('a');
  await interrupted.activation.close();
  await assert.rejects(opening, refused);
  assert.deepEqual(interrupted.log, ['closed']);
});
