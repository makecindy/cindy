import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer, providerShareHostPeer } from '@cindy/device-link';
import { createProviderPartyUsageStore, type ProviderPartyUsageStore } from '../../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { providerUsageLocalDay } from '../../../../desktop/src/main/usage/providerUsageDates.js';
import { createHostPartyUsageGrant, inspectPartyUsageFile } from '../../assembly/provider-share-attribution.js';
import { createHostShareUsageLedger } from '../../assembly/provider-share-usage.js';
import { createHostShareWriter } from '../../assembly/provider-share-writer.js';
import { createSharePartyUsage } from './providerSharePartyUsageCore.js';
import { createShareWriteAuthority, type ShareWriteLease } from './providerShareWriteAuthorityCore.js';

const SELF = 'host-1';
const changed = { code: 'PRECONDITION_FAILED', message: /Provider share scope changed/ };
const held = { code: 'PRECONDITION_FAILED', message: /Provider sharing is no longer available/ };
const unreadable = { code: 'PRECONDITION_FAILED', message: /could not be loaded/ };
const refused = { code: 'PERMISSION_DENIED' };
const unsaved = { code: 'INTERNAL', message: /could not be saved/ };
const saving = { code: 'PRECONDITION_FAILED', message: /being saved/ };
const unlinked = { code: 'PRECONDITION_FAILED', message: /Group link changed/ };

function profile(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'party-usage-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function usage(tokens: number, memberKey = 'local', providerId = 'openai', model = 'gpt') {
  return { kind: 'codex', providerId, memberKey, samples: [{ model, turns: 1, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] };
}

function reportRow(memberKey: string, tokens: number) {
  return { day: '2026-12-20', providerId: 'openai', memberKey, kind: 'codex', model: 'gpt', turns: 1, inputTokens: tokens, outputTokens: 0,
    cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: 0 };
}

function harness(t: TestContext, dir = profile(t)) {
  const lease: ShareWriteLease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const state = {
    owner: 'u1', ownerGeneration: 1, policy: 0, hold: 0, held: false, scope: 'scope-1' as string | null, boundary: false, self: SELF,
    connected: true, lease,
  };
  const sources = {
    lease: () => state.lease, leaseProfile: () => dir,
    ownerStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: state.ownerGeneration }),
    shareScope: () => (state.connected ? state.scope : null), holdGeneration: () => state.hold, policyGeneration: () => state.policy,
    isAuthenticated: () => true, isBoundaryPending: () => false, isProfileHeld: () => state.held,
    deliveryScope: () => `${state.owner}:${state.policy}`,
  };
  const fileOf = (owner = state.owner) => path.join(dir, 'owners', owner, 'provider-usage-by-party.json');
  const account = () => (state.boundary ? null : { key: `cloud:${state.owner}:${state.ownerGeneration}`, file: fileOf() });
  const grant = createHostPartyUsageGrant({ share: createShareWriteAuthority(sources), sources, authority: createShareWriteAuthority, account });
  const admission = { profile: dir, assertCurrent() {} };
  const host = createHostShareWriter({ authority: grant.authority, admission: () => admission, userDataDir: dir });
  const ledger = createHostShareUsageLedger({
    writer: host, epoch: () => (state.held ? null : JSON.stringify([state.owner, state.ownerGeneration, state.hold, state.policy])),
  });
  const opened: string[] = [];
  const notified: string[][] = [];
  const hooks = { before: null as null | (() => Promise<void>), flush: null as null | (() => Promise<void>), check: null as null | (() => void), flushes: 0 };
  const party = createSharePartyUsage({
    writer: host,
    account: grant.writes(host),
    holdGeneration: () => state.hold,
    isProfileHeld: () => state.held,
    scope: () => { const now = account(); return now && { ...now, self: state.self }; },
    open(file, options) {
      opened.push(file);
      const store = createProviderPartyUsageStore(file, { transactionCheck: () => { hooks.check?.(); options.transactionCheck(); } });
      return {
        ...store,
        async flush() {
          hooks.flushes++;
          await hooks.before?.();
          await store.flush();
          await hooks.flush?.();
        },
      } satisfies ProviderPartyUsageStore;
    },
    inspect: inspectPartyUsageFile,
    groupUsageChanged: (owner, day) => notified.push([owner, day]),
  });
  return {
    dir, state, host, grant, ledger, party, opened, notified, hooks, fileOf,
    staged: (owner?: string) => readdirSync(path.dirname(fileOf(owner))).filter(name => name.endsWith('.tmp')),
    disconnect() { state.connected = false; },
    disk: (owner?: string) => existsSync(fileOf(owner)) ? readFileSync(fileOf(owner), 'utf8') : null,
    rows: (owner?: string) => (JSON.parse(readFileSync(fileOf(owner), 'utf8')) as { rows: Array<Record<string, unknown>> }).rows,
    restart: () => harness(t, dir),
    hold() { state.held = true; state.scope = null; state.hold++; },
    releaseHold() { state.held = false; state.scope = `scope-after-hold-${state.hold}`; },
    switchOwner(owner: string) { state.owner = owner; state.ownerGeneration++; state.scope = `scope-${owner}`; },
  };
}

const tokensOf = (store: ProviderPartyUsageStore) => store.tokenSnapshot('openai', 30).models;

test('local, group, device and relay usage commit through the share writer into one instance, visible in the same generation and after a restart', async t => {
  const h = harness(t);
  const recorder = h.party.recorder();
  const day = await recorder.local(usage(100));
  assert.match(day!, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(h.rows().map(row => [row.party, row.deviceId, row.inputTokens]), [['local', null, 100]]);
  assert.equal(await recorder.group({ ...usage(40, 'device:host-1:openai'), groupDeviceId: 'owner-pc' }), day);
  assert.deepEqual(h.notified, [['owner-pc', day]]);
  await h.party.captureDevice('phone-1', 'device').record('phone-1', usage(7));
  await h.party.captureDevice('relay-1', 'relay').record('relay-1', usage(1000));
  assert.deepEqual(h.rows().map(row => [row.party, row.deviceId, row.inputTokens]),
    [['local', null, 100], ['group', 'owner-pc', 40], ['device', 'phone-1', 7], ['relay', 'relay-1', 1000]]);
  const view = h.party.views.partyUsage();
  assert.equal(h.party.views.partyUsage(), view);
  assert.equal(h.party.views.current(), view);
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 107 }]);
  const query = view.query('openai', 'all');
  assert.equal(query.local?.models[0]?.inputTokens, 100);
  assert.deepEqual(query.devices.map(row => row.deviceId), ['phone-1']);
  assert.deepEqual(query.relays.map(row => row.deviceId), ['relay-1']);
  assert.deepEqual(h.opened, [h.fileOf()]);
  assert.deepEqual(h.party.state(), { ready: true, recoveries: 1 });
  assert.equal(h.hooks.flushes, 4);
  for (const write of [() => view.record({ kind: 'local' }, usage(1)), () => view.replaceReported('x', null, []), () => view.flush()]) {
    assert.throws(write, { code: 'PRECONDITION_FAILED', message: /read-only/ });
  }
  const again = h.restart();
  assert.deepEqual(tokensOf(again.party.views.partyUsage()), [{ model: 'gpt', tokens: 107 }]);
  assert.equal(again.party.views.partyUsage().groupOwners()[0], 'owner-pc');
});

test('a party file that cannot be read fails closed for reads, writes and limit proofs, keeps its bytes and recovers once repaired', async t => {
  const h = harness(t);
  mkdirSync(path.dirname(h.fileOf()), { recursive: true });
  for (const bytes of ['{"version":1,"rows":', '', JSON.stringify({ version: 2, rows: [] }), JSON.stringify({ version: 1, rows: {} }), 'null']) {
    writeFileSync(h.fileOf(), bytes);
    assert.equal(h.party.views.current(), null);
    assert.throws(() => h.party.views.partyUsage().query('openai', 'all'), unreadable);
    await assert.rejects(h.party.recorder().local(usage(5)), unreadable);
    await assert.rejects(h.party.acceptReport('member-pc', { seq: 1, sinceDay: null, rows: [reportRow('device:x:openai', 1)] }, () => {}), unreadable);
    assert.equal(h.disk(), bytes);
    assert.deepEqual(h.party.state(), { ready: false, recoveries: 0 });
  }
  const repaired = JSON.stringify({ version: 1, rows: [{ ...reportRow('local', 9), day: providerUsageLocalDay(Date.now()), lastAt: Date.now(), party: 'local', deviceId: null }] });
  writeFileSync(h.fileOf(), repaired);
  const view = h.party.views.current();
  assert.ok(view);
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 9 }]);
  await h.party.recorder().local(usage(1));
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 10 }]);
  assert.equal(h.rows().length, 1);
});

test('revoking the writer or the caller before the write changes neither memory nor disk and leaves no late flush', async t => {
  const h = harness(t);
  await h.party.recorder().local(usage(10));
  const before = h.disk();
  const old = h.party.views.partyUsage();
  h.hold();
  await assert.rejects(h.party.recorder().local(usage(5)), held);
  assert.throws(() => tokensOf(old), changed);
  h.releaseHold();
  assert.throws(() => tokensOf(old), changed);
  const view = h.party.views.partyUsage();
  let revoked = false;
  const admitted = h.party.recorder(() => { if (revoked) throw new Error('caller revoked'); });
  revoked = true;
  await assert.rejects(admitted.local(usage(5)), /caller revoked/);
  revoked = false;
  const pending = admitted.local(usage(6));
  revoked = true;
  await assert.rejects(pending, /caller revoked/);
  // real-wait: the desktop party store arms its own 1 s flush timer internally; only a real wait proves a refused write left none behind.
  await new Promise(resolve => setTimeout(resolve, 1_200));
  assert.equal(h.disk(), before);
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 10 }]);
  assert.equal(h.hooks.flushes, 1);
  h.hooks.flush = async () => { throw new Error('disk full'); };
  await assert.rejects(h.party.recorder().local(usage(4)), (error: Error & { code?: string }) => error.code === 'INTERNAL' && /disk full/.test(String((error.cause as Error).message)));
  h.hooks.flush = null;
  assert.equal(h.opened.length, 2);
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 14 }]);
  assert.equal(h.opened.length, 3);
  assert.equal(h.rows().length, 1);
});

test('a write the disk refuses is reported as failed, and the next access reloads what is on disk', async t => {
  const h = harness(t);
  const admit = () => {};
  const report = { seq: 1, sinceDay: null, rows: [reportRow('device:x:openai', 50)] };
  const block = () => { rmSync(h.fileOf(), { recursive: true }); mkdirSync(path.join(h.fileOf(), 'blocker'), { recursive: true }); };
  const restore = (bytes: string) => { rmSync(h.fileOf(), { recursive: true }); writeFileSync(h.fileOf(), bytes); };
  await h.party.recorder().local(usage(10));
  const first = h.disk()!;
  const view = h.party.views.partyUsage();
  block();
  await assert.rejects(h.party.acceptReport('member-pc', report, admit), unsaved);
  restore(first);
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 10 }]);
  assert.equal(h.opened.length, 2);
  assert.equal(await h.party.acceptReport('member-pc', report, admit), true);
  const second = h.disk()!;
  block();
  await assert.rejects(h.party.recorder().local(usage(4)), unsaved);
  restore(second);
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 10 }]);
  assert.equal(h.opened.length, 3);
  assert.deepEqual(h.rows().map(row => [row.party, row.inputTokens]), [['local', 10], ['reported', 50]]);
});

test('reads outside the writer lane never load a fresh copy while a write is landing, so the next write keeps every committed row', async t => {
  const h = harness(t);
  await h.party.recorder().local(usage(10));
  const view = h.party.views.partyUsage();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.hooks.before = async () => { entered.resolve(); await release.promise; };
  const writing = h.party.recorder().local(usage(3));
  await entered.promise;
  h.hooks.before = null;
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 13 }]);
  h.party.invalidate();
  assert.throws(() => view.query('openai', 'all'), saving);
  assert.equal(h.party.views.current(), null);
  assert.equal(h.party.state().ready, false);
  release.resolve();
  assert.match((await writing)!, /^\d{4}-/);
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 13 }]);
  await h.party.recorder().local(usage(4));
  assert.deepEqual(h.rows().map(row => row.inputTokens), [17]);
  assert.deepEqual(h.opened, [h.fileOf(), h.fileOf()]);
});

test('an account with no relay or share runtime keeps booking its own usage, usage from its own devices, its group usage and same-account group reports through the same writer; relayed guest and share writes stay refused', async t => {
  const h = harness(t);
  h.disconnect();
  const admit = () => {};
  const other = path.join(h.dir, 'owners', 'u1', 'other.json');
  const recorder = h.party.recorder();
  const day = await recorder.local(usage(10));
  assert.match(day!, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(await recorder.group({ ...usage(5, 'device:host-1:openai'), groupDeviceId: 'owner-pc' }), day);
  assert.deepEqual(h.notified, [['owner-pc', day]]);
  assert.equal(await h.party.captureDevice('phone-1', 'device').record('phone-1', usage(7)), day);
  await assert.rejects(h.party.captureDevice('relay-1', 'relay').record('relay-1', usage(1)), changed);
  assert.equal(await h.party.acceptReport('member-pc', { seq: 1, sinceDay: null, rows: [reportRow('device:x:openai', 50)] }, admit), true);
  await assert.rejects(h.ledger.preload(), changed);
  await assert.rejects(h.host.transact(h.fileOf(), async () => 1), changed);
  const writes = h.grant.writes(h.host);
  await assert.rejects(writes.transact(other, async () => 1), changed);
  await assert.rejects(writes.transact(h.fileOf(), async () => (await h.host.transact(other, async () => 1)).value), changed);
  assert.equal(existsSync(other), false);
  assert.deepEqual(h.rows().map(row => [row.party, row.deviceId, row.inputTokens]),
    [['local', null, 10], ['group', 'owner-pc', 5], ['device', 'phone-1', 7], ['reported', 'member-pc', 50]]);
  const again = h.restart();
  again.disconnect();
  assert.deepEqual(again.party.views.partyUsage().query('openai', 'all').devices.map(row => row.deviceId), ['phone-1', 'member-pc']);
  assert.deepEqual(tokensOf(again.party.views.partyUsage()), [{ model: 'gpt', tokens: 17 }]);
  await again.party.recorder().local(usage(3));
  assert.deepEqual(tokensOf(again.party.views.partyUsage()), [{ model: 'gpt', tokens: 20 }]);
  assert.deepEqual(again.party.reporter().rows('owner-pc', null).map(row => row.inputTokens), [5]);
});

test('a queued account write re-checks lease, policy, revocation, hold and account on its turn and leaves the file as the earlier write left it', async t => {
  const h = harness(t);
  h.disconnect();
  await h.party.recorder().local(usage(10));
  let total = 10;
  const cases: Array<[string, () => void, () => void, object]> = [
    ['lease', () => { h.state.lease = { ...h.state.lease }; }, () => {}, changed],
    ['policy', () => { h.state.policy++; }, () => {}, changed],
    ['invalidate', () => h.grant.authority.invalidate(), () => {}, changed],
    ['hold', () => h.hold(), () => h.releaseHold(), held],
    ['account', () => h.switchOwner('u2'), () => {}, changed],
  ];
  for (const [name, revoke, restore, matcher] of cases) {
    const recorder = h.party.recorder();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.hooks.flush = async () => { entered.resolve(); await release.promise; };
    const first = recorder.local(usage(1));
    await entered.promise;
    h.hooks.flush = null;
    const queued = recorder.local(usage(100));
    revoke();
    release.resolve();
    assert.match((await first)!, /^\d{4}-/, name);
    total += 1;
    await assert.rejects(queued, matcher, name);
    restore();
    assert.deepEqual(h.rows('u1').map(row => row.inputTokens), [total], name);
  }
  assert.equal(h.disk('u2'), null);
});

test('hold grants no new account writes and a handover stops the account lane with the share lane, then writes resume in the new generation', async t => {
  const h = harness(t);
  h.disconnect();
  await h.party.recorder().local(usage(10));
  h.hold();
  await assert.rejects(h.party.recorder().local(usage(1)), held);
  h.releaseHold();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.hooks.flush = async () => { entered.resolve(); await release.promise; };
  const writing = h.party.recorder().local(usage(5));
  await entered.promise;
  h.hooks.flush = null;
  const handover = h.host.handover({ confirmRetired: () => true });
  await assert.rejects(h.party.recorder().local(usage(1)), changed);
  release.resolve();
  assert.match((await writing)!, /^\d{4}-/);
  assert.equal(await handover, 'handed');
  await h.party.recorder().local(usage(2));
  assert.deepEqual(tokensOf(h.party.views.partyUsage()), [{ model: 'gpt', tokens: 17 }]);
  assert.deepEqual(tokensOf(h.restart().party.views.partyUsage()), [{ model: 'gpt', tokens: 17 }]);
});

test('a hold stops reads and writes, and once it is released the next access reloads what the desktop wrote meanwhile, so no row from either side is lost', async t => {
  const h = harness(t);
  h.disconnect();
  const recorder = h.party.recorder();
  await recorder.local(usage(10));
  const view = h.party.views.partyUsage();
  assert.deepEqual(tokensOf(view), [{ model: 'gpt', tokens: 10 }]);
  h.hold();
  assert.throws(() => view.tokenSnapshot('openai', 30), changed);
  assert.throws(() => h.party.views.partyUsage().groupOwners(), changed);
  assert.equal(h.party.views.current(), null);
  await assert.rejects(recorder.local(usage(1)), held);
  const desktop = createProviderPartyUsageStore(h.fileOf());
  desktop.record({ kind: 'device', deviceId: 'phone-1' }, usage(20));
  await desktop.flush();
  h.releaseHold();
  assert.throws(() => view.tokenSnapshot('openai', 30), changed);
  assert.match((await recorder.local(usage(5)))!, /^\d{4}-/);
  const booked = () => h.rows().map(row => [row.party, row.deviceId, row.inputTokens]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  assert.deepEqual(booked(), [['device', 'phone-1', 20], ['local', null, 15]]);
  assert.deepEqual(tokensOf(h.party.views.partyUsage()), [{ model: 'gpt', tokens: 35 }]);
  assert.deepEqual(tokensOf(h.restart().party.views.partyUsage()), [{ model: 'gpt', tokens: 35 }]);
});

test('revoking between the finished temporary file and the replace never lets the old grant or generation write back', async t => {
  const h = harness(t);
  h.disconnect();
  await h.party.recorder().local(usage(10));
  const before = h.disk();
  const outside = AsyncLocalStorage.snapshot();
  let handover: Promise<unknown> | null = null;
  const cases: Array<[string, () => void, () => unknown, object]> = [
    ['hold', () => h.hold(), () => h.releaseHold(), held],
    ['handover', () => { handover = outside(() => h.host.handover({ confirmRetired: () => true })); }, () => handover, changed],
    ['account', () => h.switchOwner('u2'), () => {}, changed],
  ];
  for (const [name, revoke, restore, matcher] of cases) {
    let fired = 0;
    h.hooks.check = () => { if (h.staged('u1').length > 0 && fired++ === 0) revoke(); };
    await assert.rejects(h.party.recorder().local(usage(5)), matcher, name);
    h.hooks.check = null;
    assert.equal(fired, 1, name);
    await restore();
    assert.equal(h.disk('u1'), before, name);
    assert.deepEqual(h.staged('u1'), [], name);
  }
  assert.equal(await handover, 'handed');
  assert.equal(h.disk('u2'), null);
  h.switchOwner('u1');
  assert.deepEqual(tokensOf(h.party.views.partyUsage()), [{ model: 'gpt', tokens: 10 }]);
});

test('a same-account group report with no relay or share runtime keeps neither file nor sequence when admit, hold, a handover, an account switch or a revoke before the replace refuses it, and the retry commits', async t => {
  const h = harness(t);
  h.disconnect();
  await h.party.recorder().local(usage(10));
  const report = (seq: number, tokens: number) => ({ seq, sinceDay: null, rows: [reportRow('device:x:openai', tokens)] });
  const reported = (owner?: string) => h.rows(owner).filter(row => row.party === 'reported').map(row => [row.deviceId, row.inputTokens]);
  await assert.rejects(h.party.acceptReport('member-pc', report(1, 1), undefined as never), refused);
  const seen: boolean[] = [];
  assert.equal(await h.party.acceptReport('member-pc', report(1, 50), () => { seen.push(h.staged().length > 0); }), true);
  assert.deepEqual(seen, [false, false, false, false, false, true]);
  const before = h.disk();
  for (let n = 1; n <= seen.length; n++) {
    let calls = 0;
    const admit = () => { if (++calls === n) throwIpcError('PRECONDITION_FAILED', 'Group link changed'); };
    await assert.rejects(h.party.acceptReport('member-pc', report(2, 60), admit), unlinked, `admit ${n}`);
    assert.equal(h.disk(), before, `admit ${n}`);
    assert.deepEqual(h.staged(), [], `admit ${n}`);
  }
  assert.equal(await h.party.acceptReport('member-pc', report(2, 60), () => {}), true);
  assert.deepEqual(reported(), [['member-pc', 60]]);
  h.hold();
  await assert.rejects(h.party.acceptReport('member-pc', report(3, 70), () => {}), held);
  h.releaseHold();
  const outside = AsyncLocalStorage.snapshot();
  let handover: Promise<unknown> | null = null;
  const cases: Array<[string, () => void, () => unknown, object]> = [
    ['hold', () => h.hold(), () => h.releaseHold(), held],
    ['handover', () => { handover = outside(() => h.host.handover({ confirmRetired: () => true })); }, () => handover, changed],
    ['account', () => h.switchOwner('u2'), () => h.switchOwner('u1'), changed],
  ];
  for (const [name, revoke, restore, matcher] of cases) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.hooks.flush = async () => { entered.resolve(); await release.promise; };
    const first = h.party.recorder().local(usage(1));
    await entered.promise;
    h.hooks.flush = null;
    const queued = h.party.acceptReport('member-pc', report(3, 70), () => {});
    revoke();
    release.resolve();
    assert.match((await first)!, /^\d{4}-/, `queued ${name}`);
    await assert.rejects(queued, matcher, `queued ${name}`);
    await restore();
    assert.deepEqual(reported('u1'), [['member-pc', 60]], `queued ${name}`);
    let fired = 0;
    h.hooks.check = () => { if (h.staged('u1').length > 0 && fired++ === 0) revoke(); };
    await assert.rejects(h.party.acceptReport('member-pc', report(3, 70), () => {}), matcher, `replace ${name}`);
    h.hooks.check = null;
    assert.equal(fired, 1, `replace ${name}`);
    await restore();
    assert.deepEqual(reported('u1'), [['member-pc', 60]], `replace ${name}`);
    assert.deepEqual(h.staged('u1'), [], `replace ${name}`);
  }
  assert.equal(await handover, 'handed');
  assert.equal(h.disk('u2'), null);
  assert.equal(await h.party.acceptReport('member-pc', report(3, 70), () => {}), true);
  assert.equal(await h.party.acceptReport('member-pc', report(3, 70), () => {}), false);
  const again = h.restart();
  again.disconnect();
  assert.deepEqual(again.rows().filter(row => row.party === 'reported').map(row => [row.deviceId, row.inputTokens]), [['member-pc', 70]]);
  assert.deepEqual(again.party.views.partyUsage().query('openai', 'all').devices.map(row => row.deviceId), ['member-pc']);
});

test('a handover waits for an in-flight write, stops new party and share usage writes together and reloads both in the new generation', async t => {
  const h = harness(t);
  await h.ledger.preload();
  const view = h.party.views.partyUsage();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.hooks.flush = async () => { entered.resolve(); await release.promise; };
  const writing = h.party.recorder().local(usage(25));
  await entered.promise;
  h.hooks.flush = null;
  let retired = false;
  const handover = h.host.handover({ confirmRetired: () => { retired = true; return true; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retired, false);
  await assert.rejects(h.party.recorder().local(usage(1)), changed);
  await assert.rejects(h.ledger.preload(), changed);
  assert.throws(() => view.query('openai', 'all'), changed);
  release.resolve();
  assert.match((await writing)!, /^\d{4}-/);
  assert.equal(await handover, 'handed');
  assert.equal(retired, true);
  assert.throws(() => view.query('openai', 'all'), changed);
  const next = h.party.views.partyUsage();
  assert.notEqual(next, view);
  assert.deepEqual(tokensOf(next), [{ model: 'gpt', tokens: 25 }]);
  await h.ledger.preload();
  assert.equal(h.ledger.state().ready, true);
  assert.deepEqual(h.opened, [h.fileOf(), h.fileOf()]);
});

test('switching accounts refuses old views, recorders and reporters and never writes old usage into the new account file', async t => {
  const h = harness(t);
  await h.party.recorder().local(usage(10));
  const first = h.disk();
  const oldView = h.party.views.partyUsage();
  const oldRecorder = h.party.recorder();
  const oldDevice = h.party.captureDevice('phone-1', 'device');
  const oldReporter = h.party.reporter();
  let swap = false;
  const racing = h.party.recorder(() => { if (swap && h.state.owner !== 'u2') h.switchOwner('u2'); });
  swap = true;
  let calls = 0;
  const late = h.party.recorder(() => { if (++calls === 2) h.state.boundary = true; });
  await assert.rejects(late.local(usage(3)), changed);
  assert.equal(calls, 2);
  h.state.boundary = false;
  assert.equal(h.disk('u1'), first);
  await assert.rejects(racing.local(usage(3)), changed);
  assert.equal(h.state.owner, 'u2');
  assert.throws(() => oldView.query('openai', 'all'), changed);
  await assert.rejects(oldRecorder.local(usage(1)), changed);
  await assert.rejects(oldDevice.record('phone-1', usage(1)), changed);
  assert.throws(() => oldReporter.owners(), changed);
  assert.equal(h.disk('u2'), null);
  assert.equal(h.disk('u1'), first);
  await h.party.recorder().local(usage(2));
  assert.deepEqual(tokensOf(h.party.views.partyUsage()), [{ model: 'gpt', tokens: 2 }]);
  assert.equal(h.disk('u1'), first);
  h.state.boundary = true;
  assert.equal(h.party.views.current(), null);
  assert.throws(() => h.party.views.partyUsage().history('openai'), changed);
  assert.throws(() => h.party.recorder(), changed);
  assert.throws(() => h.party.reporter(), changed);
});

test('device, relay and group usage stays with the device that ran it; self, other peers and local member keys are refused', async t => {
  const h = harness(t);
  assert.throws(() => h.party.captureDevice(SELF, 'device'), refused);
  assert.throws(() => h.party.captureDevice('', 'relay'), refused);
  assert.throws(() => h.party.captureDevice('phone-1', 'group' as never), refused);
  for (const peer of [providerShareGuestPeer('s1', 'm1', 'guest-pc'), providerShareHostPeer('s1', 'owner-pc')]) {
    for (const via of ['device', 'relay'] as const) assert.throws(() => h.party.captureDevice(peer, via), refused, via);
  }
  const relay = h.party.captureDevice('phone-1', 'relay');
  await assert.rejects(relay.record('phone-2', usage(1)), refused);
  const recorder = h.party.recorder();
  for (const groupDeviceId of [SELF, '']) await assert.rejects(recorder.group({ ...usage(1, 'device:x:openai'), groupDeviceId }), refused);
  await assert.rejects(recorder.group({ ...usage(1), groupDeviceId: 'owner-pc' }), refused);
  assert.equal(await recorder.local({ ...usage(1), samples: [] }), null);
  assert.equal(await recorder.local({ ...usage(1), providerId: '' }), null);
  assert.equal(await relay.record('phone-1', { ...usage(1), memberKey: '' }), null);
  assert.equal(h.disk(), null);
  assert.deepEqual(h.notified, []);
  assert.equal(h.hooks.flushes, 0);
});

test('group reports apply once per sequence, stay with the reporting device, drop local member rows and never return in our own report', async t => {
  const h = harness(t);
  const admit = () => {};
  assert.equal(await h.party.acceptReport('member-pc', { seq: 3, sinceDay: null, rows: [reportRow('device:x:openai', 100), reportRow('local', 999)] }, admit), true);
  assert.deepEqual(h.rows().map(row => [row.party, row.deviceId, row.memberKey, row.inputTokens]), [['reported', 'member-pc', 'device:x:openai', 100]]);
  const applied = h.disk();
  assert.equal(await h.party.acceptReport('member-pc', { seq: 3, sinceDay: null, rows: [reportRow('device:x:openai', 5)] }, admit), false);
  assert.equal(await h.party.acceptReport('member-pc', { seq: 2, sinceDay: null, rows: [] }, admit), false);
  assert.equal(h.disk(), applied);
  const flushes = h.hooks.flushes;
  const both = await Promise.all([
    h.party.acceptReport('member-pc', { seq: 4, sinceDay: null, rows: [reportRow('device:x:openai', 120)] }, admit),
    h.party.acceptReport('member-pc', { seq: 4, sinceDay: null, rows: [reportRow('device:x:openai', 120)] }, admit),
  ]);
  assert.deepEqual(both, [true, false]);
  assert.equal(h.hooks.flushes, flushes + 1);
  assert.deepEqual(h.rows().map(row => row.inputTokens), [120]);
  await assert.rejects(h.party.acceptReport(SELF, { seq: 9, sinceDay: null, rows: [] }, admit), refused);
  await assert.rejects(h.party.acceptReport('member-pc', { seq: -1, sinceDay: null, rows: [] }, admit), { code: 'INVALID_PARAMS' });
  await assert.rejects(h.party.acceptReport('member-pc', { seq: 5, sinceDay: null, rows: [] }, () => { throw new Error('not a member'); }), /not a member/);
  assert.deepEqual(h.rows().map(row => row.inputTokens), [120]);
  assert.deepEqual(h.opened, [h.fileOf()]);
  await h.party.recorder().local(usage(1));
  await h.party.recorder().group({ ...usage(30, 'device:host-1:openai'), groupDeviceId: 'owner-pc' });
  const reporter = h.party.reporter();
  assert.deepEqual(reporter.owners(), ['owner-pc']);
  assert.deepEqual(reporter.rows('owner-pc', null).map(row => [row.memberKey, row.inputTokens]), [['device:host-1:openai', 30]]);
  assert.deepEqual(reporter.rows('member-pc', null), []);
  assert.deepEqual(tokensOf(h.party.views.partyUsage()), [{ model: 'gpt', tokens: 1 }]);
});

const groupUsage = (tokens: number, groupDeviceId = 'owner-pc') => ({ ...usage(tokens, 'device:host-1:openai'), groupDeviceId });

test('group reports read only saved usage while a write is landing, in the same day window as the store, and read the new usage once it is saved', async t => {
  const h = harness(t);
  const day = (back: number) => providerUsageLocalDay(Date.now() - back * 86_400_000);
  const saved = [0, 1, 3, 10].map((back, index) => ({
    ...reportRow('device:host-1:openai', 30 + index), day: day(back), lastAt: Date.now() - back * 86_400_000, party: 'group', deviceId: 'owner-pc',
  }));
  mkdirSync(path.dirname(h.fileOf()), { recursive: true });
  writeFileSync(h.fileOf(), JSON.stringify({ version: 1, rows: saved }));
  const reporter = h.party.reporter();
  const windows = [null, day(0), day(1), day(5), day(30)];
  const read = (from = reporter) => ({ owners: from.owners(), rows: windows.map(since => from.rows('owner-pc', since)) });
  const before = read();
  assert.deepEqual(before.owners, ['owner-pc']);
  assert.deepEqual(before.rows.map(rows => rows.map(row => row.inputTokens)), [[30, 31, 32, 33], [30, 31], [30, 31, 32], [30, 31, 32], [30, 31, 32, 33]]);
  const landing = async (stage: 'before' | 'flush', write: () => Promise<unknown>, check: () => void) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.hooks[stage] = async () => { entered.resolve(); await release.promise; };
    const writing = write();
    await entered.promise;
    h.hooks[stage] = null;
    try {
      check();
    } finally {
      release.resolve();
    }
    await writing;
  };
  const recorder = h.party.recorder();
  await landing('before', () => recorder.group(groupUsage(12)), () => {
    assert.deepEqual(read(), before);
    assert.deepEqual(read(h.party.reporter()), before);
    assert.deepEqual(h.party.views.partyUsage().groupReport('owner-pc', day(0)).map(row => row.inputTokens), [42, 31]);
    assert.deepEqual(h.notified, []);
  });
  assert.deepEqual(h.notified, [['owner-pc', day(0)]]);
  assert.deepEqual(reporter.rows('owner-pc', day(0)).map(row => row.inputTokens), [42, 31]);
  await landing('flush', () => recorder.group(groupUsage(5, 'owner-new')), () => {
    assert.deepEqual(reporter.owners(), ['owner-pc']);
    assert.deepEqual(reporter.rows('owner-new', null), []);
  });
  assert.deepEqual(reporter.owners(), ['owner-pc', 'owner-new']);
  assert.deepEqual(reporter.rows('owner-new', null).map(row => row.inputTokens), [5]);
  const after = read();
  await landing('before', () => recorder.local(usage(7)), () => assert.deepEqual(read(), after));
  await landing('before', () => h.party.acceptReport('member-pc', { seq: 1, sinceDay: null, rows: [reportRow('device:x:openai', 9)] }, () => {}),
    () => assert.deepEqual(read(), after));
  assert.deepEqual(read(), after);
  assert.deepEqual(h.opened, [h.fileOf()]);
});

test('usage whose save fails or loses its write right is never read by a group report, and the retried write is read exactly once', async t => {
  const h = harness(t);
  await h.party.recorder().group(groupUsage(30));
  const before = h.disk();
  const outside = AsyncLocalStorage.snapshot();
  let handover: Promise<unknown> | null = null;
  const tokens = (reporter = h.party.reporter()) => reporter.rows('owner-pc', null).map(row => row.inputTokens);
  const cases: Array<[string, () => void, () => unknown, object, number[] | null]> = [
    ['disk', () => { throw new Error('disk full'); }, () => {}, unsaved, [30]],
    ['hold', () => h.hold(), () => h.releaseHold(), held, null],
    ['handover', () => { handover = outside(() => h.host.handover({ confirmRetired: () => true })); }, () => handover, changed, null],
  ];
  const reporter = h.party.reporter();
  for (const [name, fail, restore, matcher, during] of cases) {
    let fired = 0;
    h.hooks.check = () => {
      if (h.staged('u1').length === 0 || fired++ > 0) return;
      assert.deepEqual(tokens(reporter), [30], name);
      try {
        fail();
      } finally {
        if (during) assert.deepEqual(tokens(reporter), during, name);
        else assert.throws(() => tokens(reporter), changed, name);
      }
    };
    await assert.rejects(h.party.recorder().group(groupUsage(12)), matcher, name);
    h.hooks.check = null;
    assert.equal(fired, 1, name);
    await restore();
    assert.equal(h.disk('u1'), before, name);
    assert.deepEqual(tokens(reporter), [30], name);
    assert.equal(h.notified.length, 1, name);
  }
  assert.equal(await handover, 'handed');
  await h.party.recorder().group(groupUsage(12));
  assert.deepEqual(tokens(reporter), [42]);
  assert.equal(h.notified.length, 2);
  assert.deepEqual(tokens(h.restart().party.reporter()), [42]);
});

test('an account switch while group usage is being saved keeps that usage out of every report, and the new account only reports its own', async t => {
  const h = harness(t);
  await h.party.recorder().group(groupUsage(30));
  const before = h.disk('u1');
  const old = h.party.reporter();
  let fired = 0;
  h.hooks.check = () => {
    if (h.staged('u1').length === 0 || fired++ > 0) return;
    h.switchOwner('u2');
    assert.throws(() => old.owners(), changed);
    assert.throws(() => old.rows('owner-pc', null), changed);
    const next = h.party.reporter();
    assert.deepEqual(next.owners(), []);
    assert.deepEqual(next.rows('owner-pc', null), []);
  };
  await assert.rejects(h.party.recorder().group(groupUsage(12)), changed);
  h.hooks.check = null;
  assert.equal(fired, 1);
  assert.equal(h.disk('u1'), before);
  assert.equal(h.disk('u2'), null);
  await h.party.recorder().group(groupUsage(4, 'owner-two'));
  const second = h.party.reporter();
  assert.deepEqual(second.owners(), ['owner-two']);
  assert.deepEqual(second.rows('owner-pc', null), []);
  h.switchOwner('u1');
  assert.throws(() => second.rows('owner-two', null), changed);
  const back = h.party.reporter();
  assert.deepEqual(back.owners(), ['owner-pc']);
  assert.deepEqual(back.rows('owner-pc', null).map(row => row.inputTokens), [30]);
});

test('a share receipt revoked at its replace and a same-account report caught by a hold in the same writer leave both files as they were, and each resend is booked once, also after a restart', async t => {
  const h = harness(t);
  const OWNER = 'global:owner-u1';
  const saved = {
    ownerScope: OWNER, ownerDeviceId: SELF, shareId: 's1', memberId: 'm1', guestDeviceId: 'guest-pc', sessionId: 'task-1',
    executorDeviceId: 'member-pc', executorProviderId: 'local-openai', agentKind: 'codex', providerId: 'openai',
    memberKey: 'device:member-1', model: 'gpt', memberJoinedAt: '2026-12-01T00:00:00.000Z', generation: randomUUID(), expiresAt: Date.now() + 30 * 60_000,
  };
  await h.ledger.withWriter(async writable => {
    const store = h.ledger.openUsage(writable);
    await store.reconcileMemberGenerations(OWNER, SELF, [{ shareId: 's1', members: [{ memberId: 'm1', joinedAt: saved.memberJoinedAt }] }]);
    await store.registerDirectReceiptRoute(saved);
    await store.commitDirectReceiptRoute(saved);
  });
  const receipt = { shareId: 's1', memberId: 'm1', guestDeviceId: saved.guestDeviceId, sessionId: saved.sessionId, generation: saved.generation,
    agentKind: 'codex', usageId: randomUUID(), samples: usage(10).samples };
  const send = (ledger: typeof h.ledger, admit: () => void = () => {}) =>
    ledger.recordReceipt({ ownerScope: OWNER, ownerDeviceId: SELF, executorDeviceId: saved.executorDeviceId, receipt, admit });
  const shareDir = path.dirname(h.host.usageFile);
  const files = (dir: string) => existsSync(dir) ? Object.fromEntries(readdirSync(dir).sort().map(name => [name, readFileSync(path.join(dir, name), 'utf8')])) : {};
  const shareTokens = (ledger: typeof h.ledger) => ledger.reader().memberTokenSnapshot(new Set(['s1']), 'openai', 'm1').models;
  const reported = (rows: Array<Record<string, unknown>>) => rows.filter(row => row.party === 'reported').map(row => [row.deviceId, row.inputTokens]);
  const report = { seq: 1, sinceDay: null, rows: [reportRow('device:x:openai', 50)] };
  await h.party.recorder().local(usage(5));
  const shareBefore = files(shareDir);
  const partyBefore = h.disk();

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.hooks.before = async () => { entered.resolve(); await release.promise; };
  const reporting = h.party.acceptReport('member-pc', report, () => {});
  await entered.promise;
  h.hooks.before = null;
  let revoked = 0;
  await assert.rejects(send(h.ledger, () => {
    if (readdirSync(shareDir).some(name => name.endsWith('.tmp'))) { revoked++; throw new Error('executor revoked'); }
  }), /executor revoked/);
  assert.equal(revoked, 1);
  h.hold();
  await assert.rejects(send(h.ledger), changed);
  release.resolve();
  await assert.rejects(reporting, held);
  assert.deepEqual(files(shareDir), shareBefore);
  assert.equal(h.disk(), partyBefore);
  assert.deepEqual(h.staged(), []);

  h.releaseHold();
  assert.equal((await send(h.ledger)).value, true);
  assert.equal(await h.party.acceptReport('member-pc', report, () => {}), true);
  assert.equal((await send(h.ledger)).value, true);
  assert.equal(await h.party.acceptReport('member-pc', report, () => {}), false);
  assert.deepEqual(shareTokens(h.ledger), [{ model: 'gpt', tokens: 10 }]);
  assert.deepEqual(reported(h.rows()), [['member-pc', 50]]);
  assert.deepEqual(tokensOf(h.party.views.partyUsage()), [{ model: 'gpt', tokens: 5 }]);

  const again = h.restart();
  await again.ledger.preload();
  assert.equal((await send(again.ledger)).value, false);
  assert.equal(await again.party.acceptReport('member-pc', report, () => {}), true);
  assert.deepEqual(shareTokens(again.ledger), [{ model: 'gpt', tokens: 10 }]);
  assert.deepEqual(reported(again.rows()), [['member-pc', 50]]);
  assert.deepEqual(tokensOf(again.party.views.partyUsage()), [{ model: 'gpt', tokens: 5 }]);
});
