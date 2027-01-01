import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProviderShareScopeChangedError } from '@cindy/device-link';
import type { StandbyFileIo } from './providerShareStandbyFileCore.js';
import {
  createStandbyUsageCore, createStandbyUsageStore, standbyUsageKey, StandbyUsageRefusedError,
  type StandbyExecutorEvidence, type StandbyUsageIdentity, type StandbyUsageRow, type StandbyUsageSample, type StandbyUsageScope,
} from './providerShareStandbyUsageCore.js';

const identity: StandbyUsageIdentity = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest-pc', sessionId: 'main', generation: 'g1' };
const sample = (model = 'm1', extra: Partial<StandbyUsageSample> = {}): StandbyUsageSample =>
  ({ model, turns: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheCreateTokens: 1, sdkCostUsd: 0.25, ...extra });
const NOW = new Date(2026, 11, 23, 12).getTime();
const DAY = '2026-12-23';
const key = (model = 'm1', shareId = 'share', generation = 'g1') => standbyUsageKey({ shareId, generation }, DAY, model);

function memory(initial: string | Buffer | null = null) {
  let bytes: Buffer | null = initial === null ? null : Buffer.from(initial);
  let revision = 0;
  const hooks = { afterWrite: () => {}, write: async () => {}, beforePublish: () => {} };
  const io: StandbyFileIo = {
    stamp: () => bytes === null ? null : `${revision}:${bytes.length}`,
    read: () => bytes === null ? null : new Uint8Array(bytes),
    async write(next, before) { await hooks.write(); hooks.beforePublish(); before(); bytes = Buffer.from(next); revision += 1; hooks.afterWrite(); },
  };
  return {
    io, hooks,
    text: () => bytes === null ? null : bytes.toString(),
    rows: () => (JSON.parse(bytes!.toString()) as { entries: Record<string, StandbyUsageRow> }).entries,
    outside(text: string) { bytes = Buffer.from(text); revision += 1; },
  };
}

function fixture(initial: string | null = null) {
  const disk = memory(initial);
  const controller = new AbortController();
  const state = {
    now: NOW, active: true, hold: false, legacy: true, agentNet: new Set<string>(), routes: true as boolean,
    evidence: (): StandbyExecutorEvidence => 'executor', sends: [] as { shareId: string; row: StandbyUsageRow }[],
    send: async (_shareId: string, _row: StandbyUsageRow) => {}, beforeSend: () => {}, evidenceCalls: [] as string[],
    probe: () => {},
  };
  const guard = {
    signal: controller.signal,
    current() { if (!state.active) throw new ProviderShareScopeChangedError(); },
    check() { if (state.hold) throw Error('hold'); },
  };
  const scope: StandbyUsageScope = {
    owner: 'account', device: 'worker', endpoint: 'local', signal: controller.signal,
    guard: () => guard,
    routes: () => state.routes ? {
      allowsLegacy: () => state.legacy,
      route: (shareId: string) => state.agentNet.has(shareId) ? { gated: 'route' } : null,
    } : null,
    executor: id => { state.evidenceCalls.push(id.sessionId); return state.evidence(); },
    async send(shareId, row, options) {
      state.probe();
      options.beforeSend();
      state.beforeSend();
      await state.send(shareId, row);
      state.sends.push({ shareId, row: JSON.parse(JSON.stringify(row)) });
    },
  };
  const current = { scope: scope as StandbyUsageScope | null };
  const core = createStandbyUsageCore(scope, () => current.scope, createStandbyUsageStore(disk.io), () => state.now);
  return { disk, state, scope, current, core, guard };
}

test('records one cumulative row per share generation day and model in the original file shape', async () => {
  const { disk, core, state } = fixture();
  await core.record(identity, [sample()]);
  await core.record(identity, [sample('m1', { turns: 2, inputTokens: 5 }), sample('m2')]);
  const rows = disk.rows();
  assert.deepEqual(Object.keys(rows), [key('m1'), key('m2')]);
  assert.deepEqual(rows[key('m1')], { ...identity, day: DAY, model: 'm1', sequence: 2, id: '', kind: '', providerId: '', executorDeviceId: '',
    totals: { turns: 3, inputTokens: 15, outputTokens: 10, cacheReadTokens: 4, cacheCreateTokens: 2, sdkCostUsd: 0.5 } });
  assert.equal(rows[key('m2')].sequence, 1);
  assert.equal(core.queued(), 2);
  assert.equal(state.sends.length, 0);
});

test('a flush sends each queued row once, confirms it, and sends nothing when the queue is clean', async () => {
  const { disk, core, state } = fixture();
  await core.record(identity, [sample(), sample('m2')]);
  const result = await core.flush();
  assert.deepEqual({ sent: result.sent, failed: result.failed, skipped: result.skipped, complete: result.complete }, { sent: 2, failed: 0, skipped: [], complete: true });
  assert.deepEqual(state.sends.map(item => item.row.model), ['m1', 'm2']);
  assert.deepEqual(Object.values(disk.rows()).map(row => row.sent), [1, 1]);
  assert.equal((await core.flush()).sent, 0);
  assert.equal(state.sends.length, 2);
  assert.equal(core.queued(), 0);
});

test('a row that grows after confirmation is sent again with its newer sequence only', async () => {
  const { disk, core, state } = fixture();
  await core.record(identity, [sample()]);
  await core.flush();
  await core.record(identity, [sample()]);
  assert.equal(disk.rows()[key()].sent, 1);
  await core.flush();
  assert.deepEqual(state.sends.map(item => [item.row.sequence, item.row.totals.turns]), [[1, 1], [2, 2]]);
  assert.equal(disk.rows()[key()].sent, 2);
});

test('a row recorded while its earlier sequence is in flight is not confirmed away', async () => {
  const { disk, core, state } = fixture();
  await core.record(identity, [sample()]);
  state.send = async () => { await core.record(identity, [sample()]); };
  await core.flush();
  assert.deepEqual({ sequence: disk.rows()[key()].sequence, sent: disk.rows()[key()].sent }, { sequence: 2, sent: 1 });
  state.send = async () => {};
  await core.flush();
  assert.deepEqual(state.sends.map(item => item.row.sequence), [1, 2]);
});

test('sent but unconfirmed rows are re-reported byte for byte, never recounted', async () => {
  const { disk, core, state, current, scope } = fixture();
  await core.record(identity, [sample()]);
  state.send = async () => { current.scope = null; };
  await assert.rejects(core.flush(), ProviderShareScopeChangedError);
  assert.equal(disk.rows()[key()].sent, undefined);
  const first = state.sends[0].row;
  current.scope = scope;
  state.send = async () => {};
  await core.flush();
  assert.deepEqual(state.sends[1].row, first);
  assert.equal(state.sends[1].row.sequence, 1);
  assert.equal(disk.rows()[key()].sent, 1);
});

test('local day and clock changes do not touch the stored sequence of a past day', async () => {
  const { disk, core, state } = fixture();
  await core.record(identity, [sample()]);
  state.now = NOW + 86_400_000;
  await core.record(identity, [sample()]);
  assert.equal(Object.keys(disk.rows()).length, 2);
  assert.equal(disk.rows()[key()].sequence, 1);
});

test('rows older than the retention window are dropped when recording', async () => {
  const old = { ...identity, day: '2025-01-01', model: 'old', sequence: 1, id: '', kind: '', providerId: '', executorDeviceId: '',
    totals: { turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheCreateTokens: 1, sdkCostUsd: 1 } };
  const { disk, core } = fixture(JSON.stringify({ entries: { [standbyUsageKey(identity, '2025-01-01', 'old')]: old }, extra: 1 }));
  await core.record(identity, [sample()]);
  assert.deepEqual(Object.keys(disk.rows()), [key()]);
  assert.equal(JSON.parse(disk.text()!).extra, 1);
});

test('recording refuses a machine that is not the executor and malformed identities or samples', async () => {
  const { disk, core, state } = fixture();
  for (const evidence of ['not-executor', 'unknown'] as const) {
    state.evidence = () => evidence;
    await assert.rejects(core.record(identity, [sample()]), (error: unknown) => error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
  }
  state.evidence = () => 'executor';
  for (const bad of [{ ...identity, guestDeviceId: 'worker' }, { ...identity, memberId: '' }, { ...identity, sessionId: ' x' },
    { ...identity, generation: '' }] as StandbyUsageIdentity[]) {
    await assert.rejects(core.record(bad, [sample()]), (error: unknown) => error instanceof StandbyUsageRefusedError);
  }
  for (const bad of [sample('', {}), sample('m', { turns: -1 }), sample('m', { sdkCostUsd: Number.NaN }), sample('m', { inputTokens: Infinity })]) {
    await assert.rejects(core.record(identity, [sample(), bad]), (error: unknown) => error instanceof StandbyUsageRefusedError && error.reason === 'sample');
  }
  assert.equal(disk.text(), null);
});

test('recording needs write authority and a live scope', async () => {
  const { disk, core, state, current } = fixture();
  state.hold = true;
  await assert.rejects(core.record(identity, [sample()]), /hold/);
  state.hold = false;
  current.scope = null;
  await assert.rejects(core.record(identity, [sample()]), ProviderShareScopeChangedError);
  assert.equal(disk.text(), null);
});

async function seeded(mutate: (row: StandbyUsageRow) => void | StandbyUsageRow | { key: string; row: StandbyUsageRow }) {
  const f = fixture();
  await f.core.record(identity, [sample()]);
  const rows = f.disk.rows();
  const original = rows[key()];
  const next = mutate(original);
  if (next && 'key' in next) { delete rows[key()]; rows[next.key] = next.row; }
  else if (next) rows[key()] = next as StandbyUsageRow;
  f.disk.outside(JSON.stringify({ entries: rows }));
  return f;
}

const tampers: [string, (row: StandbyUsageRow) => void][] = [
  ['share differs from key', row => { row.shareId = 'other'; }],
  ['generation differs from key', row => { row.generation = 'g2'; }],
  ['day differs from key', row => { row.day = '2026-12-22'; }],
  ['model differs from key', row => { row.model = 'm9'; }],
  ['member empty', row => { row.memberId = ''; }],
  ['guest is this machine', row => { row.guestDeviceId = 'worker'; }],
  ['session empty', row => { row.sessionId = ''; }],
  ['session not a string', row => { (row as unknown as Record<string, unknown>).sessionId = 7; }],
  ['sequence zero', row => { row.sequence = 0; }],
  ['sent beyond sequence', row => { row.sent = 5; }],
  ['sent negative', row => { row.sent = -1; }],
  ['token count fractional', row => { row.totals.inputTokens = 1.5; }],
  ['turns fractional', row => { row.totals.turns = 0.5; }],
];

for (const [name, mutate] of tampers) {
  test(`a queue row with ${name} is never sent and stays on disk`, async () => {
    const { disk, core, state } = await seeded(mutate);
    const before = disk.text();
    const result = await core.flush();
    assert.equal(result.sent, 0);
    assert.equal(state.sends.length, 0);
    assert.equal(result.skipped.length, 1);
    assert.equal(disk.text(), before);
  });
}

test('a row dated in the future or beyond retention is invalid but a row from yesterday is fine', async () => {
  for (const [day, expected] of [['2027-01-03', 0], ['2024-01-01', 0], ['2026-12-22', 1], ['2026-02-30', 0], ['26-12-22', 0]] as const) {
    const f = fixture();
    const row: StandbyUsageRow = { ...identity, day, model: 'm1', sequence: 1, id: '', kind: '', providerId: '', executorDeviceId: '',
      totals: { turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 } };
    f.disk.outside(JSON.stringify({ entries: { [standbyUsageKey(identity, day, 'm1')]: row } }));
    assert.equal((await f.core.flush()).sent, expected, day);
  }
});

test('negative counters make the whole queue unreadable: nothing is sent and the file is kept', async () => {
  const f = await seeded(row => { row.totals.outputTokens = -3; });
  const before = f.disk.text();
  await assert.rejects(f.core.flush(), /unreadable/);
  await assert.rejects(f.core.record(identity, [sample()]), /unreadable/);
  assert.equal(f.state.sends.length, 0);
  assert.equal(f.disk.text(), before);
});

for (const [name, content] of [['zero bytes', ''], ['sequence fractional', JSON.stringify({ entries: { k: { sequence: 1.5, totals: { turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheCreateTokens: 1, sdkCostUsd: 1 } } } })], ['invalid json', '{"entries"'], ['entries missing', '{}'], ['entries null', '{"entries":null}'], ['entries array', '{"entries":[]}']] as const) {
  test(`an unreadable queue (${name}) neither sends, records nor gets overwritten`, async () => {
    const f = fixture(content);
    await assert.rejects(f.core.flush(), /unreadable/);
    await assert.rejects(f.core.record(identity, [sample()]), /unreadable/);
    assert.throws(() => f.core.queued(), /unreadable/);
    assert.equal(f.disk.text(), content);
    assert.equal(f.state.sends.length, 0);
  });
}

test('only an explicit not-executor answer blocks a report; unknown, a missing port or a failing port do not', async () => {
  const f = fixture();
  await f.core.record(identity, [sample()]);
  f.state.evidence = () => 'not-executor';
  const blocked = await f.core.flush();
  assert.deepEqual({ sent: blocked.sent, skipped: blocked.skipped.map(item => item.reason), complete: blocked.complete }, { sent: 0, skipped: ['not-executor'], complete: true });
  assert.equal(f.state.sends.length, 0);
  assert.equal(f.core.queued(), 1);
  for (const evidence of [() => 'unknown', () => { throw Error('ledger'); }] as (() => StandbyExecutorEvidence)[]) {
    f.state.evidence = evidence;
    await f.core.flush();
    assert.equal(f.state.sends.length, 1);
    const rows = f.disk.rows();
    rows[key()].sent = undefined;
    f.disk.outside(JSON.stringify({ entries: rows }));
    f.state.sends.length = 0;
  }
  const without = fixture();
  await without.core.record(identity, [sample()]);
  delete (without.scope as { executor?: unknown }).executor;
  assert.equal((await without.core.flush()).sent, 1);
});

test('after a restart with no in-memory evidence, a row in the old desktop shape is sent unchanged', async () => {
  const legacyRow = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest-pc', sessionId: 'main', generation: 'g1',
    day: DAY, model: 'm1', totals: { turns: 3, inputTokens: 30, outputTokens: 15, cacheReadTokens: 6, cacheCreateTokens: 3, sdkCostUsd: 0.75 },
    sequence: 4, id: '', kind: '', providerId: '', executorDeviceId: '' };
  const f = fixture(JSON.stringify({ entries: { [key()]: legacyRow } }));
  f.state.evidence = () => 'unknown';
  const result = await f.core.flush();
  assert.equal(result.sent, 1);
  assert.deepEqual(f.state.sends[0].row, legacyRow);
  assert.equal(f.disk.rows()[key()].sent, 4);
});

test('recording needs the executor answer on the spot; unknown, a missing port and a throwing port are all refused', async () => {
  const f = fixture();
  for (const evidence of [() => 'unknown', () => 'not-executor'] as (() => StandbyExecutorEvidence)[]) {
    f.state.evidence = evidence;
    await assert.rejects(f.core.record(identity, [sample()]), (error: unknown) => error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
  }
  f.state.evidence = () => { throw Error('ledger'); };
  await assert.rejects(f.core.record(identity, [sample()]), StandbyUsageRefusedError);
  delete (f.scope as { executor?: unknown }).executor;
  await assert.rejects(f.core.record(identity, [sample()]), StandbyUsageRefusedError);
  assert.equal(f.disk.text(), null);
});

test('with unknown evidence the Agent-Net, write-authority and scope checks each still stop the report', async () => {
  const f = fixture();
  await f.core.record(identity, [sample()]);
  f.state.evidence = () => 'unknown';
  f.state.agentNet.add('share');
  assert.deepEqual((await f.core.flush()).skipped.map(item => item.reason), ['agent-net']);
  f.state.agentNet.clear();
  f.state.hold = true;
  await assert.rejects(f.core.flush(), /hold/);
  f.state.hold = false;
  f.current.scope = null;
  await assert.rejects(f.core.flush(), ProviderShareScopeChangedError);
  assert.equal(f.state.sends.length, 0);
  f.current.scope = f.scope;
  assert.equal((await f.core.flush()).sent, 1);
});

test('a bad row never blocks completeness; a good row beside it is sent and the round is complete', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a'), sample('b')]);
  await f.core.record({ ...identity, shareId: 'net' }, [sample('c')]);
  f.state.agentNet.add('net');
  const rows = f.disk.rows();
  rows[key('a')].sessionId = '';
  f.disk.outside(JSON.stringify({ entries: rows }));
  const result = await f.core.flush();
  assert.deepEqual(f.state.sends.map(item => item.row.model), ['b']);
  assert.deepEqual(result.skipped.map(item => item.reason).sort(), ['agent-net', 'invalid-row']);
  assert.equal(result.complete, true);
});

test('rows backing off, or beyond this batch, keep the round incomplete until they are handled', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a'), sample('b')]);
  f.state.send = async (_id, row) => { if (row.model === 'a') throw Object.assign(Error('missing'), { statusCode: 404 }); };
  let result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, failed: result.failed, complete: result.complete }, { sent: 1, failed: 1, complete: false });
  f.state.send = async () => {};
  result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, reasons: result.skipped.map(item => item.reason), complete: result.complete }, { sent: 0, reasons: ['backoff'], complete: false });
  f.state.now += 61_000;
  result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, complete: result.complete }, { sent: 1, complete: true });
});

test('more than one hundred queued rows are never complete before the last batch', async () => {
  const f = fixture();
  for (let i = 0; i < 130; i++) await f.core.record({ ...identity, shareId: `s${i}` }, [sample()]);
  let result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, deferred: result.deferred, complete: result.complete }, { sent: 100, deferred: 30, complete: false });
  result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, deferred: result.deferred, complete: result.complete }, { sent: 30, deferred: 0, complete: true });
});

test('a share is only reported when the old route is allowed and it has no Agent-Net evidence', async () => {
  const f = fixture();
  await f.core.record(identity, [sample()]);
  await f.core.record({ ...identity, shareId: 'net' }, [sample()]);
  f.state.agentNet.add('net');
  let result = await f.core.flush();
  assert.deepEqual(f.state.sends.map(item => item.shareId), ['share']);
  assert.deepEqual(result.skipped.map(item => item.reason), ['agent-net']);
  f.state.legacy = false;
  await f.core.record(identity, [sample()]);
  result = await f.core.flush();
  assert.deepEqual({ legacy: result.legacy, complete: result.complete }, { legacy: false, complete: true });
  assert.equal(f.state.sends.length, 1);
  f.state.legacy = true;
  f.state.routes = false;
  result = await f.core.flush();
  assert.deepEqual({ legacy: result.legacy, complete: result.complete }, { legacy: false, complete: false });
  assert.equal(f.state.sends.length, 1);
});

test('a route view that cannot be read right now sends nothing, is never complete, and recovers on the next pass', async () => {
  const f = fixture();
  await f.core.record(identity, [sample()]);
  let broken: 'routes' | 'gate' | 'none' = 'routes';
  f.scope.routes = () => ({
    allowsLegacy: () => { if (broken === 'gate') throw Error('changed while reading'); return true; },
    route: () => { if (broken === 'routes') throw Error('changed while reading'); return null; },
  });
  let result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, complete: result.complete, legacy: result.legacy, skipped: result.skipped.map(item => item.reason) },
    { sent: 0, complete: false, legacy: true, skipped: ['route-unknown'] });
  broken = 'gate';
  result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, complete: result.complete, legacy: result.legacy }, { sent: 0, complete: false, legacy: false });
  f.scope.routes = () => null;
  result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, complete: result.complete }, { sent: 0, complete: false });
  assert.equal(f.state.sends.length, 0);
  broken = 'none';
  f.scope.routes = () => ({ allowsLegacy: () => true, route: () => null });
  result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, complete: result.complete, skipped: result.skipped }, { sent: 1, complete: true, skipped: [] });
  assert.equal(f.core.queued(), 0);
});

test('a route view that fails only at the pre-send check keeps the row queued and the round incomplete', async () => {
  const f = fixture();
  await f.core.record(identity, [sample()]);
  let reads = 0;
  f.scope.routes = () => ({ allowsLegacy: () => true, route: () => { reads += 1; if (reads === 3) throw Error('changed while reading'); return null; } });
  let result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, complete: result.complete, skipped: result.skipped.map(item => item.reason) }, { sent: 0, complete: false, skipped: ['route-unknown'] });
  assert.equal(f.core.queued(), 1);
  result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, complete: result.complete }, { sent: 1, complete: true });
});

test('batch planning asks about the route once per share, while every send still checks its own row afresh', async () => {
  const f = fixture();
  for (let i = 0; i < 200; i++) await f.core.record(identity, [sample(`m${i}`)]);
  for (let i = 0; i < 50; i++) await f.core.record({ ...identity, shareId: 'other' }, [sample(`n${i}`)]);
  let reads = 0;
  f.scope.routes = () => ({ allowsLegacy: () => true, route: () => { reads += 1; return null; } });
  let atFirstSend = -1;
  f.state.probe = () => { if (atFirstSend < 0) atFirstSend = reads; };
  const result = await f.core.flush();
  assert.equal(result.sent, 100);
  assert.equal(atFirstSend, 2 + 1);
  assert.equal(reads, 2 + 2 * 100);
});

test('late usage after the delegation is revoked or expired is still settled and never restores execution', async () => {
  const f = fixture();
  const authority: string[] = [];
  const keys = Object.keys(f.scope).sort();
  assert.deepEqual(keys, ['device', 'endpoint', 'executor', 'guard', 'owner', 'routes', 'send', 'signal']);
  await f.core.record(identity, [sample()]);
  f.state.now = NOW + 5 * 3_600_000;
  f.state.evidence = () => { authority.push('revoked-or-expired-but-executed-here'); return 'executor'; };
  const result = await f.core.flush();
  assert.equal(result.sent, 1);
  assert.ok(authority.length >= 1 && authority.every(item => item === 'revoked-or-expired-but-executed-here'));
});

test('hold or lost write authority before a send stops the batch and leaves the remaining rows unsent and unconfirmed', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a'), sample('b'), sample('c')]);
  let sends = 0;
  f.state.send = async () => { sends += 1; if (sends === 1) f.state.hold = true; };
  await assert.rejects(f.core.flush(), /hold/);
  assert.deepEqual(f.state.sends.map(item => item.row.model), ['a']);
  assert.deepEqual(Object.values(f.disk.rows()).map(row => row.sent), [undefined, undefined, undefined]);
  f.state.hold = false;
  await f.core.flush();
  assert.deepEqual(f.state.sends.map(item => item.row.model).sort(), ['a', 'a', 'b', 'c']);
  assert.deepEqual(Object.values(f.disk.rows()).map(row => row.sent), [1, 1, 1]);
});

test('a generation or account change between rows stops at once without sending or confirming the rest', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a'), sample('b'), sample('c')]);
  let sends = 0;
  f.state.send = async () => { sends += 1; };
  f.state.probe = () => { if (sends === 1) f.current.scope = null; };
  await assert.rejects(f.core.flush(), ProviderShareScopeChangedError);
  assert.deepEqual(f.state.sends.map(item => item.row.model), ['a']);
  assert.deepEqual(Object.values(f.disk.rows()).map(row => row.sent), [1, undefined, undefined]);
});

test('losing write authority during the confirmation write skips that write and everything after it', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a'), sample('b')]);
  f.state.send = async () => { f.state.hold = true; };
  await assert.rejects(f.core.flush(), /hold/);
  assert.deepEqual(Object.values(f.disk.rows()).map(row => row.sent), [undefined, undefined]);
  assert.deepEqual(f.state.sends.map(item => item.row.model), ['a']);
});

test('a scope retired right after a confirmation stops before the next row is even examined', async () => {
  const f = fixture();
  for (const [session, model] of [['sa', 'a'], ['sb', 'b'], ['sc', 'c']]) await f.core.record({ ...identity, sessionId: session }, [sample(model)]);
  f.state.evidenceCalls.length = 0;
  f.disk.hooks.afterWrite = () => { f.current.scope = null; };
  await assert.rejects(f.core.flush(), ProviderShareScopeChangedError);
  assert.deepEqual(f.state.sends.map(item => item.row.model), ['a']);
  assert.equal(f.state.evidenceCalls.length, 5);
  assert.deepEqual(Object.values(f.disk.rows()).map(row => row.sent), [1, undefined, undefined]);
});

test('a row edited between selection and send is not sent', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a'), sample('b')]);
  let first = true;
  f.state.beforeSend = () => {};
  f.state.probe = () => {
    if (!first) return;
    first = false;
    const rows = f.disk.rows();
    rows[key('a')].sequence = 7;
    f.disk.outside(JSON.stringify({ entries: rows }));
  };
  const result = await f.core.flush();
  assert.deepEqual(f.state.sends.map(item => item.row.model), ['b']);
  assert.deepEqual(result.skipped.map(item => item.reason), ['changed']);
  assert.equal(f.disk.rows()[key('a')].sent, undefined);
});

test('a classified server refusal backs the row off and the batch goes on, an unknown failure stops it', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a'), sample('b')]);
  f.state.send = async (_id, row) => { if (row.model === 'a') throw Object.assign(Error('missing'), { statusCode: 404 }); };
  let result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, failed: result.failed }, { sent: 1, failed: 1 });
  assert.equal(f.disk.rows()[key('a')].sent, undefined);
  f.state.send = async () => {};
  assert.equal((await f.core.flush()).sent, 0);
  f.state.now += 61_000;
  result = await f.core.flush();
  assert.equal(result.sent, 1);
  await f.core.record(identity, [sample('b')]);
  f.state.send = async () => { throw Error('socket'); };
  await assert.rejects(f.core.flush(), /socket/);
  assert.equal(f.disk.rows()[key('b')].sent, 1);
});

test('concurrent flushes share one pass and a record during it is retried against the new file', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a')]);
  let release = () => {};
  f.state.send = () => new Promise<void>(resolve => { release = resolve; });
  const one = f.core.flush();
  const two = f.core.flush();
  assert.equal(one, two);
  await new Promise(resolve => setImmediate(resolve));
  await f.core.record(identity, [sample('b')]);
  release();
  await one;
  assert.deepEqual(Object.values(f.disk.rows()).map(row => row.sent), [1, undefined]);
});

test('a foreign write during a record conflicts and the record retries on the fresh file', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a')]);
  const originalCheck = f.guard.check;
  let once = true;
  f.guard.check = () => {
    originalCheck();
    if (!once) return;
    once = false;
    const rows = f.disk.rows();
    rows[key('a')].sent = 1;
    f.disk.outside(JSON.stringify({ entries: rows }));
  };
  await f.core.record(identity, [sample('a')]);
  assert.deepEqual({ sequence: f.disk.rows()[key('a')].sequence, sent: f.disk.rows()[key('a')].sent }, { sequence: 2, sent: 1 });
});

test('batches are capped at one hundred and alternate between shares', async () => {
  const f = fixture();
  for (let i = 0; i < 70; i++) await f.core.record({ ...identity, shareId: 'one' }, [sample(`m${i}`)]);
  for (let i = 0; i < 70; i++) await f.core.record({ ...identity, shareId: 'two' }, [sample(`m${i}`)]);
  const result = await f.core.flush();
  assert.equal(result.sent, 100);
  const counts = new Map<string, number>();
  for (const item of f.state.sends) counts.set(item.shareId, (counts.get(item.shareId) ?? 0) + 1);
  assert.deepEqual([...counts].sort(), [['one', 50], ['two', 50]]);
  assert.equal((await f.core.flush()).sent, 40);
  assert.equal(f.core.queued(), 0);
});

test('record refuses fractional counts that the report path would later reject, so one bad sample cannot jam a row', async () => {
  const { disk, core } = fixture();
  await assert.rejects(core.record(identity, [sample('m', { inputTokens: 12.5 })]), (error: unknown) => error instanceof StandbyUsageRefusedError && error.reason === 'sample');
  await assert.rejects(core.record(identity, [sample('m', { turns: 0.5 })]), StandbyUsageRefusedError);
  assert.equal(disk.text(), null);
  await core.record(identity, [sample('m', { sdkCostUsd: 0.125 })]);
  assert.equal((await core.flush()).sent, 1);
});

test('rows that can never be sent do not starve later rows: the pass moves on and invalid rows are reported', async () => {
  const f = fixture();
  for (let i = 0; i < 120; i++) await f.core.record({ ...identity, shareId: `net${i}` }, [sample()]);
  await f.core.record({ ...identity, shareId: 'ok' }, [sample()]);
  for (let i = 0; i < 120; i++) f.state.agentNet.add(`net${i}`);
  let result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, complete: result.complete }, { sent: 1, complete: true });
  assert.deepEqual(f.state.sends.map(item => item.shareId), ['ok']);
  const rows = f.disk.rows();
  const broken = Object.keys(rows)[0];
  rows[broken].sessionId = '';
  f.disk.outside(JSON.stringify({ entries: rows }));
  result = await f.core.flush();
  assert.ok(result.skipped.some(item => item.key === broken && item.reason === 'invalid-row'));
});

test('a fresh flush waits for a pass already running instead of joining it, so it sees rows recorded since', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a')]);
  let release = () => {};
  f.state.send = () => new Promise<void>(resolve => { release = resolve; });
  const running = f.core.flush();
  await new Promise(resolve => setImmediate(resolve));
  await f.core.record(identity, [sample('b')]);
  f.state.send = async () => {};
  const fresh = f.core.flush({ fresh: true });
  release();
  await running;
  const result = await fresh;
  assert.equal(result.sent, 1);
  assert.deepEqual(f.state.sends.map(item => item.row.model), ['a', 'b']);
});

test('a confirmation never lands on a row that was replaced by a smaller sequence meanwhile', async () => {
  const f = fixture();
  await f.core.record(identity, [sample()]);
  await f.core.record(identity, [sample()]);
  f.state.send = async () => {
    const rows = f.disk.rows();
    rows[key()].sequence = 1;
    f.disk.outside(JSON.stringify({ entries: rows }));
  };
  const seen: number[] = [];
  f.state.beforeSend = () => { seen.push(f.disk.rows()[key()].sequence); };
  await f.core.flush();
  assert.equal(f.disk.rows()[key()].sent, undefined);
});

test('a send port that skips the pre-send check is not trusted: nothing is confirmed', async () => {
  const f = fixture();
  await f.core.record(identity, [sample()]);
  f.scope.send = async () => {};
  await assert.rejects(f.core.flush(), /skipped its pre-send check/);
  assert.equal(f.disk.rows()[key()].sent, undefined);
});

test('permanently blocked rows beyond one batch neither count as deferred nor starve the sendable ones', async () => {
  const f = fixture();
  for (let i = 0; i < 130; i++) await f.core.record({ ...identity, shareId: `net${i}` }, [sample()]);
  for (let i = 0; i < 5; i++) await f.core.record({ ...identity, shareId: `ok${i}` }, [sample()]);
  for (let i = 0; i < 130; i++) f.state.agentNet.add(`net${i}`);
  const result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, deferred: result.deferred, complete: result.complete }, { sent: 5, deferred: 0, complete: true });
  f.state.agentNet.clear();
  await f.core.record({ ...identity, shareId: 'ok0' }, [sample('again')]);
  f.state.evidence = () => 'not-executor';
  const blocked = await f.core.flush();
  assert.equal(blocked.complete, true);
  assert.equal(blocked.deferred, 0);
});

test('one share with a long tail is walked in turn alongside another long share', async () => {
  const f = fixture();
  for (let i = 0; i < 150; i++) await f.core.record(identity, [sample(`a${i}`)]);
  for (let i = 0; i < 150; i++) await f.core.record({ ...identity, shareId: 'other' }, [sample(`b${i}`)]);
  await f.core.flush();
  await f.core.flush();
  await f.core.flush();
  assert.equal(f.core.queued(), 0);
  assert.equal(f.state.sends.length, 300);
});

test('a row confirmed by someone else after planning is simply left out, and a blocker that appears at send time is a diagnostic not a change', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a'), sample('b')]);
  let first = true;
  f.state.probe = () => {
    if (!first) return;
    first = false;
    const rows = f.disk.rows();
    rows[key('b')].sent = 1;
    f.disk.outside(JSON.stringify({ entries: rows }));
  };
  let result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, skipped: result.skipped, complete: result.complete }, { sent: 1, skipped: [], complete: true });
  await f.core.record(identity, [sample('c')]);
  f.state.probe = () => { f.state.agentNet.add('share'); };
  result = await f.core.flush();
  assert.deepEqual(result.skipped.map(item => item.reason), ['agent-net']);
  assert.equal(result.complete, true);
});

test('the result carries how long the earliest backing-off row still has to wait, so a retry is not wasted', async () => {
  const f = fixture();
  await f.core.record(identity, [sample('a'), sample('b')]);
  assert.equal((await f.core.flush()).retryAfterMs, null);
  await f.core.record(identity, [sample('a')]);
  f.state.send = async () => { throw Object.assign(Error('missing'), { statusCode: 404 }); };
  let result = await f.core.flush();
  assert.equal(result.failed, 1);
  assert.ok(result.retryAfterMs !== null && result.retryAfterMs > 0);
  const first = result.retryAfterMs!;
  f.state.now += 1000;
  result = await f.core.flush();
  assert.deepEqual({ complete: result.complete, skipped: result.skipped.map(item => item.reason) }, { complete: false, skipped: ['backoff'] });
  assert.equal(result.retryAfterMs, first - 1000);
});

test('a send port that swallows a pre-send refusal cannot mark the row sent, and the next flush resends the same sequence', async () => {
  const f = fixture();
  await f.core.record(identity, [sample()]);
  const normalSend = f.scope.send;
  let swallow = true;
  f.scope.send = async (shareId, row, options) => {
    if (swallow) {
      f.state.agentNet.add('share');
      try { options.beforeSend(); } catch { return; }
    }
    return normalSend(shareId, row, options);
  };
  await assert.rejects(f.core.flush(), /pre-send check/);
  assert.equal(f.disk.rows()[key()].sent, undefined);
  assert.equal(f.core.queued(), 1);
  swallow = false;
  f.state.agentNet.clear();
  const next = await f.core.flush();
  assert.equal(next.sent, 1);
  assert.deepEqual(f.state.sends.map(item => item.row.sequence), [1]);
  assert.equal(f.disk.rows()[key()].sent, 1);
});

test('non-encodable peer fields are refused as identity on record and skipped as invalid-row on flush without blocking or deleting rows', async () => {
  const f = fixture();
  const badIdentities: StandbyUsageIdentity[] = [
    { ...identity, shareId: 'bad share' },
    { ...identity, memberId: 'bad/member' },
    { ...identity, guestDeviceId: 'g'.repeat(129) },
  ];
  for (const bad of badIdentities) {
    await assert.rejects(f.core.record(bad, [sample()]), (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'identity');
  }
  assert.equal(f.disk.text(), null);

  await f.core.record(identity, [sample('good')]);
  const rows = f.disk.rows();
  const badKeys: string[] = [];
  for (const [idx, bad] of badIdentities.entries()) {
    const badModel = `bad-${idx}`;
    const badKey = standbyUsageKey(bad, DAY, badModel);
    badKeys.push(badKey);
    rows[badKey] = {
      ...bad, day: DAY, model: badModel, sequence: 1, id: '', kind: '', providerId: '', executorDeviceId: '',
      totals: { turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 },
    };
  }
  const ordered: Record<string, StandbyUsageRow> = {};
  for (const badKey of badKeys) ordered[badKey] = rows[badKey];
  ordered[key('good')] = rows[key('good')];
  f.disk.outside(JSON.stringify({ entries: ordered }));

  const result = await f.core.flush();
  assert.deepEqual({ sent: result.sent, failed: result.failed, complete: result.complete }, { sent: 1, failed: 0, complete: true });
  assert.deepEqual(f.state.sends.map(item => item.row.model), ['good']);
  assert.deepEqual(result.skipped, badKeys.map(k => ({ key: k, reason: 'invalid-row' })));
  const after = f.disk.rows();
  for (const badKey of badKeys) {
    assert.deepEqual(after[badKey], ordered[badKey]);
    assert.equal(after[badKey].sent, undefined);
  }
  assert.equal(after[key('good')].sent, 1);
});

test('record rechecks executor evidence before writing when queued behind an earlier write or before publish', async () => {
  for (const nextEvidence of [() => 'not-executor', () => 'unknown', () => { throw Error('ledger'); }] as (() => StandbyExecutorEvidence)[]) {
    const f = fixture();
    let releaseFirst = () => {};
    let blockedFirst = false;
    f.disk.hooks.write = () => {
      if (blockedFirst) return Promise.resolve();
      blockedFirst = true;
      return new Promise<void>(resolve => { releaseFirst = resolve; });
    };

    const other = { ...identity, sessionId: 'other' };
    const first = f.core.record(other, [sample('first')]);
    await new Promise(resolve => setImmediate(resolve));
    const queued = f.core.record(identity, [sample('queued')]);
    await new Promise(resolve => setImmediate(resolve));

    f.scope.executor = id => (id.sessionId === 'other' ? 'executor' : nextEvidence());
    releaseFirst();

    await first;
    await assert.rejects(queued, (error: unknown) =>
      error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
    assert.deepEqual(Object.keys(f.disk.rows()), [key('first')]);
  }

  const f2 = fixture();
  f2.disk.hooks.beforePublish = () => { f2.state.evidence = () => 'not-executor'; };
  await assert.rejects(f2.core.record(identity, [sample('mid-write')]), (error: unknown) =>
    error instanceof StandbyUsageRefusedError && error.reason === 'not-executor');
  assert.equal(f2.disk.text(), null);
});
