import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureUserDataDir, configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createHostWriteAdmission, releaseFailure } from '../agent/profile-hold.js';
import { billingFamily } from '../assembly/billing.js';
import { createHostReplyScopes } from '../assembly/manifest.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import type { HostIpcBinding } from './index.js';

const key = 'User.Intent:1234_Mixed-case';
const purchase = { offerCode: 'top_up', purchaseOptionId: 'opt' };
const intent = { idempotencyKey: key, request: purchase };
const order = { orderId: 'order_1' };
const change = { planChangeId: 'change_1' };
const cases: [string, unknown, string, string, boolean][] = [
  ['create-topup', intent, 'POST', '/api/billing/credit-topup/orders', true],
  ['refresh-topup', order, 'POST', '/api/billing/orders/order_1/refresh', false],
  ['cancel-topup', order, 'POST', '/api/billing/orders/order_1/cancel', false],
  ['retry-topup', { ...order, idempotencyKey: key }, 'POST', '/api/billing/orders/order_1/retry', true],
  ['create-subscription', intent, 'POST', '/api/billing/subscriptions', true],
  ['cancel-current-subscription', undefined, 'DELETE', '/api/billing/subscription', false],
  ['resume-current-subscription', undefined, 'POST', '/api/billing/subscription/resume', false],
  ['refresh-subscription-purchase', { purchaseAttemptId: 'a' }, 'POST', '/api/billing/subscriptions/purchases/a/refresh', false],
  ['quote-plan-change', { targetOfferCode: 'top_up', idempotencyKey: key }, 'POST', '/api/billing/subscription/plan-change-quotes', true],
  ['confirm-plan-change', change, 'POST', '/api/billing/subscription/plan-changes/change_1/confirm', false],
  ['refresh-plan-change', change, 'POST', '/api/billing/subscription/plan-changes/change_1/refresh', false],
  ['cancel-plan-change', change, 'DELETE', '/api/billing/subscription/plan-changes/change_1', false],
  ['redeem-gift-card', { code: 'G0Q7-3456-789A-BCDE' }, 'POST', '/api/gift-cards/redeem', false],
  ['create-gift-card-order', { idempotencyKey: key, request: { ...purchase, quantity: 1, faceCode: 'classic', senderName: 'Test' } },
    'POST', '/api/billing/gift-card/orders', true],
];
const receipt = { ...order, productCode: 'credit_topup', offerCode: 'top_up', amount: '20', currency: 'cny', status: 'PENDING',
  paymentAction: { type: 'REDIRECT', url: 'https://checkout.stripe.com/c/pay/test_fixture', expiresAt: '2026-07-24T12:00:00.000Z' },
  createdAt: '2026-07-23T12:00:00.000Z', updatedAt: '2026-07-23T12:00:00.000Z' };

test('billing writes fence the dispatch, preserve intent keys and deliver committed receipts to their owner', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-billing-write-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(path.join(root, 'profile'));
  configureAppDataDir(path.join(root, 'app'));
  commitVolatileAppSession('cloud', 'owner-a');
  const token = () => 'synthetic-billing-token';
  let owner = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
  let held = true;
  let generation = 1;
  const { assertWritable } = createHostWriteAdmission(() => held ? releaseFailure() : null, () => false);
  let beforeDispatch = () => {};
  let afterDispatch = () => {};
  let status = 502;
  const calls: { method?: string; path: string; key: string | null }[] = [];
  const browser = t.mock.method(childProcess, 'spawn', () => { throw new Error('Host browser launch'); });
  syncBuiltinESMExports();
  t.after(() => { browser.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, admit: () => void) => {
    beforeDispatch();
    admit();
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'Bearer synthetic-billing-token');
    calls.push({ path: new URL(url).pathname, method: init.method, key: headers.get('idempotency-key') });
    afterDispatch();
    return Response.json(status === 200 ? receipt : { error: { code: 'UPSTREAM', message: 'fixture' } }, { status });
  });
  const upstream = createHostServerApi({ token, locale: () => 'en', refresh: async () => assert.fail('unexpected refresh'),
    invalidate: async () => assert.fail('unexpected invalidation') });
  const retries: Array<number | undefined> = [];
  const request: typeof upstream = (url, options) => {
    retries.push(options.transientGatewayRetries);
    return upstream(url, options);
  };
  const assembly = testAssemblyContext({ billing: { request, token, membershipKind: () => 'personal', now: Date.now,
    baseUrl: () => 'http://127.0.0.1', shareBaseUrl: () => '', readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false, profileHoldGeneration: () => generation, assertWritable } });
  let bound = 0;
  const originals = billingFamily.bind(assembly);
  const bindings: Record<string, HostIpcBinding> = {};
  for (const [channel, fn] of Object.entries(originals)) bindings[channel] = (...args) => { bound++; return fn(...args); };
  const route = createHostIpcRoute({ instanceId: 'billing', entries: HOST_IPC_FAMILIES.billing, bindings,
    assertWritable, readOwnerStamp: () => owner, captureReplyScope: createHostReplyScopes(assembly) });
  const send = (name: string, payload: unknown) => {
    const channel = 'billing:' + name;
    const entry = findHostIpcEntry(channel);
    assert.ok(entry, channel);
    assert.equal(entry.access, 'write');
    assert.equal(entry.sender, 'trusted-main-window-main-frame');
    return route.handle({ channel, caller: 'local-api:billing', headers: { 'x-cindy-host-instance': 'billing',
      'x-cindy-ipc-contract': hostIpcFingerprint(entry) }, body: { args: payload === undefined ? [] : [payload], owner } });
  };
  for (const [name, payload] of cases) {
    const result = await send(name, payload);
    assert.equal(result.status, 409, name);
    assert.equal(result.body.error.reason, 'HOST_PROFILE_RELEASE_FAILED');
  }
  assert.equal(bound, 0);
  assert.equal(calls.length, 0);
  held = false;
  generation++;
  for (const [name, payload, method, path, keyed] of cases) {
    const start: number = calls.length;
    const result = await send(name, payload);
    assert.ok(result.status !== 200 || result.body.result?.ok === false, name);
    assert.deepEqual(calls.slice(start), [{ method, path, key: keyed ? key : null }], name);
  }
  assert.deepEqual(retries, cases.map(() => 0));
  const count = calls.length;
  beforeDispatch = () => { generation++; };
  assert.equal((await send('create-topup', intent)).status, 409);
  beforeDispatch = () => { owner = { dataOwnerId: 'owner-b', ownerGeneration: 4 }; };
  assert.equal((await send('create-topup', intent)).status, 409);
  assert.equal(calls.length, count);

  beforeDispatch = () => {};
  status = 200;
  afterDispatch = () => { held = true; generation++; };
  const completed = await send('create-topup', intent);
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.equal(completed.body.result.orderId, order.orderId);
  assert.equal(completed.body.result.paymentAction.url, receipt.paymentAction.url);
  const settle = await completed.prepareReply!();
  assert.equal(settle().status, 200);
  assert.equal(calls.length, count + 1);
  assert.equal(calls.at(-1)?.key, key);
  held = false;
  afterDispatch = () => { owner = { dataOwnerId: 'owner-c', ownerGeneration: 5 }; };
  const changed = await send('create-topup', intent);
  assert.equal(changed.status, 409);
  assert.equal(changed.body.result, undefined);
  assert.equal(settle().status, 409);
  assert.equal(calls.length, count + 2);
  assert.equal(browser.mock.callCount(), 0);
});
