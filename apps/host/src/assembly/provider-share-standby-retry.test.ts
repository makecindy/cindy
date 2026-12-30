import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { ProviderShareOwned } from '@cindy/device-link';
import { createProviderShareAvailabilityGate } from '../agent/wave4/providerShareAvailabilityGateCore.js';
import { createProviderShareAvailabilitySync } from '../agent/wave4/providerShareAvailabilitySyncCore.js';
import type { StandbyUsageRow } from '../agent/wave4/providerShareStandbyUsageCore.js';
import { createNodeStandbyFileIo } from './provider-share-standby-file-io.js';
import { createHostStandbyReconnect } from './provider-share-standby-reconnect.js';
import { createHostStandbyUsage } from './provider-share-standby-usage.js';

const NOW = new Date(2026, 11, 23, 12).getTime();
const generation = randomUUID();
const identity = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest-pc', sessionId: 'main', generation };
const sample = (model: string) => ({ model, turns: 1, inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0.1 });
const tick = () => new Promise(resolve => setImmediate(resolve));

const owned = (shareId: string): ProviderShareOwned => ({
  shareId, providerId: 'group-1', providerLabel: 'Group', hostDeviceId: 'worker', createdAt: '2026-12-01T00:00:00.000Z', requests: [],
  members: [{ memberId: 'member', joinedAt: '2026-12-02T00:00:00.000Z', status: 'active' }] as ProviderShareOwned['members'],
});

function harness(options: { g1Open?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'standby-retry-'));
  const file = path.join(dir, 'provider-share-standby-usage.json');
  const controller = new AbortController();
  const state = { now: NOW, routeError: false, hold: false, membersResult: undefined as unknown, sendError: null as unknown, held: [] as (() => void)[], holdMembers: false };
  const sent: StandbyUsageRow[] = [];
  const timers: { id: number; work: () => void; ms: number }[] = [];
  const delays: number[] = [];
  let next = 0;
  const read = () => { if (state.routeError) throw Error('changed while reading'); };
  const view = { allowsLegacy: () => { read(); return true; }, route: () => { read(); return null; } };
  const scope = {
    owner: 'account', device: 'worker', endpoint: 'local', signal: controller.signal,
    guard: () => ({ signal: controller.signal, current() {}, check() { if (state.hold) throw Error('hold'); } }),
    routes: () => view, executor: () => 'executor' as const,
    async send(_shareId: string, row: StandbyUsageRow, send: { beforeSend(): void }) {
      send.beforeSend();
      if (state.sendError) throw state.sendError;
      sent.push(JSON.parse(JSON.stringify(row)));
    },
    io: createNodeStandbyFileIo(() => file),
  };
  const usage = createHostStandbyUsage(scope, () => scope, () => state.now);
  const calls = { publish: 0, flush: 0, import: 0 };
  const open = { listSource: () => 'legacy' as const, executorProof: () => 'legacy' as const };
  const gate = createProviderShareAvailabilityGate({ routes: () => view, ...(options.g1Open ? open : {}) });
  const sync = createProviderShareAvailabilitySync({
    shares: () => [owned('share')], deviceId: () => 'worker', agentNet: gate,
    publish: async () => { calls.publish += 1; },
    usage: { flush: async () => { calls.flush += 1; await usage.flush(); }, import: async () => { calls.import += 1; } },
    resetPublishBackoff: () => {}, resetUsageBackoff: () => {}, warn: () => {},
    timers: { setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {} },
  });
  sync.start();
  const reconnect = createHostStandbyReconnect({
    async members() {
      if (state.holdMembers) await new Promise<void>(resolve => state.held.push(resolve));
      return state.membersResult;
    },
    usage: () => usage.flush({ fresh: true }),
    availability: () => sync.queue({ publish: true, usage: true }),
    halted: () => state.hold,
    timers: {
      set(work, ms) { next += 1; timers.push({ id: next, work, ms }); delays.push(ms); return next; },
      clear(handle) { const at = timers.findIndex(item => item.id === handle); if (at >= 0) timers.splice(at, 1); },
    },
    warn() {},
  });
  const fire = async () => { timers.shift()?.work(); await tick(); await tick(); };
  const done = () => { sync.stop(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { state, sent, timers, delays, usage, gate, sync, calls, reconnect, fire, done };
}

test('with G1 closed a route view that cannot be read yet is retried as a whole refresh and nothing is published or imported', async () => {
  const h = harness();
  try {
    await h.usage.record(identity, [sample('a'), sample('b')]);
    h.state.routeError = true;
    assert.equal(await h.reconnect.connected(), false);
    await h.sync.idle();
    assert.deepEqual({ ready: h.reconnect.ready(), sent: h.sent.length, delays: h.delays }, { ready: false, sent: 0, delays: [1000] });
    h.state.routeError = false;
    await h.fire();
    await h.sync.idle();
    assert.equal(h.reconnect.ready(), true);
    assert.deepEqual(h.sent.map(row => [row.model, row.sequence]), [['a', 1], ['b', 1]]);
    assert.deepEqual({ gate: h.gate.complete(), calls: h.calls, unsupported: h.sync.unsupported() }, { gate: false, calls: { publish: 0, flush: 0, import: 0 }, unsupported: ['share'] });
    assert.equal(h.timers.length, 0);
  } finally { h.done(); }
});

test('a backing-off row waits at least its own backoff, and rows beyond one batch continue after a short step without resending', async () => {
  const h = harness();
  try {
    await h.usage.record(identity, [sample('a')]);
    h.state.sendError = Object.assign(Error('missing'), { statusCode: 404 });
    assert.equal(await h.reconnect.connected(), false);
    assert.ok(h.delays[0] >= 1000);
    const hinted = h.delays[0];
    h.state.sendError = null;
    await h.fire();
    assert.equal(h.reconnect.ready(), false);
    h.state.now += hinted + 1;
    await h.reconnect.refresh();
    assert.equal(h.reconnect.ready(), true);
    assert.deepEqual(h.sent.map(row => row.model), ['a']);
  } finally { h.done(); }
  const many = harness();
  try {
    for (let i = 0; i < 130; i++) await many.usage.record({ ...identity, shareId: `s${i}` }, [sample('m')]);
    assert.equal(await many.reconnect.connected(), false);
    assert.deepEqual({ sent: many.sent.length, delays: many.delays }, { sent: 100, delays: [100] });
    await many.fire();
    assert.equal(many.reconnect.ready(), true);
    assert.equal(many.sent.length, 130);
    assert.equal(new Set(many.sent.map(row => row.shareId)).size, 130);
    assert.equal(many.timers.length, 0);
  } finally { many.done(); }
});

test('a slow round from the old link and a fast round from the new link cross without a duplicate send, a stale proof or a stale retry', async () => {
  const h = harness();
  try {
    await h.usage.record(identity, [sample('a')]);
    Object.assign(h.state, { holdMembers: true, membersResult: false });
    const slow = h.reconnect.connected();
    await tick();
    Object.assign(h.state, { holdMembers: false, membersResult: undefined });
    assert.equal(await h.reconnect.connected(), true);
    assert.deepEqual(h.sent.map(row => row.sequence), [1]);
    h.state.held.forEach(release => release());
    assert.equal(await slow, false);
    await tick();
    assert.deepEqual({ ready: h.reconnect.ready(), timers: h.timers.length, sent: h.sent.length }, { ready: true, timers: 0, sent: 1 });
    h.reconnect.disconnected();
    assert.deepEqual({ ready: h.reconnect.ready(), timers: h.timers.length }, { ready: false, timers: 0 });
  } finally { h.done(); }
});

test('a hold stops the retry at once; after it lifts a normal refresh recovers and sends each row once', async () => {
  const h = harness();
  try {
    await h.usage.record(identity, [sample('a')]);
    h.state.membersResult = false;
    await h.reconnect.connected();
    h.state.hold = true;
    await h.fire();
    assert.deepEqual({ timers: h.timers.length, sent: h.sent.length, ready: h.reconnect.ready() }, { timers: 0, sent: 1, ready: false });
    Object.assign(h.state, { hold: false, membersResult: undefined });
    assert.equal(await h.reconnect.refresh(), true);
    assert.deepEqual(h.sent.map(row => row.sequence), [1]);
  } finally { h.done(); }
});

test('with G1 open (test evidence only) the kick runs the real sync after the reconnect flush and sends nothing twice', async () => {
  const h = harness({ g1Open: true });
  try {
    await h.usage.record(identity, [sample('a'), sample('b')]);
    assert.equal(await h.reconnect.connected(), true);
    await h.sync.idle();
    assert.deepEqual({ gate: h.gate.complete(), publish: h.calls.publish, flush: h.calls.flush, sent: h.sent.length }, { gate: true, publish: 1, flush: 1, sent: 2 });
    assert.deepEqual(h.sent.map(row => row.model), ['a', 'b']);
  } finally { h.done(); }
});
