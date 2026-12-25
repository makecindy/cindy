import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manualTimers } from '../../../test-support/providerGroupManualTimers.ts';
import { boundedProviderGroupSource } from './boundedSourceCore.ts';

function stuck<T>() {
  const gate = Promise.withResolvers<T>();
  return { work: () => gate.promise, answer: gate.resolve };
}

test('a source still waiting when its owner loses authority returns at the next recheck, and what it reserves late is released', async () => {
  const clock = manualTimers(), source = stuck<{ id: string }>(), released: string[] = [];
  let owner = true;
  const call = boundedProviderGroupSource({ name: 'Target reservation', ms: 15_000, recheckMs: 1_000, timers: clock.timers,
    check() { if (!owner) throw new Error('[PRECONDITION_FAILED] lost its owner'); }, release: late => released.push(late.id) }, source.work);
  clock.fire(1_000);
  owner = false;
  clock.fire(1_000);
  await assert.rejects(call, /lost its owner/);
  assert.equal(clock.pending(), 0);
  source.answer({ id: 'late' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, ['late']);
});

test('a source that never answers times out, and one that answers in time hands its result over unreleased', async () => {
  const clock = manualTimers(), source = stuck<{ id: string }>(), released: string[] = [];
  const call = boundedProviderGroupSource({ name: 'Account allocation', ms: 30_000, timers: clock.timers, check() {},
    release: late => released.push(late.id) }, source.work);
  clock.fire(30_000);
  await assert.rejects(call, /PROVIDER_ROUTE_UNAVAILABLE.*Account allocation did not answer in time/);
  source.answer({ id: 'after-timeout' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, ['after-timeout']);
  const quick = manualTimers();
  assert.deepEqual(await boundedProviderGroupSource({ name: 'x', ms: 30_000, timers: quick.timers, check() {},
    release: late => released.push(late.id) }, async () => ({ id: 'in-time' })), { id: 'in-time' });
  assert.equal(quick.pending(), 0);
  assert.deepEqual(released, ['after-timeout']);
});

test('withdrawing the caller returns at once, a null answer needs no release, and a stale owner is refused before the call', async () => {
  const clock = manualTimers(), source = stuck<{ id: string } | null>(), released: unknown[] = [];
  const lifetime = new AbortController();
  const call = boundedProviderGroupSource({ name: 'Fast policy send', ms: 20_000, timers: clock.timers, lifetime: lifetime.signal,
    check() {}, release: late => released.push(late) }, source.work);
  lifetime.abort(new Error('[PRECONDITION_FAILED] withdrawn'));
  await assert.rejects(call, /withdrawn/);
  assert.equal(clock.pending(), 0);
  source.answer(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, []);
  let called = false;
  await assert.rejects(boundedProviderGroupSource({ name: 'x', ms: 1, timers: clock.timers,
    check() { throw new Error('[PRECONDITION_FAILED] stale'); } }, async () => { called = true; }), /stale/);
  assert.equal(called, false);
});
