import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createShareMembership } from './providerShareMembershipCore.js';
import { createShareWriteAuthority, type ShareWriteLease } from './providerShareWriteAuthorityCore.js';
import type { ShareWriteReceipt, ShareWriteTransaction } from './providerShareWriterCore.js';
import { createHostShareWriter, shareDeliveryScope } from '../../assembly/provider-share-writer.js';
import type { ShareDeliveryScopeLists, ShareDeliveryScopeOwned } from '../../assembly/provider-share-writer.js';
import type { HostShareSnapshotSources } from '../../assembly/provider-share-snapshot.js';

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  return { open, opened, enter, entered };
}

function profile(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'share-writer-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function harness(t: TestContext) {
  const dir = profile(t);
  const lease: ShareWriteLease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const state = {
    owner: 'u1', ownerGeneration: 1, policy: 0, hold: 0, held: false, scope: 'scope-1' as string | null,
    authenticated: true, boundary: false, admissionLost: false, lease: lease as ShareWriteLease | null,
  };
  const authority = createShareWriteAuthority({
    lease: () => state.lease, leaseProfile: () => dir,
    ownerStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: state.ownerGeneration }),
    shareScope: () => state.scope, holdGeneration: () => state.hold, policyGeneration: () => state.policy,
    isAuthenticated: () => state.authenticated, isBoundaryPending: () => state.boundary, isProfileHeld: () => state.held,
    deliveryScope: () => (state.authenticated && !state.boundary ? `${state.owner}:${state.policy}` : null),
  });
  const admission = {
    profile: dir,
    assertCurrent() { if (state.admissionLost) throw Object.assign(new Error('WRITE_LEASE_LOST'), { code: 'WRITE_LEASE_LOST' }); },
  };
  let currentAdmission: typeof admission | null = admission;
  const host = createHostShareWriter({ authority, admission: () => currentAdmission, userDataDir: dir });
  return {
    dir, state, authority, host, writer: host, admission,
    replaceAdmission(next: typeof admission | null) { currentAdmission = next; },
    hold() { state.held = true; state.scope = null; state.hold++; },
    releaseHold() { state.held = false; state.scope = `scope-after-hold-${state.hold}`; },
    switchOwner(owner: string) { state.owner = owner; state.ownerGeneration++; state.scope = `scope-${owner}`; },
  };
}

const changed = (error: { code?: string; message?: string }) => error.code === 'PRECONDITION_FAILED' && /Provider share scope changed/.test(error.message ?? '');
const unavailable = (error: { code?: string; message?: string }) => error.code === 'PRECONDITION_FAILED' && /no longer available/.test(error.message ?? '');
const outside = (error: { message?: string }) => /outside profile/.test(error.message ?? '');

function shares(memberId: string) {
  return [{ shareId: 's1', members: [{ memberId, joinedAt: '2026-12-01T00:00:00.000Z' }] }];
}

function generations(file: string) {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { memberGenerations?: Array<{ ownerScope: string; memberId: string }> };
  return (parsed.memberGenerations ?? []).map(row => `${row.ownerScope}/${row.memberId}`).sort();
}

test('accounts sharing the U usage file write one at a time; the next account enters only after the old transaction exits', async t => {
  const h = harness(t);
  const order: string[] = [];
  const hold = gate();
  const first = h.writer.transact(h.host.usageFile, async tx => {
    const store = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: tx.check });
    await store.reconcileMemberGenerations('owner-u1', 'device-1', shares('m1'));
    await store.flush();
    tx.committed('u1-written');
    order.push('u1 committed');
    hold.enter();
    await hold.opened;
    order.push('u1 exiting');
    tx.check();
    return 'u1-written';
  });
  await hold.entered;
  h.switchOwner('u2');
  const second = h.writer.transact(h.host.usageFile, async tx => {
    order.push('u2 entered');
    const store = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: tx.check });
    await store.reconcileMemberGenerations('owner-u2', 'device-1', shares('m2'));
    await store.flush();
    return 'u2-written';
  });
  await Promise.resolve();
  assert.deepEqual(order, ['u1 committed']);
  assert.equal(h.writer.state().writers, 1);
  hold.open();
  const [old, next] = await Promise.all([first, second]);
  assert.deepEqual(order, ['u1 committed', 'u1 exiting', 'u2 entered']);
  assert.equal(old.value, 'u1-written');
  assert.throws(() => old.reply(), changed);
  assert.equal(next.reply(), 'u2-written');
  assert.deepEqual(generations(h.host.usageFile), ['owner-u1/m1', 'owner-u2/m2']);
  assert.deepEqual(h.writer.state(), { phase: 'open', generation: 0, writers: 0, lanes: 0 });
});

test('a transaction check is dead after the transaction exits, so a usage store still holding it cannot write', async t => {
  const h = harness(t);
  let kept!: () => void;
  await h.host.usageWriter()(async writable => {
    kept = writable;
    const store = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: writable });
    await store.reconcileMemberGenerations('owner-u1', 'device-1', shares('m1'));
    await store.flush();
  });
  const before = readFileSync(h.host.usageFile, 'utf8');
  assert.throws(() => kept(), changed);
  const late = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: kept });
  await assert.rejects(late.reconcileMemberGenerations('owner-u1', 'device-1', shares('m9')), changed);
  assert.equal(readFileSync(h.host.usageFile, 'utf8'), before);
});

test('membership settlement through the writer refuses its next write once the hold, owner, policy or profile admission moves', async t => {
  const moves: Array<[string, (h: ReturnType<typeof harness>) => void, (error: { code?: string; message?: string }) => boolean]> = [
    ['hold', h => h.hold(), unavailable],
    ['owner switch', h => h.switchOwner('u2'), changed],
    ['policy', h => { h.state.policy++; }, changed],
    ['endpoint scope', h => { h.state.scope = 'scope-endpoint-2'; }, changed],
    ['admission lost', h => { h.state.admissionLost = true; }, error => error.code === 'WRITE_LEASE_LOST'],
    ['admission replaced', h => h.replaceAdmission({ ...h.admission }), changed],
  ];
  for (const [label, move, expected] of moves) {
    const h = harness(t);
    let seen: unknown;
    const membership = createShareMembership({
      effects: {
        activeControllers: () => [], abortControllers: async () => undefined, purgeControllers: async () => undefined,
        pruneReshares: async () => undefined, reconcileLinked: async () => undefined, forgetDirect: async () => true,
        withWriter: async work => {
          try {
            await h.host.usageWriter()(async writable => work(() => { writable(); }));
          } catch (error) {
            seen = error;
            throw error;
          }
        },
      },
      ownerScope: 'owner-u1', deviceId: 'device-1', userDataDir: h.dir, signal: new AbortController().signal,
      current: () => true, invalidate() {},
      openUsage(check) {
        const store = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: check });
        return {
          ...store,
          async reconcileMemberGenerations(...args: Parameters<typeof store.reconcileMemberGenerations>) {
            move(h);
            return store.reconcileMemberGenerations(...args);
          },
        } as typeof store;
      },
    });
    const owned = [{ shareId: 's1', members: [{ memberId: 'm1', joinedAt: '2026-12-01T00:00:00.000Z', status: 'active', providerId: 'p' }] }];
    await assert.rejects(membership.events.prepareSnapshot(owned as never, { complete: true, current: () => true }), label);
    assert.ok(seen && expected(seen as never), `${label}: ${String((seen as Error)?.message)}`);
    assert.throws(() => readFileSync(h.host.usageFile, 'utf8'), /ENOENT/, label);
  }
});

test('borrowing is explicit: tx.borrow shares the open transaction, a second transaction on the same open file is refused, and work queued for after exit runs normally', async t => {
  const h = harness(t);
  let inner!: () => void;
  const later = gate();
  let queued!: Promise<unknown>;
  const outer = await h.writer.transact(h.host.usageFile, async tx => {
    const nested = await tx.borrow(async child => {
      inner = child.check;
      const store = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: child.check });
      await store.reconcileMemberGenerations('owner-u1', 'device-1', shares('m1'));
      await store.flush();
      return 'borrowed';
    });
    await assert.rejects(h.writer.transact(h.host.usageFile, async () => 'self-lock'), /already open here/);
    await assert.rejects(h.writer.transact(`${h.host.usageFile}.delta.json`, async () => 'delta-self-lock'), /already open here/);
    queued = later.opened.then(() => h.writer.transact(h.host.usageFile, async next => {
      const store = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: next.check });
      await store.reconcileMemberGenerations('owner-u1', 'device-1', shares('m2'));
      await store.flush();
      return 'after-exit';
    }));
    await assert.rejects(h.writer.close(), /inside a transaction/);
    tx.check();
    return nested.value;
  });
  assert.equal(outer.value, 'borrowed');
  assert.throws(() => inner(), changed);
  later.open();
  assert.equal(((await queued) as { value: string }).value, 'after-exit');
  let closedLater!: Promise<unknown>;
  await h.writer.transact(path.join(h.dir, 'other.json'), async () => {
    closedLater = later.opened.then(() => Promise.resolve()).then(() => h.writer.retire({ confirmRetired: () => true }));
  });
  assert.equal(await closedLater, 'handed');
  assert.deepEqual(generations(h.host.usageFile), ['owner-u1/m1', 'owner-u1/m2']);
  assert.equal(h.writer.state().lanes, 0);
});

test('a borrow keeps the borrowing document’s own view: a closed view cannot write through someone else’s transaction', async t => {
  const h = harness(t);
  const a = h.writer.openView();
  const b = h.writer.openView();
  const midway = gate();
  let wrote = 0;
  const run = h.writer.transact(h.host.usageFile, async tx => {
    const borrowed = await tx.borrow(async child => {
      child.check();
      midway.enter();
      await midway.opened;
      child.check();
      wrote++;
    }, { view: b });
    return borrowed;
  }, { view: a });
  await midway.entered;
  b.release();
  midway.open();
  await assert.rejects(run, changed);
  assert.equal(wrote, 0);
  await assert.rejects(h.writer.transact(h.host.usageFile, async tx => tx.borrow(async () => 'x', { view: b })), changed);
  assert.equal((await h.writer.transact(h.host.usageFile, async () => 'a-still-open', { view: a })).value, 'a-still-open');
});

test('files outside the profile, behind a symlinked directory or a symlinked file are refused before any write', async t => {
  const h = harness(t);
  const elsewhere = profile(t);
  mkdirSync(path.join(h.dir, 'remote-agent'), { recursive: true });
  symlinkSync(elsewhere, path.join(h.dir, 'linked'));
  writeFileSync(path.join(elsewhere, 'usage.json'), '{}');
  symlinkSync(path.join(elsewhere, 'usage.json'), path.join(h.dir, 'remote-agent', 'link.json'));
  symlinkSync(path.join(elsewhere, 'absent.json'), path.join(h.dir, 'remote-agent', 'dangling.json'));
  let ran = 0;
  for (const file of [path.join(elsewhere, 'usage.json'), path.join(h.dir, 'linked', 'usage.json'),
    path.join(h.dir, 'linked', 'missing', 'usage.json'), path.join(h.dir, 'remote-agent', 'link.json'), path.join(h.dir, 'remote-agent', 'dangling.json'), path.join(h.dir, '..', 'usage.json')]) {
    await assert.rejects(h.writer.transact(file, async () => { ran++; }), outside, file);
  }
  assert.equal(ran, 0);
  assert.equal(readFileSync(path.join(elsewhere, 'usage.json'), 'utf8'), '{}');
  const missing = path.join(h.dir, 'new', 'deeper', 'usage.json');
  assert.equal((await h.writer.transact(missing, async () => 'ok')).value, 'ok');
});

test('closing one document releases only its own view: its in-flight write stops while the other document and writers carry on', async t => {
  const h = harness(t);
  const a = h.writer.openView();
  const b = h.writer.openView();
  const aIn = gate();
  const bIn = gate();
  const aFile = path.join(h.dir, 'remote-agent', 'a.json');
  const aRun = h.writer.transact(aFile, async tx => {
    aIn.enter();
    await aIn.opened;
    assert.equal(tx.signal.aborted, true);
    tx.check();
  }, { view: a });
  const bRun = h.writer.transact(h.host.usageFile, async tx => {
    bIn.enter();
    await bIn.opened;
    assert.equal(tx.signal.aborted, false);
    tx.check();
    return 'b';
  }, { view: b });
  await Promise.all([aIn.entered, bIn.entered]);
  a.release();
  aIn.open();
  bIn.open();
  await assert.rejects(aRun, changed);
  const receipt = await bRun;
  assert.equal(receipt.reply(), 'b');
  assert.equal(b.isOpen(), true);
  assert.doesNotThrow(() => h.authority.capture().check());
  await assert.rejects(h.writer.transact(aFile, async () => 'late', { view: a }), changed);
  assert.equal((await h.writer.transact(aFile, async () => 'free')).value, 'free');
  const closing = await h.writer.transact(aFile, async () => 'done', { view: b });
  b.release();
  assert.throws(() => closing.reply(), changed);
});

test('a committed write is not redone and still replies when only the hold moved; uncommitted work fails and account changes refuse the reply', async t => {
  const h = harness(t);
  let runs = 0;
  const work = async (tx: ShareWriteTransaction<string>) => {
    runs++;
    const store = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: tx.check });
    await store.reconcileMemberGenerations('owner-u1', 'device-1', shares('m1'));
    await store.flush();
    tx.committed('settled');
    throw new Error('reply channel dropped after commit');
  };
  const grant = h.authority.capture();
  const receipt = await h.writer.transact(h.host.usageFile, work, { key: 'settle-1', issuedAt: 1 });
  assert.equal(receipt.value, 'settled');
  assert.equal(await h.writer.transact(h.host.usageFile, work, { key: 'settle-1', issuedAt: 1 }), receipt);
  assert.equal(runs, 1);
  h.hold();
  assert.throws(() => grant.deliver(), unavailable);
  assert.equal(receipt.reply(), 'settled');
  h.releaseHold();
  assert.throws(() => grant.deliver(), changed);
  assert.equal(receipt.reply(), 'settled');
  await assert.rejects(h.writer.transact(h.host.usageFile, async tx => {
    tx.check();
    throw new Error('network refused before commit');
  }), /network refused before commit/);
  h.hold();
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => 'blocked'), unavailable);
  h.releaseHold();
  const raced = await h.writer.transact(h.host.usageFile, async tx => {
    const store = createProviderShareUsageStore(h.host.usageFile, { transactionCheck: tx.check });
    await store.reconcileMemberGenerations('owner-u1', 'device-1', shares('m2'));
    await store.flush();
    h.hold();
    tx.committed('written-before-hold');
    tx.check();
    return 'unreachable';
  });
  assert.equal(raced.value, 'written-before-hold');
  h.releaseHold();
  assert.equal(raced.reply(), 'written-before-hold');
  const nested = await h.writer.transact<ShareWriteReceipt<string>>(h.host.usageFile, async tx => tx.borrow(async () => 'inner'));
  assert.equal(nested.value.reply(), 'inner');
  h.switchOwner('u2');
  assert.throws(() => receipt.reply(), changed);
  assert.throws(() => nested.value.reply(), changed);
  assert.deepEqual(generations(h.host.usageFile), ['owner-u1/m1', 'owner-u1/m2']);
});

test('retries with the same key join the transaction in flight instead of running twice; a key is per view and is rerun once its receipt can no longer be delivered', async t => {
  const h = harness(t);
  let runs = 0;
  const hold = gate();
  const slow = async (tx: ShareWriteTransaction<number>) => {
    const n = ++runs;
    hold.enter();
    await hold.opened;
    tx.check();
    return n;
  };
  const first = h.writer.transact(h.host.usageFile, slow, { key: 'usage-1', issuedAt: 1 });
  await hold.entered;
  const retry = h.writer.transact(h.host.usageFile, slow, { key: 'usage-1', issuedAt: 1 });
  hold.open();
  const [a, b] = await Promise.all([first, retry]);
  assert.equal(a, b);
  assert.equal(runs, 1);
  const view = h.writer.openView();
  assert.equal((await h.writer.transact(h.host.usageFile, slow, { key: 'usage-1', issuedAt: 1, view })).value, 2);
  const sameOwnerMoves: Array<[string, () => void]> = [
    ['policy', () => { h.state.policy++; }],
    ['lease reissued', () => { h.state.lease = { ...h.state.lease! }; }],
    ['authority invalidated', () => h.authority.invalidate()],
  ];
  for (const [label, move] of sameOwnerMoves) {
    move();
    const again = await h.writer.transact(h.host.usageFile, slow, { key: 'usage-1', issuedAt: 1 });
    assert.equal(again, a, label);
    assert.throws(() => again.reply(), changed, label);
  }
  assert.equal(runs, 2);
  h.switchOwner('u2');
  assert.equal((await h.writer.transact(h.host.usageFile, slow, { key: 'usage-1', issuedAt: 1 })).value, 3);
  let failures = 0;
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => { failures++; throw new Error('not committed'); }, { key: 'usage-2', issuedAt: 2 }), /not committed/);
  assert.equal((await h.writer.transact(h.host.usageFile, async () => 'retried', { key: 'usage-2', issuedAt: 2 })).value, 'retried');
  assert.equal(failures, 1);
});

test('the factory refuses an authority without a hold-independent delivery scope, and closing a view also cancels the timers its transaction registered', async t => {
  const h = harness(t);
  const bare = createShareWriteAuthority({
    lease: () => null, leaseProfile: () => h.dir, ownerStamp: () => ({ dataOwnerId: 'u1', ownerGeneration: 1 }),
    shareScope: () => null, holdGeneration: () => 0, policyGeneration: () => 0,
    isAuthenticated: () => true, isBoundaryPending: () => false, isProfileHeld: () => false,
  });
  assert.equal(bare.receiptScoped, false);
  assert.throws(() => createHostShareWriter({ authority: bare, admission: () => h.admission, userDataDir: h.dir }), /delivery scope/);
  const view = h.writer.openView();
  const running = gate();
  let cancelled = 0;
  const run = h.writer.transact(h.host.usageFile, async tx => {
    tx.onCancel(() => { cancelled++; });
    running.enter();
    await running.opened;
    tx.check();
  }, { view });
  await running.entered;
  view.release();
  assert.equal(cancelled, 1);
  running.open();
  await assert.rejects(run, changed);
});

test('handover closes new writes and old replies first, cancels in-flight work and timers, waits for the old writer, then lets the new generation take over', async t => {
  const h = harness(t);
  const order: string[] = [];
  const done = await h.writer.transact(h.host.usageFile, async () => 'before');
  const slow = gate();
  const leaving = gate();
  const inFlight = h.writer.transact(h.host.usageFile, async tx => {
    tx.onCancel(() => order.push('timer cancelled'));
    tx.signal.addEventListener('abort', () => order.push('in-flight aborted'));
    slow.enter();
    await leaving.opened;
    order.push('old writer exited');
    tx.check();
  });
  await slow.entered;
  const handing = h.writer.handover({
    stopOld: () => { order.push('old entries stopped'); },
    confirmRetired: () => { order.push('old writer confirmed gone'); return true; },
    takeOver: () => { order.push('new generation took over'); },
  });
  await Promise.resolve();
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => 'new'), changed);
  assert.throws(() => done.reply(), changed);
  await assert.rejects(h.writer.transact(path.join(h.dir, 'other.json'), async () => 'other'), changed);
  assert.deepEqual(order, ['in-flight aborted', 'timer cancelled', 'old entries stopped']);
  leaving.open();
  assert.equal(await handing, 'handed');
  await assert.rejects(inFlight, changed);
  assert.deepEqual(order, ['in-flight aborted', 'timer cancelled', 'old entries stopped', 'old writer exited',
    'old writer confirmed gone', 'new generation took over']);
  assert.equal((await h.writer.transact(h.host.usageFile, async () => 'after')).reply(), 'after');
  assert.equal(h.writer.state().generation, 1);
});

test('handover refuses and stays closed when the old writer does not exit in time, cannot be confirmed gone or the takeover fails; rollback never reopens', async t => {
  const h = harness(t);
  const stuck = gate();
  const deadline = gate();
  let confirmed = 0;
  const pinned = h.writer.transact(h.host.usageFile, async tx => {
    stuck.enter();
    await stuck.opened;
    tx.check();
  });
  await stuck.entered;
  const late = h.writer.handover({ deadline: deadline.opened, confirmRetired: () => { confirmed++; return true; } });
  deadline.open();
  assert.equal(await late, 'refused');
  assert.equal(confirmed, 0);
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => 'x'), changed);
  stuck.open();
  await assert.rejects(pinned, changed);
  let took = 0;
  assert.equal(await h.writer.handover({ confirmRetired: () => false, takeOver: () => { took++; } }), 'refused');
  assert.equal(await h.writer.handover({ confirmRetired: async () => { throw new Error('mixed version'); }, takeOver: () => { took++; } }), 'refused');
  assert.equal(await h.writer.handover({ confirmRetired: () => true, takeOver: () => { throw new Error('take failed'); } }), 'refused');
  assert.equal(took, 0);
  assert.equal(h.writer.state().phase, 'blocked');
  assert.equal(await h.writer.handover({ confirmRetired: () => true, takeOver: () => { took++; } }), 'handed');
  assert.equal(took, 1);
  assert.equal((await h.writer.transact(h.host.usageFile, async () => 'reopened')).value, 'reopened');
  const back: string[] = [];
  assert.equal(await h.writer.retire({ stopOld: () => { back.push('host stopped'); }, confirmRetired: () => { back.push('host gone'); return true; },
    takeOver: () => { back.push('desktop restored'); } }), 'handed');
  assert.deepEqual(back, ['host stopped', 'host gone', 'desktop restored']);
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => 'x'), changed);
  await h.writer.close();
  assert.equal(h.writer.state().phase, 'closed');
  assert.throws(() => h.writer.openView(), changed);
  assert.equal(await h.writer.handover({ confirmRetired: () => true }), 'refused');
});

test('the delivery scope ignores hold but follows owner, device, endpoint, policy and sign-in, and the writer stays dormant', () => {
  const lists = { authenticated: true, boundary: false, owner: 'owner-u1', endpoint: 'e1', policy: 0 };
  let device: string | null = 'device-1';
  const view = {
    isAuthenticated: () => lists.authenticated, isBoundaryPending: () => lists.boundary,
    shareOwnerKey: () => lists.owner, ownerLifetime: () => 'life-1', ownerScopeKey: () => lists.owner, authorityOwnerKey: () => lists.owner,
    endpoint: () => lists.endpoint, authRealm: () => 'realm', encryptedSharing: () => true, sharingPolicyGeneration: () => lists.policy,
  };
  const scope = shareDeliveryScope(view as never, { selfDeviceId: () => device });
  const first = scope();
  assert.ok(first);
  assert.equal(scope(), first);
  const moves: Array<[string, () => void, () => void]> = [
    ['owner', () => { lists.owner = 'owner-u2'; }, () => { lists.owner = 'owner-u1'; }],
    ['endpoint', () => { lists.endpoint = 'e2'; }, () => { lists.endpoint = 'e1'; }],
    ['policy', () => { lists.policy = 1; }, () => { lists.policy = 0; }],
    ['device', () => { device = 'device-2'; }, () => { device = 'device-1'; }],
  ];
  for (const [label, move, undo] of moves) {
    move();
    assert.notEqual(scope(), first, label);
    undo();
    assert.equal(scope(), first, label);
  }
  for (const gone of [() => { lists.authenticated = false; }, () => { lists.boundary = true; }, () => { device = null; }]) {
    gone();
    assert.equal(scope(), null);
    lists.authenticated = true; lists.boundary = false; device = 'device-1';
  }
  const root = path.join(import.meta.dirname, '..', '..');
  const users = readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-writer|providerShareWriterCore|createHostShareWriter/.test(readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(users.sort(), ['provider-share-activation.ts', 'provider-share-writer.ts'].map(file => path.join('assembly', file)));
});

test('a dangling directory link in the middle of the path, a linked delta file or a link swapped in mid-transaction never lets a write leave the profile', async t => {
  const h = harness(t);
  const elsewhere = profile(t);
  mkdirSync(path.join(h.dir, 'remote-agent'), { recursive: true });
  symlinkSync(path.join(elsewhere, 'later'), path.join(h.dir, 'remote-agent', 'pending'));
  let ran = 0;
  await assert.rejects(h.writer.transact(path.join(h.dir, 'remote-agent', 'pending', 'usage.json'), async () => { ran++; }), outside);
  await assert.rejects(h.writer.transact(path.join(h.dir, 'remote-agent', 'pending', 'deeper', 'usage.json'), async () => { ran++; }), outside);
  writeFileSync(path.join(elsewhere, 'delta.json'), '{}');
  symlinkSync(path.join(elsewhere, 'delta.json'), `${h.host.usageFile}.delta.json`);
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => { ran++; }), outside);
  assert.equal(ran, 0);
  rmSync(`${h.host.usageFile}.delta.json`);
  const swapped = path.join(h.dir, 'swapped', 'usage.json');
  await assert.rejects(h.writer.transact(swapped, async tx => {
    tx.check();
    mkdirSync(path.join(elsewhere, 'target'), { recursive: true });
    symlinkSync(path.join(elsewhere, 'target'), path.join(h.dir, 'swapped'));
    const store = createProviderShareUsageStore(swapped, { transactionCheck: tx.check });
    await store.reconcileMemberGenerations('owner-u1', 'device-1', shares('m1'));
    await store.flush();
  }), outside);
  assert.deepEqual(readdirSync(path.join(elsewhere, 'target')), []);
  const before = readdirSync(elsewhere, { recursive: true }).map(String).sort();
  const replaced = path.join(h.dir, 'replaced', 'usage.json');
  mkdirSync(path.dirname(replaced));
  await h.writer.transact(replaced, async tx => {
    tx.check();
    rmSync(path.dirname(replaced), { recursive: true });
    mkdirSync(path.dirname(replaced));
    const store = createProviderShareUsageStore(replaced, { transactionCheck: tx.check });
    await store.reconcileMemberGenerations('owner-u1', 'device-1', shares('m1'));
    await store.flush();
  });
  assert.deepEqual(generations(replaced), ['owner-u1/m1']);
  assert.deepEqual(readdirSync(elsewhere, { recursive: true }).map(String).sort(), before);
  const relinked = path.join(h.dir, 'relinked', 'usage.json');
  mkdirSync(path.dirname(relinked));
  mkdirSync(path.join(elsewhere, 'relinked'));
  await assert.rejects(h.writer.transact(relinked, async tx => {
    tx.check();
    rmSync(path.dirname(relinked), { recursive: true });
    symlinkSync(path.join(elsewhere, 'relinked'), path.dirname(relinked));
    const store = createProviderShareUsageStore(relinked, { transactionCheck: tx.check });
    await store.reconcileMemberGenerations('owner-u1', 'device-1', shares('m1'));
    await store.flush();
  }), outside);
  assert.deepEqual(readdirSync(path.join(elsewhere, 'relinked')), []);
});

test('a committed key evicted from the receipt cache is refused rather than replayed, while new keys and uncommitted retries still run', async t => {
  const h = harness(t);
  let firstRuns = 0;
  const first = await h.writer.transact(h.host.usageFile, async tx => {
    firstRuns++;
    tx.committed('first');
    throw new Error('reply lost');
  }, { key: 'op-0', issuedAt: 1 });
  assert.equal(first.value, 'first');
  for (let n = 1; n <= 130; n++) await h.writer.transact(h.host.usageFile, async () => n, { key: `op-${n}`, issuedAt: 1 + n });
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => { firstRuns++; return 'again'; }, { key: 'op-0', issuedAt: 1 }), /receipt expired/);
  assert.equal(firstRuns, 1);
  let tries = 0;
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => { tries++; throw new Error('not committed'); }, { key: 'op-new', issuedAt: 500 }), /not committed/);
  assert.equal((await h.writer.transact(h.host.usageFile, async () => { tries++; return 'retried'; }, { key: 'op-new', issuedAt: 500 })).value, 'retried');
  assert.equal(tries, 2);
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => 'no time', { key: 'op-x' } as never), /issuedAt/);
  assert.equal(await h.writer.handover({ confirmRetired: () => true }), 'handed');
  let replayed = 0;
  await assert.rejects(h.writer.transact(h.host.usageFile, async () => { replayed++; }, { key: 'op-new', issuedAt: 500 }), /receipt expired/);
  assert.equal(replayed, 0);
  assert.equal((await h.writer.transact(h.host.usageFile, async () => 'fresh', { key: 'op-new-gen', issuedAt: 900 })).value, 'fresh');
});

test('a timed-out handover round loses its credential at once: a late takeOver cannot install, the next round waits for old callbacks within its own deadline, and close returns on time', async t => {
  const h = harness(t);
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const events: string[] = [];
  const taking = gate();
  const deadline1 = gate();
  const one = h.writer.handover({
    deadline: deadline1.opened,
    confirmRetired: () => true,
    takeOver: async round => { taking.enter(); await taking.opened; events.push('one late takeOver'); round.assertCurrent(); events.push('one installed'); },
  });
  await taking.entered;
  deadline1.open();
  assert.equal(await one, 'refused');
  assert.equal(h.writer.state().phase, 'blocked');
  const deadline2 = gate();
  const two = h.writer.handover({ deadline: deadline2.opened, stopOld: () => { events.push('two stopOld'); }, confirmRetired: () => true });
  await tick();
  deadline2.open();
  assert.equal(await two, 'refused');
  const three = h.writer.handover({
    stopOld: () => { events.push('three stopOld'); },
    confirmRetired: () => true,
    takeOver: round => { round.assertCurrent(); events.push('three installed'); },
  });
  await tick();
  assert.equal(events.length, 0);
  taking.open();
  assert.equal(await three, 'handed');
  assert.deepEqual([...events], ['one late takeOver', 'three stopOld', 'three installed']);
  assert.equal(h.writer.state().phase, 'open');
  assert.equal((await h.writer.transact(h.host.usageFile, async () => 'after')).value, 'after');

  const stopping = gate();
  const deadline4 = gate();
  const four = h.writer.handover({
    deadline: deadline4.opened,
    stopOld: async round => { stopping.enter(); await stopping.opened; round.assertCurrent(); events.push('four stopped the new generation'); },
    confirmRetired: () => true,
  });
  await stopping.entered;
  deadline4.open();
  assert.equal(await four, 'refused');
  const five = h.writer.handover({
    stopOld: round => { round.assertCurrent(); events.push('five stopOld'); },
    confirmRetired: () => true,
    takeOver: round => { round.assertCurrent(); events.push('five installed'); },
  });
  await tick();
  assert.equal(events.length, 3);
  stopping.open();
  assert.equal(await five, 'handed');
  assert.deepEqual(events.slice(3), ['five stopOld', 'five installed']);

  const hanging = gate();
  const six = h.writer.handover({
    confirmRetired: () => true,
    takeOver: async round => { hanging.enter(); await hanging.opened; round.assertCurrent(); events.push('six installed'); },
  });
  await hanging.entered;
  const deadline7 = gate();
  let seven = 0;
  const queued = h.writer.handover({
    deadline: deadline7.opened,
    stopOld: () => { seven++; }, confirmRetired: () => { seven++; return true; }, takeOver: () => { seven++; },
  });
  deadline7.open();
  assert.equal(await queued, 'refused');
  assert.equal(seven, 0);
  const deadline8 = gate();
  const closing = h.writer.close(deadline8.opened);
  await tick();
  deadline8.open();
  assert.equal(await closing, 'refused');
  assert.equal(h.writer.state().phase, 'closed');
  hanging.open();
  assert.equal(await six, 'refused');
  assert.equal(events.includes('six installed'), false);
  assert.equal(h.writer.state().phase, 'closed');
  assert.equal(await h.writer.handover({ confirmRetired: () => true }), 'refused');
});

test('when a close deadline passes, the writer closes and every handover credential dies at once, so an older takeOver resuming then cannot install; a close refused inside a transaction never shuts the writer later', async t => {
  const h = harness(t);
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const closeBy = gate();
  const taking = gate();
  let installed = false;
  let refusedAt: string | undefined;
  const older = h.writer.handover({
    confirmRetired: () => true,
    takeOver: async round => {
      taking.enter();
      await closeBy.opened;
      await null;
      await null;
      try {
        round.assertCurrent();
        installed = true;
      } catch (error) {
        refusedAt = h.writer.state().phase;
        throw error;
      }
    },
  });
  await taking.entered;
  const closing = h.writer.close(closeBy.opened);
  closeBy.open();
  assert.equal(await older, 'refused');
  assert.equal(installed, false);
  assert.equal(refusedAt, 'closed');
  assert.equal(await closing, 'refused');
  assert.equal(h.writer.state().phase, 'closed');
  assert.throws(() => h.writer.openView(), changed);

  const other = harness(t);
  const later = gate();
  await other.writer.transact(other.host.usageFile, async () => {
    await assert.rejects(other.writer.close(later.opened), /inside a transaction/);
  });
  later.open();
  await tick();
  assert.equal(other.writer.state().phase, 'open');
  assert.equal((await other.writer.transact(other.host.usageFile, async () => 'still open')).value, 'still open');
});

test('closing a borrowing document cancels only its borrowed work and timers, frees the file lane, and an outer cancel reaches borrowed work', async t => {
  const h = harness(t);
  const a = h.writer.openView();
  const b = h.writer.openView();
  const inBorrow = gate();
  const events: string[] = [];
  const outer = h.writer.transact(h.host.usageFile, async tx => {
    tx.onCancel(() => events.push('outer timer cancelled'));
    await assert.rejects(tx.borrow(async child => {
      child.onCancel(() => events.push('borrowed timer cancelled'));
      inBorrow.enter();
      await new Promise<void>(resolve => child.signal.addEventListener('abort', () => resolve(), { once: true }));
      child.check();
    }, { view: b }), changed);
    assert.equal(tx.signal.aborted, false);
    tx.check();
    return 'outer done';
  }, { view: a });
  await inBorrow.entered;
  b.release();
  assert.equal((await outer).value, 'outer done');
  assert.deepEqual(events, ['borrowed timer cancelled']);
  assert.equal(h.writer.state().lanes, 0);
  const inner = gate();
  const cascade: string[] = [];
  const running = h.writer.transact(h.host.usageFile, async tx => tx.borrow(async child => {
    child.onCancel(() => cascade.push('borrowed timer cancelled'));
    inner.enter();
    await new Promise<void>(resolve => child.signal.addEventListener('abort', () => resolve(), { once: true }));
    cascade.push('borrowed aborted');
    child.check();
  }));
  await inner.entered;
  assert.equal(await h.writer.handover({ confirmRetired: () => true }), 'handed');
  await assert.rejects(running, changed);
  assert.deepEqual(cascade, ['borrowed timer cancelled', 'borrowed aborted']);
});

test('the delivery scope ports stay structurally compatible with the share snapshot sources the wiring will pass in', () => {
  const lists = (sources: HostShareSnapshotSources['lists']): ShareDeliveryScopeLists => sources;
  const owned = (sources: HostShareSnapshotSources['owned']): ShareDeliveryScopeOwned => sources;
  assert.equal(typeof lists, 'function');
  assert.equal(typeof owned, 'function');
});
