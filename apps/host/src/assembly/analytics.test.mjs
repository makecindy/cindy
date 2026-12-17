import assert from 'node:assert/strict';
import test from 'node:test';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { reportingWindowId } from '../../../desktop/src/main/product-token-usage/enrollmentCore.ts';
import { analyticsFamily } from './analytics.ts';

function fixture(t) {
  const owner = { dataOwnerId: 'member', ownerGeneration: 1 };
  const state = { hold: 0, allowed: true, generation: null, steps: [], baseline: 'new' };
  const db = {
    exec: async (sql, args, check) => { check(); if (sql.startsWith('INSERT')) state.generation = args[0]; },
    query: async () => [{ day: '2026-01-01', provider: 'private', billing: 'unknown', model: 'private',
      harness: 'unknown', ordinary: 10, output: 0, cacheRead: 0, cacheWrite: 0 }],
    queryOne: async () => ({ generation: state.generation }),
  };
  setCurrentDbClient(db, 'member');
  t.after(() => clearCurrentDbClient());
  const applied = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  state.call = async (op) => {
    state.steps.push(op.step);
    if (op.step === 'apply') return { ticket: op.ticket, baseline: state.baseline };
    if (op.step === 'drain') return op.ticket;
    applied.resolve(op.enrollment);
    return receipt.promise;
  };
  const bindings = analyticsFamily.bind({ localDbAdmission: { readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false, profileHoldGeneration: () => state.hold, assertWritable() {} },
    analyticsReporter: { allowed: () => state.allowed, version: () => '1.0', call: async (peer, op) => {
      assert.equal(peer, 'desktop'); return state.call(op);
    } } });
  const request = (channel = 'analytics:consent-accept', expected = owner) => bindings[channel](
    [{ peer: 'desktop', ticket: 'gesture' }], { owner: { ...expected }, signal: new AbortController().signal });
  return { owner, state, applied, receipt, request };
}

test('confirmed consent creates the account baseline and returns only after reporter application', async t => {
  for (const channel of ['analytics:consent-accept', 'analytics:legal-terms-accept']) {
    assert.equal(findHostIpcEntry(channel), undefined);
  }
  for (const channel of ['analytics:settings-reset-enabled', 'analytics:settings-set-enabled']) {
    const entry = findHostIpcEntry(channel);
    assert.equal(entry?.nativeOnly, true);
    assert.deepEqual(entry.audience, ['local']);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.sender, 'trusted-app-renderer');
    assert.equal(entry.access, 'write');
  }
  const { state, applied, receipt, request } = fixture(t);
  let done = false;
  const pending = request().then(() => { done = true; });
  const enrollment = await applied.promise;
  assert.equal(done, false);
  assert.equal(state.generation, reportingWindowId(enrollment.account.secret));
  assert.equal(JSON.stringify(enrollment).includes('private'), false);
  assert.equal(Object.keys(enrollment.legacy.baseline).length, 1);
  receipt.resolve('gesture');
  await pending;
  state.baseline = state.generation;
  await request('analytics:settings-reset-enabled');
  assert.equal(state.generation, state.baseline);
});

test('a missing reporter receipt, withdrawal, empty owner and hold during drain are fenced', async t => {
  const { owner, state, applied, receipt, request } = fixture(t);
  await assert.rejects(request('analytics:consent-accept', { ...owner, dataOwnerId: null }));
  state.allowed = false;
  await assert.rejects(request(), /permission changed/);
  assert.equal(state.generation, null);
  state.baseline = null;
  const pending = request();
  assert.equal(await applied.promise, undefined);
  receipt.resolve('stale');
  await assert.rejects(pending, /did not apply/);
  state.call = async op => {
    assert.equal(op.step, 'drain');
    state.hold++;
    return op.ticket;
  };
  await assert.rejects(request(), /ownership changed/);
  assert.equal(state.generation, null);
});
