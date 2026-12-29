import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adoptInbound, createImInboundDrain } from './imInboundDrainCore.js';

type Event = { text: string; assertCurrent?(): void };

function fakeTransport() {
  const messages = new Set<(event: Event) => unknown>();
  const cards = new Set<(event: { id: string }) => unknown>();
  const im = {
    onMessage(handler: (event: Event) => unknown) { messages.add(handler); return () => { messages.delete(handler); }; },
    onCardAction(handler: (event: { id: string }) => unknown) { cards.add(handler); return () => { cards.delete(handler); }; },
    emit(event: Event) { return [...messages].map(handler => handler(event)); },
    card(event: { id: string }) { return [...cards].map(handler => handler(event)); },
  };
  let active = false, disposals = 0;
  const orchestrator = {
    turnRunner: { hasActiveWork: () => active },
    async disposeAllSessions() { disposals += 1; active = false; },
  };
  return { im, orchestrator, setActive(value: boolean) { active = value; }, disposals: () => disposals };
}

test('an inbound dispatch still running after close keeps the turn runner busy and the session drain waits for it, then clears what it left', async () => {
  let revoked = false;
  const drain = createImInboundDrain(() => { if (revoked) throw new Error('revoked'); });
  const t = fakeTransport();
  drain.adoptIm(t.im);
  drain.adoptOrchestrator(t.orchestrator);
  const gate = Promise.withResolvers<void>();
  const seen: boolean[] = [];
  t.im.onMessage(async event => {
    await gate.promise;
    try { event.assertCurrent?.(); seen.push(true); } catch { seen.push(false); }
    t.setActive(true);
  });
  t.im.emit({ text: 'hello' });
  assert.equal(drain.pending(), 1);
  assert.equal(t.orchestrator.turnRunner.hasActiveWork(), true);
  let drained = false;
  const disposing = t.orchestrator.disposeAllSessions().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  assert.equal(t.orchestrator.turnRunner.hasActiveWork(), true);
  gate.resolve();
  await disposing;
  assert.deepEqual(seen, [false]);
  assert.equal(drain.pending(), 0);
  assert.equal(t.disposals(), 2);
  assert.equal(t.orchestrator.turnRunner.hasActiveWork(), false);
});

test('a revoked owner or an old generation makes a parked dispatch stale and refuses a new request without calling the handler', async () => {
  let generation = 1;
  const owned = generation;
  const drain = createImInboundDrain(() => { if (generation !== owned) throw new Error('IM writer changed'); });
  const t = fakeTransport();
  drain.adoptIm(t.im);
  const calls: string[] = [];
  const gate = Promise.withResolvers<void>();
  t.im.onMessage(async event => {
    calls.push(event.text);
    await gate.promise;
    try { event.assertCurrent?.(); calls.push('current'); } catch (error) { calls.push(String(error)); }
  });
  t.im.emit({ text: 'before' });
  generation += 1;
  assert.deepEqual(t.im.emit({ text: 'after' }), [undefined]);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['before', 'Error: IM writer changed']);
  assert.equal(drain.pending(), 0);
});

test('close refuses requests at once and keeps the platform assertCurrent of the event', () => {
  const drain = createImInboundDrain(() => {});
  const t = fakeTransport();
  drain.adoptIm(t.im);
  const platform: string[] = [];
  let captured: Event | undefined;
  t.im.onMessage(event => { captured = event; });
  t.im.emit({ text: 'first', assertCurrent() { platform.push('checked'); } });
  captured!.assertCurrent!();
  assert.deepEqual(platform, ['checked']);
  drain.close();
  assert.throws(() => captured!.assertCurrent!(), /IM_RETIRED/);
  captured = undefined;
  t.im.emit({ text: 'late' });
  assert.equal(captured, undefined);
});

test('card actions are tracked without changing the event, and synchronous handlers are not tracked', async () => {
  const drain = createImInboundDrain(() => {});
  const t = fakeTransport();
  drain.adoptIm(t.im);
  const gate = Promise.withResolvers<void>();
  const events: unknown[] = [];
  t.im.onCardAction(async event => { events.push(event); await gate.promise; });
  t.im.onMessage(() => 'sync');
  const card = { id: 'card-1' };
  t.im.card(card);
  t.im.emit({ text: 'sync' });
  assert.equal(events[0], card);
  assert.equal(drain.pending(), 1);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drain.pending(), 0);
});

test('only the IM factories of a transport family are adopted', () => {
  const drain = createImInboundDrain(() => {});
  const made = fakeTransport().im;
  const factories = adoptInbound(drain, { createBotTelegramIM: () => made, readLabel: () => made });
  const original = made.onMessage;
  assert.equal(factories.readLabel(), made);
  assert.equal(made.onMessage, original);
  factories.createBotTelegramIM();
  assert.notEqual(made.onMessage, original);
});
