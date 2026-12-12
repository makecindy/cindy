import test from 'node:test';
import assert from 'node:assert/strict';
import { createPluginPublisherConfirmStage5, type PublisherConfirmRequester } from './plugin-publisher-confirm-stage5.js';
import type { PluginPublisherConfirmRequest } from '../../../desktop/src/main/plugin-publisher/confirmBridge.js';
import type { PublisherAudienceContext } from '../../../desktop/src/shared/pluginPublisher.js';

const facts = { orgSlug: 'acme', orgName: 'Acme', ghostId: 'weather', name: 'Weather', version: '1.2.0', sizeBytes: 2048 };
const ipcCode = (code: string) => (error: unknown) => (error as { code?: unknown }).code === code;

function fixture() {
  const sent: Array<{ document: object; request: PluginPublisherConfirmRequest }> = [];
  let delivered = true;
  const executor = createPluginPublisherConfirmStage5({
    send(document, request) {
      sent.push({ document, request });
      return delivered;
    },
  });
  const lease = { revoked: false };
  const requester = (overrides: Partial<PublisherConfirmRequester> = {}): PublisherConfirmRequester => ({
    document: overrides.document ?? primary,
    owner: overrides.owner ?? { dataOwnerId: 'account', ownerGeneration: 3 },
    lease: overrides.lease ?? lease,
    assertCurrent: overrides.assertCurrent ?? (() => { if (lease.revoked) throw Error('write lease revoked'); }),
  });
  const primary = {};
  const lastRequestId = () => sent.at(-1)!.request.requestId;
  return { executor, requester, primary, lease, sent, lastRequestId, undeliverable: () => { delivered = false; } };
}

test('a confirmation is resolved only by the requesting document, owner generation and lease', async () => {
  const f = fixture();
  const decision = f.executor.confirmer(f.requester())(facts);
  const requestId = f.lastRequestId();
  assert.equal(f.sent[0].document, f.primary);
  assert.deepEqual(f.sent[0].request.ownerStamp, { dataOwnerId: 'account', ownerGeneration: 3 });
  const resolve = f.executor['plugin-publisher:resolve-confirm'];
  assert.deepEqual(resolve(f.requester({ document: {} }), { requestId, confirmed: true }), { handled: false });
  assert.deepEqual(resolve(f.requester({ owner: { dataOwnerId: 'account', ownerGeneration: 4 } }), { requestId, confirmed: true }), { handled: false });
  assert.deepEqual(resolve(f.requester({ owner: { dataOwnerId: 'other', ownerGeneration: 3 } }), { requestId, confirmed: true }), { handled: false });
  assert.deepEqual(resolve(f.requester({ lease: {} }), { requestId, confirmed: true }), { handled: false });
  assert.deepEqual(resolve(f.requester({ assertCurrent: () => { throw Error('reply scope closed'); } }), { requestId, confirmed: true }), { handled: false });
  assert.deepEqual(resolve(f.requester(), { requestId: 'unknown', confirmed: true }), { handled: false });
  assert.deepEqual(resolve(f.requester(), { requestId, confirmed: true }), { handled: true });
  assert.deepEqual(await decision, { confirmed: true });
  assert.deepEqual(resolve(f.requester(), { requestId, confirmed: false }), { handled: false });
});

test('reply parameters follow the window contract and only editable audiences keep the chosen visibility', async () => {
  const f = fixture();
  const resolve = f.executor['plugin-publisher:resolve-confirm'];
  assert.throws(() => resolve(f.requester(), null), ipcCode('INVALID_PARAMS'));
  assert.throws(() => resolve(f.requester(), { requestId: '', confirmed: true }), ipcCode('INVALID_PARAMS'));
  assert.throws(() => resolve(f.requester(), { requestId: 'r'.repeat(129), confirmed: true }), ipcCode('INVALID_PARAMS'));
  assert.throws(() => resolve(f.requester(), { requestId: 'r', visibilityAudience: { type: 'everyone' } }), ipcCode('INVALID_PARAMS'));
  const editable: PublisherAudienceContext = { kind: 'editable', isNew: true, current: { type: 'all' },
    initial: { type: 'matchAny' }, members: [], unresolved: [] };
  const chosen = { type: 'matchAny' as const, roles: ['design'] };
  const open = f.executor.confirmer(f.requester())(facts, undefined, editable);
  assert.deepEqual(resolve(f.requester(), { requestId: f.lastRequestId(), confirmed: true, visibilityAudience: chosen }), { handled: true });
  assert.deepEqual(await open, { confirmed: true, visibilityAudience: chosen });
  const locked = f.executor.confirmer(f.requester())(facts);
  assert.deepEqual(resolve(f.requester(), { requestId: f.lastRequestId(), confirmed: 'yes', visibilityAudience: chosen }), { handled: true });
  assert.deepEqual(await locked, { confirmed: false });
});

test('pending confirmations settle as declined when the document closes, the lease is revoked or the owner resets', async () => {
  const f = fixture();
  const resolve = f.executor['plugin-publisher:resolve-confirm'];
  const other = {};
  const closing = f.executor.confirmer(f.requester())(facts);
  const closingId = f.lastRequestId();
  const elsewhere = f.executor.confirmer(f.requester({ document: other }))(facts);
  f.executor.closeDocument(f.primary);
  assert.deepEqual(await closing, { confirmed: false });
  assert.deepEqual(resolve(f.requester(), { requestId: closingId, confirmed: true }), { handled: false });
  f.executor.cancelAll();
  assert.deepEqual(await elsewhere, { confirmed: false });
  const revoked = f.executor.confirmer(f.requester())(facts);
  const revokedId = f.lastRequestId();
  f.lease.revoked = true;
  f.executor.revokeStale();
  assert.deepEqual(await revoked, { confirmed: false });
  assert.deepEqual(resolve(f.requester(), { requestId: revokedId, confirmed: true }), { handled: false });
  f.lease.revoked = false;
  const replyAfterRevoke = f.executor.confirmer(f.requester())(facts);
  const replyId = f.lastRequestId();
  f.lease.revoked = true;
  const stale = f.requester({ assertCurrent: () => {} });
  assert.deepEqual(resolve(stale, { requestId: replyId, confirmed: true }), { handled: false });
  assert.deepEqual(await replyAfterRevoke, { confirmed: false });
  f.lease.revoked = false;
  const revokedOnArrival = f.executor.confirmer(f.requester())(facts);
  assert.deepEqual(resolve(f.requester(), { requestId: f.lastRequestId(), confirmed: true }), { handled: true });
  f.lease.revoked = true;
  assert.deepEqual(await revokedOnArrival, { confirmed: false });
  await assert.rejects(f.executor.confirmer(f.requester())(facts), /write lease revoked/);
});

test('aborted, undelivered and revoked-on-arrival confirmations never accept a late reply', async () => {
  const f = fixture();
  const resolve = f.executor['plugin-publisher:resolve-confirm'];
  const abort = new AbortController();
  const aborted = f.executor.confirmer(f.requester())(facts, abort.signal);
  const abortedId = f.lastRequestId();
  abort.abort();
  assert.deepEqual(await aborted, { confirmed: false });
  assert.deepEqual(resolve(f.requester(), { requestId: abortedId, confirmed: true }), { handled: false });
  assert.deepEqual(await f.executor.confirmer(f.requester())(facts, abort.signal), { confirmed: false });
  const sentBefore = f.sent.length;
  f.undeliverable();
  assert.deepEqual(await f.executor.confirmer(f.requester())(facts), { confirmed: false });
  assert.equal(f.sent.length, sentBefore + 1);
  assert.deepEqual(resolve(f.requester(), { requestId: f.lastRequestId(), confirmed: true }), { handled: false });
});

test('a reply that arrives after both the request and its caller went stale still declines the pending confirmation', async () => {
  const f = fixture();
  const resolve = f.executor['plugin-publisher:resolve-confirm'];
  let settled: unknown;
  const pending = f.executor.confirmer(f.requester())(facts).then(decision => { settled = decision; });
  const requestId = f.lastRequestId();
  f.lease.revoked = true;
  assert.deepEqual(resolve(f.requester(), { requestId, confirmed: true }), { handled: false });
  await new Promise(done => setImmediate(done));
  assert.deepEqual(settled, { confirmed: false });
  assert.deepEqual(resolve(f.requester(), { requestId, confirmed: true }), { handled: false });
  await pending;
});
