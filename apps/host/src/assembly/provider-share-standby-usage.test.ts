import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  ProviderShareScopeChangedError, providerShareGuestPeer, providerShareHostPeer, type RemoteAgentRequest,
} from '@cindy/device-link';
import type { ShareLeaseScope } from '../agent/wave4/providerShareLeaseCore.js';
import { createStandbyReceipts } from '../agent/wave4/providerShareStandbyReceiptCore.js';
import { StandbyUsageRefusedError, type StandbyUsageRow } from '../agent/wave4/providerShareStandbyUsageCore.js';
import { createHostShareLease } from './provider-share-lease.js';
import { createNodeStandbyFileIo } from './provider-share-standby-file-io.js';
import { createHostStandbyReconnect } from './provider-share-standby-reconnect.js';
import { createHostStandbyUsage, type HostStandbyUsageScope } from './provider-share-standby-usage.js';

const generation = randomUUID();

function profile() {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'standby-b12-'));
  return { dir, file: (name: string) => path.join(dir, name), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}


function usageScope(file: string, extra: Partial<HostStandbyUsageScope> = {}) {
  const controller = new AbortController();
  const sent: StandbyUsageRow[] = [];
  const scope: HostStandbyUsageScope = {
    owner: 'account', device: 'worker', endpoint: 'local', signal: controller.signal,
    guard: () => ({ signal: controller.signal, current() {}, check() {} }),
    routes: () => ({ allowsLegacy: () => true, route: () => null }),
    executor: () => 'executor',
    async send(_shareId, row, options) { options.beforeSend(); sent.push(JSON.parse(JSON.stringify(row))); },
    io: createNodeStandbyFileIo(() => file), ...extra,
  };
  return { scope, sent };
}

const identity = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest-pc', sessionId: 'main', generation };
const sample = { model: 'm', turns: 1, inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0.1 };

test('the queue file is written in the desktop shape and survives a restart with the same row and sequence', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    const first = usageScope(file);
    const usage = createHostStandbyUsage(first.scope, () => first.scope);
    await usage.record(identity, [sample]);
    const rows = JSON.parse(fs.readFileSync(file, 'utf8')).entries as Record<string, StandbyUsageRow>;
    const [key, row] = Object.entries(rows)[0];
    assert.equal(key, JSON.stringify(['share', generation, row.day, 'm']));
    assert.deepEqual(Object.keys(row).sort(), ['day', 'executorDeviceId', 'generation', 'guestDeviceId', 'id', 'kind',
      'memberId', 'model', 'providerId', 'sequence', 'sessionId', 'shareId', 'totals'].sort());
    const second = usageScope(file);
    const restarted = createHostStandbyUsage(second.scope, () => second.scope);
    assert.equal(restarted.queued(), 1);
    assert.equal((await restarted.flush()).sent, 1);
    assert.deepEqual(second.sent[0], row);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries[key].sent, 1);
  } finally { p.done(); }
});

test('an account switch retires the old instance: it neither sends nor writes after the new one is live', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    const first = usageScope(file);
    const live = { scope: first.scope as HostStandbyUsageScope | null };
    const usage = createHostStandbyUsage(first.scope, () => live.scope);
    await usage.record(identity, [sample]);
    const before = fs.readFileSync(file, 'utf8');
    live.scope = usageScope(file).scope;
    await assert.rejects(usage.flush(), ProviderShareScopeChangedError);
    await assert.rejects(usage.record(identity, [sample]), ProviderShareScopeChangedError);
    assert.equal(first.sent.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  } finally { p.done(); }
});

test('the usage assembly refuses to start without a login or a port', () => {
  const p = profile();
  try {
    const { scope } = usageScope(p.file('u.json'));
    assert.throws(() => createHostStandbyUsage({ ...scope, owner: '' }, () => scope), /requires a login/);
    assert.throws(() => createHostStandbyUsage({ ...scope, send: undefined as never }, () => scope), /requires a login/);
    assert.throws(() => createHostStandbyUsage({ ...scope, io: undefined as never }, () => scope), /requires a login/);
  } finally { p.done(); }
});

test('only the shared execution assemblies load the standby file core, usage core, receipt core and usage assembly', () => {
  const targets = ['providerShareStandbyFileCore', 'providerShareStandbyUsageCore', 'providerShareStandbyReceiptCore', 'provider-share-standby-usage'];
  const loaders = fs.readdirSync('src', { recursive: true }).map(String).filter(file => file.endsWith('.ts') &&
    !file.endsWith('.test.ts') && !file.startsWith('test-support') && targets.some(name => fs.readFileSync(path.join('src', file), 'utf8').includes(name)));
  assert.deepEqual(loaders.sort(), [
    'agent/wave4/providerShareStandbyMembersCore.ts', 'agent/wave4/providerShareStandbyUsageCore.ts',
    'agent/wave4/providerShareExecutorSourcesCore.ts', 'assembly/provider-share-actions.ts', 'assembly/provider-share-cutover-execution.ts', 'assembly/provider-share-executor-guest.ts',
    'assembly/provider-share-standby-file-io.ts', 'assembly/provider-share-standby-members.ts', 'assembly/provider-share-standby-usage.ts',
  ].map(file => path.normalize(file)).sort());
});

test('a reconnect proactively reports the queued usage and refreshes members once, without waiting for a runtime change', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    const { scope, sent } = usageScope(file);
    const usage = createHostStandbyUsage(scope, () => scope);
    await usage.record(identity, [sample]);
    const events: string[] = [];
    const reconnect = createHostStandbyReconnect({
      members: async () => { events.push('members'); },
      usage: async () => { events.push('usage'); return usage.flush({ fresh: true }); },
      availability: () => { events.push('availability'); },
      halted: () => false,
      warn() {},
    });
    assert.equal(sent.length, 0);
    assert.equal(await reconnect.connected(), true);
    assert.deepEqual(events, ['members', 'usage', 'availability']);
    assert.equal(sent.length, 1);
    assert.equal(usage.queued(), 0);
    reconnect.disconnected();
    await usage.record(identity, [sample]);
    assert.equal(reconnect.ready(), false);
    assert.equal(await reconnect.connected(), true);
    assert.deepEqual(sent.map(row => row.sequence), [1, 2]);
  } finally { p.done(); }
});

test('a permanently bad row does not keep a reconnect from becoming ready once the good row is reported', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    const { scope, sent } = usageScope(file);
    const usage = createHostStandbyUsage(scope, () => scope);
    await usage.record(identity, [sample, { ...sample, model: 'bad' }]);
    const rows = JSON.parse(fs.readFileSync(file, 'utf8')).entries as Record<string, StandbyUsageRow>;
    const badKey = Object.keys(rows).find(item => item.includes('"bad"'))!;
    rows[badKey].sessionId = '';
    fs.writeFileSync(file, JSON.stringify({ entries: rows }));
    const reconnect = createHostStandbyReconnect({
      members: async () => true, usage: () => usage.flush({ fresh: true }), availability() {}, halted: () => false, warn() {},
    });
    assert.equal(await reconnect.connected(), true);
    assert.equal(reconnect.ready(), true);
    assert.deepEqual(sent.map(row => row.model), ['m']);
  } finally { p.done(); }
});

test('a backing-off row keeps the reconnect proof from being ready', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    const { scope } = usageScope(file, { async send(_shareId, row, options) { options.beforeSend(); void row; throw Object.assign(Error('missing'), { statusCode: 404 }); } });
    const usage = createHostStandbyUsage(scope, () => scope);
    await usage.record(identity, [sample]);
    const reconnect = createHostStandbyReconnect({ members: async () => true, usage: () => usage.flush({ fresh: true }), halted: () => false, warn() {} });
    assert.equal(await reconnect.connected(), false);
    assert.equal(await reconnect.refresh(), false);
    assert.equal(reconnect.ready(), false);
  } finally { p.done(); }
});

test('a route view that cannot be read once keeps the reconnect proof not ready, and the next round reports the same row', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    let broken = true;
    const { scope, sent } = usageScope(file, {
      routes: () => ({ allowsLegacy: () => true, route: () => { if (broken) throw Error('changed while reading'); return null; } }),
    });
    const usage = createHostStandbyUsage(scope, () => scope);
    await usage.record(identity, [sample]);
    const reconnect = createHostStandbyReconnect({ members: async () => true, usage: () => usage.flush({ fresh: true }), halted: () => false, warn() {} });
    assert.equal(await reconnect.connected(), false);
    assert.equal(reconnect.ready(), false);
    assert.equal(sent.length, 0);
    broken = false;
    assert.equal(await reconnect.refresh(), true);
    assert.equal(reconnect.ready(), true);
    assert.deepEqual(sent.map(row => [row.model, row.sequence]), [['m', 1]]);
  } finally { p.done(); }
});

type DelegateGrant = Extract<RemoteAgentRequest, { op: 'delegate' }>;

function leaseFixture(device = 'worker', ownerDevice = 'owner-pc') {
  const controller = new AbortController();
  const state = {
    wall: 100_000, mono: 10_000, alive: true, hold: false, enabled: true, revoked: false, allowed: true,
    control: 1, epoch: 'a', fence: 'none' as ReturnType<ShareLeaseScope['fence']>,
  };
  const guard = {
    signal: controller.signal,
    current() { if (!state.alive) throw Error('retired'); },
    check() { if (state.hold) throw Error('hold'); },
  };
  const scope: ShareLeaseScope = {
    owner: 'account', device, signal: controller.signal,
    control: () => ({ enabled: state.enabled, epoch: state.control, revoked: () => state.revoked }),
    provider: () => ({ allowed: state.allowed, epoch: state.epoch }),
    fence: () => state.fence,
    proof: () => null,
    check: async (_subject, gen) => ({ active: true as const, generation: gen, ownerDeviceId: ownerDevice, expiresAt: state.wall + 600_000, proofId: 'proof-1' }),
    running: async () => new Map([['provider', 0]]),
    origin(_peer, _id, _source, admit) { admit(); },
    receive: async (_peer, _id, _source, _policy, admit) => { admit(); },
    suppress(_peer, _id, _source, _group, admit) { admit(); },
    availability: {
      prepare: async () => {},
      accept: async () => {},
      complete: async () => {},
    },
  };
  const lease = createHostShareLease(scope, () => (state.alive ? scope : null), { wall: () => state.wall, mono: () => state.mono });
  const grantAvailability = async (peer: string, sessionId: string, gen: string, ownerOverride = ownerDevice) => {
    const req: DelegateGrant = {
      op: 'delegate', action: 'grant', shareId: 'share', memberId: peer.includes('member-2') ? 'member-2' : 'member',
      guestDeviceId: peer.includes('guest-2') ? 'guest-2' : 'guest-pc', sessionId, providerId: 'provider', model: 'm',
      generation: gen, cleanupEpoch: 1,
    };
    await lease.applyAvailability(ownerOverride, req, { active: true, generation: gen, ownerDeviceId: ownerOverride, expiresAt: state.wall + 600_000 }, guard);
  };
  const grantDirect = async (peer: string, sessionId: string, gen: string) => {
    const req: DelegateGrant = {
      op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'guest-pc',
      sessionId, providerId: 'provider', model: 'm', generation: gen, cleanupEpoch: 1,
    };
    await lease.delegation.delegate(ownerDevice, req, guard);
  };
  return { controller, state, guard, lease, grantAvailability, grantDirect };
}

test('real lease captureReceipt gates new usage recording and rejects non-availability, self, malformed and forged receipts', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    const lf = leaseFixture('worker', 'owner-pc');
    const receipts = createStandbyReceipts('worker', lf.lease);
    const peer = providerShareGuestPeer('share', 'member', 'guest-pc');
    const gen1 = randomUUID();

    assert.equal(receipts.capture(peer, 'main'), null);
    await lf.grantDirect(peer, 'direct-session', gen1);
    assert.equal(receipts.capture(peer, 'direct-session'), null);

    const gen2 = randomUUID();
    await lf.grantAvailability(peer, 'main', gen2);
    assert.equal(receipts.capture(providerShareHostPeer('share', 'owner-pc'), 'main'), null);
    assert.equal(receipts.capture('guest-pc', 'main'), null);
    assert.equal(receipts.capture(peer, ''), null);
    assert.equal(createStandbyReceipts('', lf.lease).capture(peer, 'main'), null);
    assert.equal(createStandbyReceipts('guest-pc', lf.lease).capture(peer, 'main'), null);
    assert.equal(createStandbyReceipts('owner-pc', lf.lease).capture(peer, 'main'), null);
    assert.equal(createStandbyReceipts('worker', {
      captureReceipt: () => () => ({ availability: 'yes' as never, ownerDeviceId: 'owner-pc', generation: gen2 }),
    }).capture(peer, 'main'), null);

    const key = receipts.capture(peer, 'main');
    assert.ok(key);
    assert.equal(receipts.executor(key), 'executor');
    assert.equal(receipts.executor({ ...key }), 'unknown');

    const { scope, sent } = usageScope(file, { executor: receipts.executor });
    const usage = createHostStandbyUsage(scope, () => scope);
    for (const forged of [
      { ...key },
      { ...key, shareId: 'other-share' },
      { ...key, memberId: 'member-2' },
      { ...key, guestDeviceId: 'guest-2' },
      { ...key, sessionId: 'other-session' },
      { ...key, generation: randomUUID() },
    ]) {
      await assert.rejects(usage.record(forged, [sample]), (error: unknown) =>
        error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
    }
    assert.equal(fs.existsSync(file), false);

    await usage.record(key, [sample]);
    assert.equal(usage.queued(), 1);
    assert.equal((await usage.flush()).sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].generation, gen2);
    assert.equal(sent[0].sequence, 1);
  } finally { p.done(); }
});

test('stale receipts, device/member/generation changes reject new recording while already-persisted rows still replay on reconnect', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    const lf = leaseFixture('worker', 'owner-pc');
    const receipts = createStandbyReceipts('worker', lf.lease);
    const otherDeviceReceipts = createStandbyReceipts('worker-2', lf.lease);
    const peer = providerShareGuestPeer('share', 'member', 'guest-pc');
    const otherMemberPeer = providerShareGuestPeer('share', 'member-2', 'guest-pc');
    const gen1 = randomUUID();
    const gen2 = randomUUID();

    await lf.grantAvailability(peer, 'main', gen1);
    const key1 = receipts.capture(peer, 'main')!;
    assert.ok(key1);
    assert.equal(receipts.capture(otherMemberPeer, 'main'), null);
    assert.equal(otherDeviceReceipts.executor(key1), 'unknown');

    let sendFail: Error | null = Object.assign(Error('offline'), { statusCode: 503 });
    const timers: Array<{ delay: number; work: () => void }> = [];
    const { scope, sent } = usageScope(file, {
      executor: receipts.executor,
      async send(_shareId, row, options) {
        options.beforeSend();
        if (sendFail) throw sendFail;
        sent.push(JSON.parse(JSON.stringify(row)));
      },
    });
    const now = () => lf.state.wall;
    const usage = createHostStandbyUsage(scope, () => scope, now);
    const reconnect = createHostStandbyReconnect({
      members: async () => true,
      usage: () => usage.flush({ fresh: true }),
      halted: () => lf.state.hold,
      timers: {
        set(work, delay) {
          const entry = { delay, work };
          timers.push(entry);
          return () => { const idx = timers.indexOf(entry); if (idx >= 0) timers.splice(idx, 1); };
        },
        clear(cancel) { (cancel as () => void)(); },
      },
      warn() {},
    });

    await usage.record(key1, [sample]);
    assert.equal(await reconnect.connected(), false);
    assert.equal(sent.length, 0);
    assert.equal(timers.length, 1);

    await lf.grantAvailability(peer, 'main', gen2);
    const key2 = receipts.capture(peer, 'main')!;
    assert.ok(key2);
    assert.notEqual(key2.generation, key1.generation);

    lf.state.wall += 299_999;
    lf.state.mono += 299_999;
    assert.equal(receipts.executor(key1), 'executor');
    await usage.record(key1, [sample]);

    lf.state.wall += 1;
    lf.state.mono += 1;
    assert.equal(receipts.executor(key1), 'not-executor');
    assert.equal(receipts.executor(key2), 'executor');

    const beforeStaleAttempt = fs.readFileSync(file, 'utf8');
    await assert.rejects(usage.record(key1, [sample]), (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
    assert.equal(fs.readFileSync(file, 'utf8'), beforeStaleAttempt);

    await usage.record(key2, [{ ...sample, model: 'm2' }]);

    const otherDeviceScope = usageScope(file, { device: 'worker-2', executor: otherDeviceReceipts.executor });
    const otherDeviceUsage = createHostStandbyUsage(otherDeviceScope.scope, () => otherDeviceScope.scope, now);
    await assert.rejects(otherDeviceUsage.record(key1, [sample]), (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');

    lf.controller.abort();
    assert.equal(receipts.executor(key2), 'not-executor');
    await assert.rejects(usage.record(key2, [{ ...sample, model: 'm2' }]), (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');

    sendFail = null;
    lf.state.wall += 600_000;
    lf.state.mono += 600_000;
    const retry = timers.shift();
    assert.ok(retry);
    retry.work();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reconnect.ready(), true);
    assert.deepEqual(sent.map(row => [row.generation, row.model, row.sequence, row.totals.turns]), [
      [gen2, 'm2', 1, 1],
      [gen1, 'm', 2, 2],
    ]);
    assert.equal(usage.queued(), 0);
    assert.equal(await reconnect.refresh(), true);
    assert.equal(sent.length, 2);

    const restartedReceipts = createStandbyReceipts('worker', leaseFixture('worker', 'owner-pc').lease);
    const restarted = usageScope(file, { executor: restartedReceipts.executor });
    const restartedUsage = createHostStandbyUsage(restarted.scope, () => restarted.scope, now);
    await assert.rejects(restartedUsage.record(key2, [sample]), (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
  } finally { p.done(); }
});

test('hold and write-ownership handoff stop the old writer cleanly and let the new writer replay persisted pending rows', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    const lfA = leaseFixture('worker', 'owner-pc');
    const receiptsA = createStandbyReceipts('worker', lfA.lease);
    const peer = providerShareGuestPeer('share', 'member', 'guest-pc');
    const genA = randomUUID();
    await lfA.grantAvailability(peer, 'main', genA);
    const keyA = receiptsA.capture(peer, 'main')!;

    let held = false;
    let handoffDuringSend = false;
    const live: { scope: HostStandbyUsageScope | null } = { scope: null };
    const sentA: StandbyUsageRow[] = [];
    const controllerA = new AbortController();
    const scopeA: HostStandbyUsageScope = {
      owner: 'account', device: 'worker', endpoint: 'local', signal: controllerA.signal,
      guard: () => ({
        signal: controllerA.signal,
        current() { if (live.scope !== scopeA) throw new ProviderShareScopeChangedError(); },
        check() { if (held) throw Error('hold'); if (live.scope !== scopeA) throw new ProviderShareScopeChangedError(); },
      }),
      routes: () => ({ allowsLegacy: () => true, route: () => null }),
      executor: receiptsA.executor,
      async send(_shareId, row, options) {
        options.beforeSend();
        sentA.push(JSON.parse(JSON.stringify(row)));
        if (handoffDuringSend) live.scope = scopeB;
      },
      io: createNodeStandbyFileIo(() => file),
    };

    const lfB = leaseFixture('worker', 'owner-pc');
    const receiptsB = createStandbyReceipts('worker', lfB.lease);
    const sentB: StandbyUsageRow[] = [];
    const controllerB = new AbortController();
    const scopeB: HostStandbyUsageScope = {
      owner: 'account', device: 'worker', endpoint: 'local', signal: controllerB.signal,
      guard: () => ({
        signal: controllerB.signal,
        current() { if (live.scope !== scopeB) throw new ProviderShareScopeChangedError(); },
        check() { if (held) throw Error('hold'); if (live.scope !== scopeB) throw new ProviderShareScopeChangedError(); },
      }),
      routes: () => ({ allowsLegacy: () => true, route: () => null }),
      executor: receiptsB.executor,
      async send(_shareId, row, options) {
        options.beforeSend();
        sentB.push(JSON.parse(JSON.stringify(row)));
      },
      io: createNodeStandbyFileIo(() => file),
    };
    live.scope = scopeA;

    const usageA = createHostStandbyUsage(scopeA, () => live.scope);
    const usageB = createHostStandbyUsage(scopeB, () => live.scope);

    held = true;
    await assert.rejects(usageA.record(keyA, [sample]), /hold/);
    assert.equal(fs.existsSync(file), false);
    held = false;

    await usageA.record(keyA, [sample]);
    const persistedBeforeHandoff = fs.readFileSync(file, 'utf8');

    held = true;
    await assert.rejects(usageA.flush(), /hold/);
    assert.equal(sentA.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), persistedBeforeHandoff);
    held = false;

    handoffDuringSend = true;
    await assert.rejects(usageA.flush(), ProviderShareScopeChangedError);
    assert.equal(sentA.length, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), persistedBeforeHandoff);
    await assert.rejects(usageA.record(keyA, [sample]), ProviderShareScopeChangedError);
    await assert.rejects(usageA.flush(), ProviderShareScopeChangedError);
    assert.equal(sentA.length, 1);

    await assert.rejects(usageB.record(keyA, [sample]), (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
    const replay = await usageB.flush();
    assert.deepEqual({ sent: replay.sent, complete: replay.complete }, { sent: 1, complete: true });
    assert.deepEqual(sentB[0], sentA[0]);
    assert.equal(usageB.queued(), 0);

    const genB = randomUUID();
    await lfB.grantAvailability(peer, 'main', genB);
    const keyB = receiptsB.capture(peer, 'main')!;
    await usageB.record(keyB, [{ ...sample, model: 'm-after-handoff' }]);
    assert.equal((await usageB.flush()).sent, 1);
    assert.equal(sentB[1].generation, genB);
    assert.equal(sentB[1].model, 'm-after-handoff');
  } finally { p.done(); }
});

test('a persisted row is blocked during flush only when executor explicitly answers not-executor, while unknown replays and live mutation of receipt fields invalidates new recording', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    let liveReceipt: { availability?: true; ownerDeviceId: string; generation: string } | null = {
      availability: true, ownerDeviceId: 'owner-pc', generation,
    };
    const receipts = createStandbyReceipts('worker', {
      captureReceipt: () => () => liveReceipt,
    });
    const peer = providerShareGuestPeer('share', 'member', 'guest-pc');
    const key = receipts.capture(peer, 'main')!;
    assert.ok(key);

    const rec = usageScope(file, { executor: receipts.executor });
    const usage = createHostStandbyUsage(rec.scope, () => rec.scope);
    await usage.record(key, [sample]);

    for (const mutated of [
      { availability: true as const, ownerDeviceId: 'owner-2', generation },
      { availability: true as const, ownerDeviceId: 'owner-pc', generation: randomUUID() },
      { ownerDeviceId: 'owner-pc', generation },
      null,
    ]) {
      liveReceipt = mutated;
      assert.equal(receipts.executor(key), 'not-executor');
      await assert.rejects(usage.record(key, [sample]), (error: unknown) =>
        error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
    }

    const blocked = usageScope(file, { executor: () => 'not-executor' });
    const blockedUsage = createHostStandbyUsage(blocked.scope, () => blocked.scope);
    const skipped = await blockedUsage.flush();
    assert.deepEqual({ sent: skipped.sent, complete: skipped.complete, reasons: skipped.skipped.map(s => s.reason) },
      { sent: 0, complete: true, reasons: ['not-executor'] });
    assert.equal(blocked.sent.length, 0);

    const replay = usageScope(file, { executor: receipts.executor });
    const replayUsage = createHostStandbyUsage(replay.scope, () => replay.scope);
    const done = await replayUsage.flush();
    assert.deepEqual({ sent: done.sent, complete: done.complete }, { sent: 1, complete: true });
    assert.equal(replay.sent.length, 1);
  } finally { p.done(); }
});

test('queued record with real lease rechecks the same receipt before persisting: allows within grace, refuses after grace expiry or abort', async () => {
  const p = profile();
  try {
    const file = p.file('provider-share-standby-usage.json');
    const lf = leaseFixture('worker', 'owner-pc');
    const receipts = createStandbyReceipts('worker', lf.lease);
    const peer = providerShareGuestPeer('share', 'member', 'guest-pc');
    const gen1 = randomUUID();
    const gen2 = randomUUID();
    await lf.grantAvailability(peer, 'main', gen1);
    const key1 = receipts.capture(peer, 'main')!;
    assert.ok(key1);

    const baseIo = createNodeStandbyFileIo(() => file);
    let gate: (() => Promise<void>) | null = null;
    const io = {
      stamp: () => baseIo.stamp(),
      read: (maxBytes: number) => baseIo.read(maxBytes),
      async write(bytes: Uint8Array, beforePublish: () => void) {
        if (gate) {
          const wait = gate;
          gate = null;
          await wait();
        }
        return baseIo.write(bytes, beforePublish);
      },
    };
    const { scope, sent } = usageScope(file, { executor: receipts.executor, io });
    const usage = createHostStandbyUsage(scope, () => scope, () => lf.state.wall);

    let release1 = () => {};
    gate = () => new Promise<void>(resolve => { release1 = resolve; });
    const w1 = usage.record(key1, [{ ...sample, model: 'm1' }]);
    await new Promise(resolve => setImmediate(resolve));
    const w2 = usage.record(key1, [{ ...sample, model: 'm2-in-grace' }]);
    await new Promise(resolve => setImmediate(resolve));

    await lf.grantAvailability(peer, 'main', gen2);
    const key2 = receipts.capture(peer, 'main')!;
    assert.ok(key2);
    lf.state.wall += 299_000;
    lf.state.mono += 299_000;
    assert.equal(receipts.executor(key1), 'executor');
    release1();
    await w1;
    await w2;

    const afterGraceWrite = JSON.parse(fs.readFileSync(file, 'utf8')).entries as Record<string, StandbyUsageRow>;
    assert.deepEqual(Object.values(afterGraceWrite).map(r => r.model).sort(), ['m1', 'm2-in-grace']);

    let release3 = () => {};
    gate = () => new Promise<void>(resolve => { release3 = resolve; });
    const w3 = usage.record(key2, [{ ...sample, model: 'm3-gen2' }]);
    await new Promise(resolve => setImmediate(resolve));
    const w4 = usage.record(key1, [{ ...sample, model: 'm4-past-grace' }]);
    await new Promise(resolve => setImmediate(resolve));

    lf.state.wall += 1_000;
    lf.state.mono += 1_000;
    assert.equal(receipts.executor(key1), 'not-executor');
    release3();
    await w3;
    await assert.rejects(w4, (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');

    const afterExpiry = JSON.parse(fs.readFileSync(file, 'utf8')).entries as Record<string, StandbyUsageRow>;
    assert.deepEqual(Object.values(afterExpiry).map(r => r.model).sort(), ['m1', 'm2-in-grace', 'm3-gen2']);

    let release5 = () => {};
    gate = () => new Promise<void>(resolve => { release5 = resolve; });
    const w5 = usage.record(key2, [{ ...sample, model: 'm5-before-abort' }]);
    await new Promise(resolve => setImmediate(resolve));
    const w6 = usage.record(key2, [{ ...sample, model: 'm6-after-abort' }]);
    await new Promise(resolve => setImmediate(resolve));

    lf.controller.abort();
    assert.equal(receipts.executor(key2), 'not-executor');
    release5();
    await assert.rejects(w5, (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
    await assert.rejects(w6, (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');

    const afterAbort = JSON.parse(fs.readFileSync(file, 'utf8')).entries as Record<string, StandbyUsageRow>;
    assert.deepEqual(Object.values(afterAbort).map(r => r.model).sort(), ['m1', 'm2-in-grace', 'm3-gen2']);

    const badShare = 'bad share';
    const badKey = JSON.stringify([badShare, gen2, Object.values(afterAbort)[0].day, 'bad-peer']);
    const badRow: StandbyUsageRow = {
      ...Object.values(afterAbort)[0], shareId: badShare, model: 'bad-peer', sequence: 1,
    };
    delete badRow.sent;
    fs.writeFileSync(file, JSON.stringify({ entries: { [badKey]: badRow, ...afterAbort } }));

    const result = await usage.flush();
    assert.deepEqual({ sent: result.sent, failed: result.failed, complete: result.complete }, { sent: 3, failed: 0, complete: true });
    assert.deepEqual(result.skipped, [{ key: badKey, reason: 'invalid-row' }]);
    assert.deepEqual(sent.map(r => r.model).sort(), ['m1', 'm2-in-grace', 'm3-gen2']);
    const finalEntries = JSON.parse(fs.readFileSync(file, 'utf8')).entries as Record<string, StandbyUsageRow>;
    assert.deepEqual(finalEntries[badKey], badRow);
  } finally { p.done(); }
});
