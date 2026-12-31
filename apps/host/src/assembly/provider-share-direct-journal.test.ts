import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  createProviderShareUsageStore, type ProviderShareDirectReceiptRoute as Route,
} from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { ShareDirectJournalScope } from '../agent/wave4/providerShareDirectJournalCore.js';
import { createHostShareDirectJournal } from './provider-share-direct-journal.js';

async function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'usage.json');
  const route: Route = {
    ownerScope: 'global:owner-1', ownerDeviceId: 'owner-pc', shareId: 'share-1', memberId: 'guest-1',
    guestDeviceId: 'guest-pc', sessionId: 'task-1', executorDeviceId: 'member-pc-1',
    executorProviderId: 'local-openai', agentKind: 'codex', providerId: 'openai',
    memberKey: 'device:member-1', model: 'gpt', memberJoinedAt: 'first',
    generation: randomUUID(), expiresAt: Date.now() + 30 * 60_000,
  };
  const { ownerScope, ownerDeviceId, shareId, memberId, providerId, guestDeviceId, sessionId, generation } = route;
  const access = { shareId, memberId, providerId };
  const receipt = {
    op: 'direct-usage' as const, shareId, memberId, guestDeviceId, sessionId, generation,
    usageId: randomUUID(), agentKind: 'codex' as const,
    samples: [{ model: 'gpt', turns: 1, inputTokens: 7, outputTokens: 3,
      cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
  };
  const state = { owner: 1, writer: 1, policy: 1, guest: 1, allowed: true, complete: true, executor: true };
  const calls: string[] = [];
  const tickets = new Set<string>();
  function issue(generation: string = randomUUID()) {
    tickets.add(generation);
    return { generation, expiresAt: Date.now() + 60_000, settleRegistration(saved: boolean) {
      if (saved) tickets.delete(generation);
    } };
  }
  const controller = new AbortController();
  const capture = (key: 'owner' | 'writer' | 'guest') => {
    const current = state[key];
    return () => { if (current !== state[key]) throw new Error(key + ' changed'); };
  };
  const open = (transactionCheck?: () => void) => createProviderShareUsageStore(file, { transactionCheck });
  const scope: ShareDirectJournalScope = {
    ownerScope, ownerDeviceId, signal: controller.signal, openUsage: open,
    captureOwner: () => capture('owner'), captureWritable: () => capture('writer'),
    policyRevision: () => state.policy, targetAllowed: () => state.allowed, executorAllowed: () => state.executor,
    standbyLimit: () => 2,
    lifecycle: {
      captureExecutionGuest: () => ({ access, assertCurrent: capture('guest') }),
      complete: () => state.complete ? [] : null,
    },
    access: { guestAccess: () => access, modelAllowed: () => true },
    withWriter: work => work(capture('writer')),
    transport: {
      async renew() {
        calls.push('renew');
        return issue();
      },
      async grant(_, epoch) { calls.push('grant-' + epoch); },
      async revoke(r) { calls.push('revoke-' + r.generation); },
      async revokePair() { calls.push('pair'); },
      async disarm() { calls.push('disarm'); },
      async forget() { calls.push('forget'); return true; },
    },
  };
  await open().reconcileMemberGenerations(ownerScope, ownerDeviceId, [{ shareId, members: [{ memberId, joinedAt: 'first' }] }]);
  const save = async (r: Route, commit = true) => {
    const store = open();
    await store.registerDirectReceiptRoute(r);
    if (commit) await store.commitDirectReceiptRoute(r);
  };
  const active = () => open().listActiveDirectReceiptRoutes(ownerScope);
  const tokens = () => open().memberTokenSnapshot(new Set([shareId]), providerId, memberId).models;
  return { issue, tickets, scope, route, state, receipt, calls, controller, open, save, active, tokens, ...createHostShareDirectJournal(scope) };
}

test('journal assembly has no production importers or installed writer', () => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') &&
    /provider-share-direct-journal|createHostShareDirectJournal|createShareDirectJournalCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(readers.sort(), ['agent/wave4/providerShareDirectJournalCore.ts',
    'assembly/provider-share-direct-journal.ts', 'assembly/provider-share-guest-runtime.ts'].map(file => path.normalize(file)));
});

test('acknowledges historical receipts once after a restart and a route switch', async t => {
  const f = await fixture(t);
  const { route, receipt } = f;
  await f.save(route);
  await f.save({ ...route, generation: randomUUID(), executorDeviceId: 'other' });
  await f.journal.reconcile();
  await assert.rejects(f.direct.usage('other', receipt));
  await f.direct.usage(route.executorDeviceId, receipt);
  await createHostShareDirectJournal(f.scope).direct.usage(route.executorDeviceId, receipt);
  assert.deepEqual(f.tokens(), [{ model: 'gpt', tokens: 10 }]);
});

test('recovers an interrupted renewal by writing the new lease before grant and committing after delivery', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const provisional = { ...f.route, generation: randomUUID() };
  await f.save(provisional, false);
  assert.equal(await f.journal.restore(f.route), null);
  await assert.rejects(f.direct.usage(f.route.executorDeviceId, { ...f.receipt, generation: f.active()[1]!.generation }));
  await Promise.all([f.journal.reconcile(), f.journal.reconcile()]);
  assert.deepEqual(f.calls, ['revoke-' + provisional.generation, 'renew', 'grant-3']);
  assert.equal(f.active().length, 1);
  const current = await f.journal.restore(f.route);
  assert.ok(current?.committedAt);
  assert.notEqual(current.generation, f.route.generation);
});

for (const phase of ['owner', 'guest', 'policy', 'writer'] as const) {
  test('invalidates a pending renewal after a change of ' + phase, async t => {
    const f = await fixture(t);
    await f.save(f.route);
    await f.save({ ...f.route, generation: randomUUID() }, false);
    f.scope.transport.grant = async () => { f.state[phase]++; };
    await assert.rejects(f.journal.reconcile());
    assert.equal(f.active().filter(row => row.committedAt).length, 1);
    assert.equal(await f.journal.restore(f.route), null);
  });
}

test('retains cleanup ownership in membership and pins the pending id before sending', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  await f.open().enqueueDirectCleanup(f.route.ownerScope, () => true);
  const target = f.open().pendingDirectCleanupFor(f.route.ownerScope, f.route)!;
  const send = (row: typeof target) => f.membership.forgetDirect(row, () => {}, f.controller.signal);
  assert.equal(await send({ ...target, pendingId: randomUUID() }), false);
  assert.equal(await send(target), true);
  assert.deepEqual(f.calls, ['forget']);
  assert.deepEqual(f.open().pendingDirectCleanupFor(f.route.ownerScope, target), target);
});

test('a revoke while the usage ledger is being written prevents the receipt from landing', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.scope.openUsage = check => {
    const store = f.open(check);
    const flush = store.flush;
    store.flush = async () => {
      f.state.executor = false;
      await flush();
    };
    return store;
  };
  await assert.rejects(f.direct.usage(f.route.executorDeviceId, f.receipt));
  assert.deepEqual(f.tokens(), []);
});

test('a late removal after opening the route cannot deliver a stale session', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.scope.withWriter = async work => {
    await work(() => {});
    f.state.guest++;
  };
  await assert.rejects(f.journal.restore(f.route));
});

test('a lost roster defers retirement without revoking an unknown guest', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.state.complete = false;
  f.state.allowed = false;
  await f.journal.reconcile();
  assert.deepEqual(f.calls, []);
  assert.equal(f.active().length, 1);
});

test('a missing model port does not imply authorization loss and cannot start remote cleanup', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  delete f.scope.access.modelAllowed;
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.calls, []);
  assert.equal(f.active().length, 1);
});

test('unavailable group member invalidates a lease without revoking a sibling grant', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const sibling = { ...f.route, sessionId: 'task-2', generation: randomUUID() };
  await f.save(sibling);
  f.scope.targetAllowed = route => route.sessionId === sibling.sessionId;
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['revoke-' + f.route.generation]);
  assert.deepEqual(f.active().map(r => r.sessionId), ['task-2']);
  assert.equal((await f.journal.restore(sibling))?.generation, sibling.generation);
});

test('only a changed standby limit disarms the standby and leaves the active task intact', async t => {
  const f = await fixture(t);
  await f.save({ ...f.route, standbyLimit: 3 });
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['disarm']);
  assert.equal(f.active().length, 1);
});

test('an offline executor cannot delay server revocation and its journal remains retryable', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.state.allowed = false;
  f.scope.transport.revoke = async () => { f.calls.push('attempt'); throw new Error('offline'); };
  await assert.rejects(f.journal.reconcile());
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['attempt', 'pair']);
  assert.equal(f.active().length, 1);
});

test('disallowed models cannot restore a committed lease', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.scope.access.modelAllowed = () => false;
  assert.equal(await f.journal.restore(f.route), null);
});

test('old member generation and pending cleanup cannot be restored', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  await f.open().enqueueDirectCleanup(f.route.ownerScope, () => true);
  assert.equal(await f.journal.restore(f.route), null);
});

test('an invalid writer cannot acknowledge a request just because the writer adapter returned', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.scope.withWriter = async () => {};
  await assert.rejects(f.direct.usage(f.route.executorDeviceId, f.receipt));
  assert.deepEqual(f.tokens(), []);
});

test('changing only writer permission after receipt commit still acknowledges the durable receipt', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.scope.withWriter = async work => {
    await work(() => {});
    f.state.writer++;
  };
  await f.direct.usage(f.route.executorDeviceId, f.receipt);
  assert.deepEqual(f.tokens(), [{ model: 'gpt', tokens: 10 }]);
});

test('member cleanup cannot acknowledge an old forget after a change in the pending id', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const { ownerScope } = f.route;
  await f.open().enqueueDirectCleanup(ownerScope, () => true);
  const target = f.open().pendingDirectCleanupFor(ownerScope, f.route)!;
  f.scope.transport.forget = async (device, request, guard) => {
    guard.check();
    assert.equal(device, target.executorDeviceId);
    assert.ok('directGuest' in request);
    assert.equal(request.directGuest.forgetId, target.pendingId);
    assert.equal(request.directGuest.cleanupEpoch, target.cleanupEpoch);
    await f.open().acknowledgeDirectCleanup(target);
    return true;
  };
  assert.equal(await f.membership.forgetDirect(target, () => {}, f.controller.signal), false);
});

test('owner, task and pair queues isolate concurrent sessions and release on failure', async t => {
  const f = await fixture(t);
  const { queue } = f.journal;
  for (const lane of [queue.task, queue.pair]) {
    const events: string[] = [];
    const gate = Promise.withResolvers<void>();
    const one = lane(f.route, async () => {
      events.push('one');
      await gate.promise;
      throw new Error('stop');
    });
    const two = lane({ ...f.route }, async () => { events.push('two'); });
    await lane({ ...f.route, ownerScope: 'other' }, async () => { events.push('other'); });
    assert.deepEqual(events, ['one', 'other']);
    gate.resolve();
    await assert.rejects(one, /stop/);
    await two;
    assert.equal(events.at(-1), 'two');
  }
});

test('a failed handoff to another executor preserves the last committed session', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const next = { ...f.route, generation: randomUUID(), executorDeviceId: 'second' };
  await f.save(next, false);
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['revoke-' + next.generation, 'pair']);
  assert.equal((await f.journal.restore(f.route))?.generation, f.route.generation);
});

test('blocked access during a pending handoff still revokes both executors', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  await f.save({ ...f.route, generation: randomUUID(), executorDeviceId: 'second' }, false);
  f.state.allowed = false;
  await f.journal.reconcile();
  assert.deepEqual(f.active(), []);
  assert.equal(f.calls.filter(value => value === 'pair').length, 2);
});

test('cleanup epoch mismatch does not contact a replacement executor', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  await f.open().enqueueDirectCleanup(f.route.ownerScope, () => true);
  const target = f.open().pendingDirectCleanupFor(f.route.ownerScope, f.route)!;
  const accepted = await f.membership.forgetDirect({ ...target, cleanupEpoch: target.cleanupEpoch + 1 },
    () => {}, f.controller.signal);
  assert.equal(accepted, false);
  assert.deepEqual(f.calls, []);
});

for (const kind of ['hold', 'roster', 'stop', 'offline'] as const) {
  test('forget reply is discarded after ' + kind, async t => {
    const f = await fixture(t);
    await f.save(f.route);
    await f.open().enqueueDirectCleanup(f.route.ownerScope, () => true);
    const target = f.open().pendingDirectCleanupFor(f.route.ownerScope, f.route)!;
    let roster = true;
    const stop = new AbortController();
    f.scope.transport.forget = async () => {
      if (kind === 'hold') f.state.writer++;
      if (kind === 'roster') roster = false;
      if (kind === 'stop') stop.abort();
      return kind !== 'offline';
    };
    const result = f.membership.forgetDirect(target, () => { assert.ok(roster); }, stop.signal);
    if (kind === 'offline') assert.equal(await result, false);
    else await assert.rejects(result);
    assert.equal(f.open().pendingDirectCleanupFor(f.route.ownerScope, f.route)?.pendingId, target.pendingId);
  });
}

test('a returned lease cannot reuse a previous grant generation', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const pending = { ...f.route, generation: randomUUID() };
  await f.save(pending, false);
  f.scope.transport.renew = async () => f.issue(f.route.generation);
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.calls, ['revoke-' + pending.generation]);
});

test('standby-only routes cannot be recovered with a different concurrency limit', async t => {
  const f = await fixture(t);
  await f.save({ ...f.route, standbyOnly: true, standbyLimit: 3 });
  assert.equal(await f.journal.restore(f.route), null);
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['revoke-' + f.route.generation, 'pair']);
});

test('a receipt revoked after durable commit cannot be delivered to a new owner', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.scope.withWriter = async work => {
    await work(() => {});
    f.state.owner++;
  };
  await assert.rejects(f.direct.usage(f.route.executorDeviceId, f.receipt));
  assert.deepEqual(f.tokens(), [{ model: 'gpt', tokens: 10 }]);
});

for (const cause of ['write', 'reply', 'after commit'] as const) {
  test('compensates the exact uncommitted generation after failure of ' + cause, async t => {
    const f = await fixture(t);
    await f.save(f.route);
    const previous = { ...f.route, generation: randomUUID() };
    await f.save(previous, false);
    const issued = randomUUID();
    f.scope.transport.renew = async () => f.issue(issued);
    f.scope.transport.grant = async () => {
      if (cause === 'reply') throw new Error('offline');
    };
    f.scope.openUsage = check => {
      const store = f.open(check);
      const commit = store.commitDirectReceiptRoute;
      store.commitDirectReceiptRoute = async input => {
        if (cause === 'after commit') await commit(input);
        throw new Error('commit failed');
      };
      return store;
    };
    await assert.rejects(f.journal.reconcile());
    if (cause === 'after commit') {
      assert.equal((await f.journal.restore(f.route))?.generation, issued);
      assert.ok(!f.calls.includes('revoke-' + issued));
      assert.ok(!f.calls.includes('pair'));
    } else {
      assert.deepEqual(f.calls, ['revoke-' + previous.generation, 'revoke-' + issued]);
      assert.ok(f.active().some(row => row.generation === f.route.generation && row.committedAt !== undefined));
      assert.ok(f.active().every(row => row.generation !== issued));
    }
  });
}

test('failed renewal backoff does not suppress a new withdrawal', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  await f.save({ ...f.route, generation: randomUUID() }, false);
  f.scope.transport.renew = async () => { throw new Error('renew failed'); };
  await assert.rejects(f.journal.reconcile());
  f.state.allowed = false;
  await f.journal.reconcile();
  assert.deepEqual(f.active(), []);
  assert.ok(f.calls.includes('pair'));
});

test('no second grant is sent before recovering an offline compensation on restart', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const pending = { ...f.route, generation: randomUUID() };
  await f.save(pending, false);
  const issued = randomUUID();
  f.scope.transport.renew = async () => f.issue(issued);
  f.scope.transport.grant = async () => { throw new Error('response lost'); };
  f.scope.transport.revoke = async r => {
    if (r.generation === issued) throw new Error('offline');
  };
  await assert.rejects(f.journal.reconcile());
  assert.ok(f.active().some(r => r.generation === issued && !r.committedAt));
  const restarted = createHostShareDirectJournal(f.scope);
  f.scope.transport.renew = async () => f.issue();
  let granted = false;
  f.scope.transport.grant = async () => { granted = true; };
  await assert.rejects(restarted.journal.reconcile());
  assert.equal(granted, false);
});

test('healthy sessions share a single ledger read per sweep', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  await f.save({ ...f.route, sessionId: 'other', generation: randomUUID() });
  let opens = 0;
  f.scope.openUsage = check => {
    opens++;
    return f.open(check);
  };
  await f.journal.reconcile();
  assert.equal(opens, 1);
  assert.deepEqual(f.calls, []);
});

test('receiver cannot change the destination of a queued receipt', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const gate = Promise.withResolvers<void>();
  f.scope.withWriter = async work => {
    await gate.promise;
    await work(() => {});
  };
  const result = f.direct.usage(f.route.executorDeviceId, f.receipt);
  f.receipt.samples[0]!.inputTokens = 400;
  gate.resolve();
  await result;
  assert.deepEqual(f.tokens(), [{ model: 'gpt', tokens: 10 }]);
});

test('stopping an owner while a receipt waits for its writer prevents a commit', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.scope.withWriter = async work => {
    f.controller.abort();
    await work(() => {});
  };
  await assert.rejects(f.direct.usage(f.route.executorDeviceId, f.receipt));
  assert.deepEqual(f.tokens(), []);
});

test('a failed pair withdrawal leaves the executor revocation retryable', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  f.state.allowed = false;
  f.scope.transport.revokePair = async () => { throw new Error('unreachable'); };
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.calls, ['revoke-' + f.route.generation]);
  assert.equal(f.active().length, 1);
});

test('pending cleanup cannot be sent after the roster changes before dispatch', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  await f.open().enqueueDirectCleanup(f.route.ownerScope, () => true);
  const target = f.open().pendingDirectCleanupFor(f.route.ownerScope, f.route)!;
  let current = true;
  f.scope.transport.forget = async (_, __, guard) => {
    current = false;
    guard.check();
    f.calls.push('sent');
    return true;
  };
  await assert.rejects(f.membership.forgetDirect(target, () => { assert.ok(current); }, f.controller.signal));
  assert.deepEqual(f.calls, []);
});

for (const reason of ['guest', 'executor', 'target', 'model', 'standby'] as const) {
  test('compensates an issued generation before registration after a change of ' + reason, async t => {
    const f = await fixture(t);
    const route = reason === 'standby' ? { ...f.route, standbyOnly: true as const, standbyLimit: 2 } : f.route;
    await f.save(route);
    const provisional = { ...route, generation: randomUUID() };
    await f.save(provisional, false);
    const issued = randomUUID();
    const pairs: string[] = [];
    Object.assign(f.scope.transport, { async renew() {
      if (reason === 'guest') {
        f.state.guest++;
        f.scope.access.guestAccess = () => null;
      }
      if (reason === 'executor') f.state.executor = false;
      if (reason === 'target') f.state.allowed = false;
      if (reason === 'model') f.scope.access.modelAllowed = () => false;
      if (reason === 'standby') f.scope.standbyLimit = () => 1;
      return { generation: issued, expiresAt: Date.now() + 60_000 };
    } });
    f.scope.transport.revokePair = async row => { pairs.push(row.generation); };
    await assert.rejects(f.journal.reconcile());
    assert.deepEqual(pairs, [issued]);
    assert.deepEqual(f.calls, ['revoke-' + provisional.generation]);
    assert.ok(!f.active().some(row => row.generation === issued));
  });
}

test('failed renewal leaves a committed generation on the same pair authorized', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const provisional = { ...f.route, generation: randomUUID() };
  await f.save(provisional, false);
  const issued = randomUUID();
  f.scope.transport.renew = async () => f.issue(issued);
  f.scope.transport.grant = async () => { throw new Error('offline'); };
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.calls, ['revoke-' + provisional.generation, 'revoke-' + issued]);
  assert.ok(f.active().some(row => row.generation === f.route.generation && row.committedAt !== undefined));
});

test('a provisional replacement on a second device keeps the committed standby available', async t => {
  const f = await fixture(t);
  const standby = { ...f.route, standbyOnly: true as const, standbyLimit: 2 };
  await f.save(standby);
  const replacement = { ...standby, generation: randomUUID(), executorDeviceId: 'second' };
  await f.save(replacement, false);
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['revoke-' + replacement.generation, 'pair']);
  assert.equal((await f.journal.restore(standby))?.generation, standby.generation);
});

for (const reason of ['cleanup', 'revocation', 'handoff', 'limit', 'expiry', 'membership'] as const) {
  test('restore refuses a stale ledger snapshot after ' + reason, async t => {
    const f = await fixture(t);
    const route = reason === 'limit' ? { ...f.route, standbyOnly: true as const, standbyLimit: 2 } : f.route;
    await f.save(route);
    let changed = false;
    f.scope.withWriter = async work => {
      await work(() => {});
      if (changed) return;
      changed = true;
      if (reason === 'cleanup') await f.open().enqueueDirectCleanup(route.ownerScope, () => true);
      if (reason === 'revocation') await f.open().markDirectReceiptRouteRevoked(route);
      if (reason === 'handoff') await f.save({ ...route, generation: randomUUID(), executorDeviceId: 'other' });
      if (reason === 'limit') f.scope.standbyLimit = () => 1;
      if (reason === 'expiry') t.mock.method(Date, 'now', () => route.expiresAt);
      if (reason === 'membership') {
        await f.open().reconcileMemberGenerations(route.ownerScope, route.ownerDeviceId, [{
          shareId: route.shareId, members: [{ memberId: route.memberId, joinedAt: 'rejoined' }],
        }]);
      }
    };
    assert.equal(await f.journal.restore(route), null);
  });
}

for (const phase of ['writer', 'owner', 'policy'] as const) {
  test('returns the unregistered cleanup to the original issuer after losing ' + phase, async t => {
    const f = await fixture(t);
    await f.save(f.route);
    const provisional = { ...f.route, generation: randomUUID() };
    await f.save(provisional, false);
    const settled: boolean[] = [];
    f.scope.transport.renew = async () => {
      f.state[phase]++;
      return { generation: randomUUID(), expiresAt: Date.now() + 60_000,
        settleRegistration(saved: boolean) { settled.push(saved); } };
    };
    await assert.rejects(f.journal.reconcile());
    assert.deepEqual(settled, [false]);
    assert.deepEqual(f.calls, ['revoke-' + provisional.generation]);
  });
}

test('registered recovery transfers cleanup to the ledger before grant', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  await f.save({ ...f.route, generation: randomUUID() }, false);
  const issued = randomUUID();
  const settled: boolean[] = [];
  f.scope.transport.renew = async () => ({
    generation: issued, expiresAt: Date.now() + 60_000,
    settleRegistration(saved: boolean) {
      assert.ok(f.active().some(row => row.generation === issued && row.committedAt === undefined));
      settled.push(saved);
    },
  });
  f.scope.transport.grant = async () => { assert.deepEqual(settled, [true]); };
  await f.journal.reconcile();
  assert.deepEqual(settled, [true]);
  assert.equal((await f.journal.restore(f.route))?.generation, issued);
});

test('a completed standby replacement retires the previous pairing', async t => {
  const f = await fixture(t);
  const first = { ...f.route, standbyOnly: true as const, standbyLimit: 2 };
  const next = { ...first, generation: randomUUID(), executorDeviceId: 'second' };
  await f.save(first);
  await f.save(next);
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['revoke-' + first.generation, 'pair']);
  assert.equal((await f.journal.restore(first))?.generation, next.generation);
});

test('an ineligible standby is retired even with a pending handoff', async t => {
  const f = await fixture(t);
  const first = { ...f.route, standbyOnly: true as const, standbyLimit: 2 };
  await f.save(first);
  await f.save({ ...first, generation: randomUUID(), executorDeviceId: 'second' }, false);
  f.scope.standbyLimit = () => 1;
  await f.journal.reconcile();
  assert.deepEqual(f.active(), []);
  assert.equal(f.calls.filter(c => c === 'pair').length, 2);
});

test('failed recovery still revokes the issued pair when the original route loses access', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const provisional = { ...f.route, generation: randomUUID() };
  await f.save(provisional, false);
  const issued = randomUUID();
  const pairs: string[] = [];
  f.scope.transport.renew = async () => f.issue(issued);
  f.scope.transport.revokePair = async row => { pairs.push(row.generation); };
  f.scope.transport.grant = async () => { f.state.allowed = false; };
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(pairs, [issued]);
  assert.deepEqual(f.calls, ['revoke-' + provisional.generation, 'revoke-' + issued]);
});

test('recovery protects a different session even if the original session lost its target', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const sibling = { ...f.route, sessionId: 'sibling', generation: randomUUID() };
  await f.save(sibling);
  const provisional = { ...f.route, generation: randomUUID() };
  await f.save(provisional, false);
  const issued = randomUUID();
  f.scope.transport.renew = async () => f.issue(issued);
  f.scope.transport.grant = async () => {
    f.scope.targetAllowed = row => row.sessionId === sibling.sessionId;
  };
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.calls, ['revoke-' + provisional.generation, 'revoke-' + issued]);
  assert.equal((await f.journal.restore(sibling))?.generation, sibling.generation);
});

test('an unfinished third handoff keeps only the most recently committed standby', async t => {
  const f = await fixture(t);
  const first = { ...f.route, standbyOnly: true as const, standbyLimit: 2 };
  const second = { ...first, generation: randomUUID(), executorDeviceId: 'second' };
  await f.save(first);
  await f.save(second);
  await f.save({ ...first, generation: randomUUID(), executorDeviceId: 'third' }, false);
  await f.journal.reconcile();
  assert.deepEqual(f.active().map(row => row.generation), [second.generation]);
  assert.equal(f.calls.filter(c => c === 'pair').length, 2);
});

test('the provisional generation may not be used as the renewed grant', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const pending = { ...f.route, generation: randomUUID() };
  await f.save(pending, false);
  f.scope.transport.renew = async () => f.issue(pending.generation);
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.calls, ['revoke-' + pending.generation]);
  assert.equal(f.active().length, 2);
});

for (const phase of ['owner', 'policy', 'writer'] as const) {
  test('the ledger keeps cleanup if registration was durable before losing ' + phase, async t => {
    const f = await fixture(t);
    await f.save(f.route);
    await f.save({ ...f.route, generation: randomUUID() }, false);
    const issued = randomUUID();
    const settled: boolean[] = [];
    f.scope.transport.renew = async () => {
      f.scope.withWriter = async work => {
        await work(() => {});
        f.state[phase]++;
      };
      return { generation: issued, expiresAt: Date.now() + 60_000,
        settleRegistration(saved: boolean) { settled.push(saved); } };
    };
    await assert.rejects(f.journal.reconcile());
    assert.ok(f.active().some(row => row.generation === issued && row.committedAt === undefined));
    assert.deepEqual(settled, [true]);
    assert.ok(!f.calls.some(call => call.startsWith('grant-')));
  });
}

test('renewed standby is checked again after registering and before sending', async t => {
  const f = await fixture(t);
  const standby = { ...f.route, standbyOnly: true as const, standbyLimit: 2 };
  await f.save(standby);
  await f.save({ ...standby, generation: randomUUID() }, false);
  const issued = randomUUID();
  f.scope.transport.renew = async () => {
    f.scope.withWriter = async work => {
      await work(() => {});
      f.scope.standbyLimit = () => 1;
    };
    return f.issue(issued);
  };
  await assert.rejects(f.journal.reconcile());
  assert.ok(!f.calls.some(call => call.startsWith('grant-')));
  assert.ok(f.calls.includes('pair'));
  assert.ok(!f.active().some(row => row.generation === issued));
});

test('a renewal without a cleanup ticket cannot reach the executor or replace a live pairing', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const pending = { ...f.route, generation: randomUUID() };
  await f.save(pending, false);
  const generation = randomUUID();
  Object.assign(f.scope.transport, { async renew() { return { generation, expiresAt: Date.now() + 60_000 }; } });
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.calls, ['revoke-' + pending.generation]);
  assert.ok(!f.active().some(row => row.generation === generation));
});

test('a rejected registration leaves exactly one outstanding issuer ticket', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  await f.save({ ...f.route, generation: randomUUID() }, false);
  const generation = randomUUID();
  f.scope.transport.renew = async () => {
    f.state.allowed = false;
    return f.issue(generation);
  };
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual([...f.tickets], [generation]);
  assert.ok(!f.calls.includes('pair'));
});

async function missingTicket(t: TestContext) {
  const f = await fixture(t);
  await f.save(f.route);
  await f.save({ ...f.route, generation: randomUUID() }, false);
  const generation: string = randomUUID();
  const pairs: string[] = [];
  Object.assign(f.scope.transport, { async renew() {
    f.state.allowed = false;
    return { generation, expiresAt: Date.now() + 60_000 };
  } });
  f.scope.transport.revokePair = async (row, guard) => {
    guard.check();
    pairs.push(row.generation);
    if (pairs.length === 1) throw new Error('offline');
  };
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(pairs, [generation]);
  for (const row of f.active()) await f.open().markDirectReceiptRouteRevoked(row);
  return { ...f, generation, pairs };
}

test('a failed fallback retries the precise unregistered generation without any remaining ledger row', async t => {
  const f = await missingTicket(t);
  await f.journal.reconcile();
  await f.journal.reconcile();
  assert.deepEqual(f.pairs, [f.generation, f.generation]);
});

test('an outstanding fallback cannot revoke through a replacement login', async t => {
  const f = await missingTicket(t);
  f.state.owner++;
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.pairs, [f.generation]);
});

test('an outstanding fallback waits for the writer before retrying', async t => {
  const f = await missingTicket(t);
  f.scope.captureWritable = () => () => { throw new Error('hold'); };
  await assert.rejects(f.journal.reconcile(), /hold/);
  assert.deepEqual(f.pairs, [f.generation]);
  f.scope.captureWritable = () => () => {};
  await f.journal.reconcile();
  assert.deepEqual(f.pairs, [f.generation, f.generation]);
});

test('a replacement active session still protects its pair during a fallback retry', async t => {
  const f = await missingTicket(t);
  f.state.allowed = true;
  const next = { ...f.route, generation: randomUUID() };
  await f.save(next);
  await f.journal.reconcile();
  assert.deepEqual(f.pairs, [f.generation]);
  await f.open().markDirectReceiptRouteRevoked(next);
  await f.journal.reconcile();
  assert.deepEqual(f.pairs, [f.generation, f.generation]);
});

test('disarming is acknowledged once and restore no longer advertises the old limit', async t => {
  const f = await fixture(t);
  await f.save({ ...f.route, standbyLimit: 3 });
  await f.journal.reconcile();
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['disarm']);
  f.scope.standbyLimit = () => 3;
  const restored = await f.journal.restore(f.route);
  assert.equal(restored?.generation, f.route.generation);
  assert.equal(restored?.standbyLimit, undefined);
});

test('disarming tracks the generation without masking a replacement', async t => {
  const f = await fixture(t);
  await f.save({ ...f.route, standbyLimit: 3 });
  await f.journal.reconcile();
  const next = { ...f.route, generation: randomUUID(), standbyLimit: 3 };
  await f.save(next);
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['disarm', 'disarm']);
  assert.equal((await f.journal.restore(next))?.generation, next.generation);
  assert.equal((await f.journal.restore(next))?.standbyLimit, undefined);
});

test('failed disarming is not acknowledged', async t => {
  const f = await fixture(t);
  await f.save({ ...f.route, standbyLimit: 3 });
  f.scope.transport.disarm = async () => { throw new Error('offline'); };
  await assert.rejects(f.journal.reconcile());
  assert.equal((await f.journal.restore(f.route))?.standbyLimit, 3);
});

test('a disarmed standby cannot be rearmed by renewal after a policy round trip', async t => {
  const f = await fixture(t);
  const route = { ...f.route, standbyLimit: 3 };
  await f.save(route);
  await f.journal.reconcile();
  f.scope.standbyLimit = () => 3;
  await f.save({ ...route, generation: randomUUID() }, false);
  const grants: Route[] = [];
  f.scope.transport.grant = async row => { grants.push(row); };
  await f.journal.reconcile();
  assert.equal(grants.length, 1);
  assert.equal(grants[0]?.standbyLimit, undefined);
  assert.equal(f.tickets.size, 0);
});

test('a second fallback failure does not block unrelated withdrawals', async t => {
  const f = await missingTicket(t);
  const other = { ...f.route, sessionId: 'elsewhere', executorDeviceId: 'other', generation: randomUUID() };
  await f.save(other);
  f.scope.transport.revokePair = async row => {
    f.pairs.push(row.generation);
    if (row.generation === f.generation) throw new Error('offline');
  };
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.pairs, [f.generation, f.generation, other.generation]);
  assert.equal(f.active().length, 0);
});

test('fallback retries expire with their exact lease', async t => {
  const f = await missingTicket(t);
  const later = Date.now() + 120_000;
  t.mock.method(Date, 'now', () => later);
  await f.journal.reconcile();
  assert.deepEqual(f.pairs, [f.generation]);
});

test('missing issuer tickets cannot cause the old generation to be compensated', async t => {
  const f = await fixture(t);
  await f.save(f.route);
  const pending = { ...f.route, generation: randomUUID() };
  await f.save(pending, false);
  Object.assign(f.scope.transport, { async renew() {
    f.state.allowed = false;
    return f.route;
  } });
  await assert.rejects(f.journal.reconcile());
  assert.deepEqual(f.calls, ['revoke-' + pending.generation]);
});

test('a disarm acknowledgement does not apply to another session', async t => {
  const f = await fixture(t);
  const first = { ...f.route, standbyLimit: 3 };
  const second = { ...first, sessionId: 'task-2' };
  await f.save(first);
  await f.journal.reconcile();
  await f.save(second);
  assert.equal((await f.journal.restore(second))?.standbyLimit, 3);
  await f.journal.reconcile();
  assert.deepEqual(f.calls, ['disarm', 'disarm']);
});

async function protectedFallback(t: TestContext, expiresAt: number) {
  let tick = performance.now();
  t.mock.method(performance, 'now', () => tick);
  const f = await fixture(t);
  await f.save(f.route);
  await f.save({ ...f.route, generation: randomUUID() }, false);
  const pairs: string[] = [];
  const pending: string[] = [];
  const renew = f.scope.transport.renew;
  f.scope.transport.revokePair = async (row, guard) => {
    guard.check();
    pairs.push(row.generation);
  };
  Object.assign(f.scope.transport, { async renew() {
    const generation = randomUUID();
    pending.push(generation);
    return { generation, expiresAt };
  } });
  const retry = () => {
    tick += 400_000;
    return f.journal.reconcile();
  };
  await assert.rejects(f.journal.reconcile());
  assert.equal(pending.length, 1);
  assert.equal(await f.journal.restore(f.route), null);
  assert.equal(pairs.length, 0);
  return { ...f, pending, pairs, renew, retry };
}

for (const expiry of ['future', 'nonfinite']) {
  test('protected cleanup permits fresh recovery with ' + expiry + ' expiry', async t => {
    const f = await protectedFallback(t, expiry === 'future' ? Date.now() + 600_000 : Infinity);
    f.scope.transport.renew = f.renew;
    await f.retry();
    const restored = await f.journal.restore(f.route);
    assert.ok(restored?.committedAt);
    assert.notEqual(restored.generation, f.route.generation);
    assert.notEqual(restored.generation, f.pending[0]);
    assert.equal(f.calls.filter(c => c.startsWith('grant-')).length, 1);
    assert.equal(f.pairs.length, 0);
    for (const row of f.active()) await f.open().markDirectReceiptRouteRevoked(row);
    await f.journal.reconcile();
    await f.journal.reconcile();
    assert.deepEqual(f.pairs, f.pending);
  });
}

test('distinct missing tickets survive recovery until the protected pair retires', async t => {
  const f = await protectedFallback(t, Date.now() + 600_000);
  await assert.rejects(f.retry());
  assert.equal(f.pending.length, 2);
  f.scope.transport.renew = f.renew;
  await f.retry();
  assert.ok((await f.journal.restore(f.route))?.committedAt);
  assert.equal(f.pairs.length, 0);
  for (const row of f.active()) await f.open().markDirectReceiptRouteRevoked(row);
  await f.journal.reconcile();
  await f.journal.reconcile();
  assert.deepEqual(f.pairs, f.pending);
});

test('recovery refuses a generation still awaiting protected cleanup', async t => {
  const f = await protectedFallback(t, Date.now() + 600_000);
  f.scope.transport.renew = async () => f.issue(f.pending[0]);
  await assert.rejects(f.retry());
  assert.deepEqual([...f.tickets], f.pending);
  assert.equal(await f.journal.restore(f.route), null);
  assert.equal(f.pairs.length, 0);
  assert.ok(!f.calls.some(c => c.startsWith('grant-')));
});
