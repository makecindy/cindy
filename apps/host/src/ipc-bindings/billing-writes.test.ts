import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BILLING_CURRENCY } from '../../../desktop/src/shared/billingCurrency.js';
import { initLogger } from '../../../desktop/src/main/logger.js';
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
const gift = { cardId: 'card_1', faceCode: 'classic' };
const email = 'gift@example.invalid';
const refund = { sourceType: 'GIFT_CARD', sourceId: 'order_1', reason: 'fixture-refund-reason' };
const invoice = { sourceType: 'CREDIT_TOPUP', sourceId: 'order_1', titleType: 'company', title: 'Fixture Company',
  deliveryEmail: 'invoice@example.invalid', taxId: '91310000MA1K4ABC2X', contactName: 'Fixture Contact', contactPhone: '123456789' };
const portalUrl = 'https://billing.stripe.com/p/session/fixture_private';
const clearCode = 'G012-3456-789A-BCDE';
const forms: [name: string, payload: unknown, endpoint: string, body?: unknown][] = [
  ['reveal-purchased-gift-card', gift, '/api/gift-cards/purchased/card_1/code'],
  ['send-purchased-gift-card-email', { cardId: gift.cardId, email: ' ' + email }, '/api/gift-cards/purchased/card_1/email', { email }],
  ['create-refund-request', refund, '/api/billing/refund-requests', refund],
  ['cancel-refund-request', { requestId: 'refund/2' }, '/api/billing/refund-requests/refund%2F2/cancel'],
  ['create-tax-invoice', invoice, '/api/billing/tax-invoices', invoice],
  ['cancel-tax-invoice', { invoiceId: 'invoice_1' }, '/api/billing/tax-invoices/invoice_1/cancel'],
  ['open-subscription-portal', undefined, '/api/billing/subscription/portal'],
];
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
for (const [name, payload, endpoint] of forms) cases.push([name, payload, 'POST', endpoint, false]);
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
  let response: unknown = receipt;
  let errorCode = 'UPSTREAM';
  const bodies: unknown[] = [];
  const routeLogs: unknown[] = [];
  let membership = 'personal';
  const calls: { method?: string; path: string; key: string | null }[] = [];
  const browser = t.mock.method(childProcess, 'spawn', () => { throw new Error('Host browser launch'); });
  syncBuiltinESMExports();
  t.after(() => { browser.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, admit: () => void) => {
    beforeDispatch();
    admit();
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'Bearer synthetic-billing-token');
    bodies.push(init.body ? JSON.parse(String(init.body)) : undefined);
    calls.push({ path: new URL(url).pathname, method: init.method, key: headers.get('idempotency-key') });
    afterDispatch();
    return Response.json(status === 200 ? response : { error: { code: errorCode, message: 'fixture-private-upstream' } }, { status });
  });
  const upstream = createHostServerApi({ token, locale: () => 'en', refresh: async () => assert.fail('unexpected refresh'),
    invalidate: async () => assert.fail('unexpected invalidation') });
  const retries: Array<number | undefined> = [];
  const request: typeof upstream = (url, options) => {
    retries.push(options.transientGatewayRetries);
    return upstream(url, options);
  };
  const assembly = testAssemblyContext({ billing: { request, token, membershipKind: () => membership, now: Date.now,
    baseUrl: () => 'http://127.0.0.1', shareBaseUrl: () => 'https://share.example.invalid', readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false, profileHoldGeneration: () => generation, assertWritable } });
  let bound = 0;
  const originals = billingFamily.bind(assembly);
  const bindings: Record<string, HostIpcBinding> = {};
  for (const [channel, fn] of Object.entries(originals)) bindings[channel] = (...args) => { bound++; return fn(...args); };
  const route = createHostIpcRoute({ instanceId: 'billing', entries: HOST_IPC_FAMILIES.billing, bindings,
    log: (event: unknown) => routeLogs.push(event), assertWritable, readOwnerStamp: () => owner, captureReplyScope: createHostReplyScopes(assembly) });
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
  assert.deepEqual(bodies.slice(-forms.length), forms.map(([, , , body]) => body));
  const beforeForms = calls.length;
  membership = 'organization';
  for (const [name, payload] of forms) assert.equal((await send(name, payload)).body.error.code, 'PERMISSION_DENIED');
  membership = 'personal';
  assert.equal(calls.length, beforeForms);
  status = 200;
  response = { code: clearCode, privateDetail: 'fixture-private-upstream' };
  assert.deepEqual((await send('reveal-purchased-gift-card', gift)).body.result, {
    code: clearCode, claimUrl: 'https://share.example.invalid/gift?face=classic#' + clearCode,
  });
  status = 429;
  errorCode = 'GIFT_CARD_EMAIL_COOLDOWN';
  assert.deepEqual((await send('send-purchased-gift-card-email', { cardId: gift.cardId, email })).body.result,
    { ok: false, reason: 'COOLDOWN', retryAt: null });
  status = 401;
  for (const [name, payload] of forms) assert.equal((await send(name, payload)).body.error.code, 'ACCOUNT_REAUTH_REQUIRED', name);
  status = 200;
  response = { url: 'https://invalid.example/fixture-private-upstream' };
  assert.equal((await send('open-subscription-portal', undefined)).body.error.code, 'INTERNAL');
  response = { url: portalUrl, privateDetail: 'fixture-private-upstream' };
  afterDispatch = () => { held = true; generation++; };
  const portal = await send('open-subscription-portal', undefined);
  assert.deepEqual(portal.body.result, { url: portalUrl });
  const finalize = await portal.prepareReply!();
  assert.equal(finalize().status, 200);
  held = false;
  afterDispatch = () => { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; };
  assert.equal((await send('open-subscription-portal', undefined)).status, 409);
  assert.equal(finalize().status, 409);
  assert.equal(calls.length, beforeForms + forms.length + 5);
  for (const secret of [clearCode, portalUrl, email, refund.reason, invoice.title, invoice.taxId, invoice.deliveryEmail,
    invoice.contactName, invoice.contactPhone, 'fixture-private-upstream']) assert.ok(!JSON.stringify(routeLogs).includes(secret));
  response = receipt;
  afterDispatch = () => {};
  const count = calls.length;
  beforeDispatch = () => { generation++; };
  assert.equal((await send('create-topup', intent)).status, 409);
  beforeDispatch = () => { owner = { dataOwnerId: 'owner-b', ownerGeneration: 4 }; };
  assert.equal((await send('create-topup', intent)).status, 409);
  beforeDispatch = () => { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; };
  assert.equal((await send('open-subscription-portal', undefined)).status, 409);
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

test('billing forms deliver projected replies from a loopback upstream without logging private fields', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-form-replies-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(path.join(root, 'profile'));
  configureAppDataDir(path.join(root, 'app'));
  const logDir = path.join(root, 'logs');
  initLogger({ logDir, level: 'debug', isPackaged: true, version: 'billing-fixture' });
  commitVolatileAppSession('cloud', 'owner-a');
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const token = () => 'test-only-billing-credential';
  const share = 'https://share.example.invalid';
  const timestamp = receipt.createdAt;
  const request = { id: 'refund_1', status: 'SUBMITTED', reason: refund.reason, message: null, refundedAmount: null,
    createdAt: timestamp, updatedAt: timestamp };
  const taxInvoice = { id: 'invoice_1', titleType: invoice.titleType, title: invoice.title, deliveryEmail: invoice.deliveryEmail,
    sourceType: invoice.sourceType, sourceId: invoice.sourceId, status: 'REQUESTED', amount: '12', currency: BILLING_CURRENCY,
    invoiceNumber: null, issuedAt: null, createdAt: timestamp, updatedAt: timestamp };
  const card = { ...gift, orderId: 'order_1', amount: '12', currency: BILLING_CURRENCY, senderName: 'Fixture',
    message: null, codeTail: '7KQ2', status: 'UNCLAIMED', claimedAt: null, claimedByName: null, purchasedAt: timestamp };
  const wire = [
    { code: clearCode }, { card }, { request }, { request: { ...request, status: 'CANCELED' } },
    { invoice: taxInvoice }, { invoice: { ...taxInvoice, status: 'CANCELED' } }, { url: portalUrl },
  ];
  const calls: unknown[] = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const data = wire[calls.length];
    calls.push([req.method, req.url, req.headers.authorization, req.headers['idempotency-key'], body ? JSON.parse(body) : undefined]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...data, debug: 'private-upstream-diagnostic' }));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port;
  const context = testAssemblyContext({ billing: {
    request: createHostServerApi({ token, locale: () => 'en', refresh: async () => false, invalidate: async () => {} }),
    token, baseUrl: () => base, shareBaseUrl: () => share, now: Date.now, membershipKind: () => 'personal',
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,
  } });
  const events: unknown[] = [];
  const route = createHostIpcRoute({ entries: HOST_IPC_FAMILIES.billing, instanceId: 'billing', bindings: billingFamily.bind(context),
    readOwnerStamp: () => owner, assertWritable: () => {}, captureReplyScope: createHostReplyScopes(context),
    log: (event: unknown) => events.push(event) });
  const results = [];
  for (const [name, payload] of forms) {
    const channel = 'billing:' + name;
    const result = await route.handle({ channel, caller: 'local-api:billing', headers: { 'x-cindy-host-instance': 'billing',
      'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)!) }, body: { args: payload ? [payload] : [], owner } });
    assert.equal(result.status, 200, name);
    results.push(result.body.result);
  }
  assert.deepEqual(calls, forms.map(([, , endpoint, body]) => ['POST', endpoint, 'Bearer ' + token(), undefined, body]));
  assert.deepEqual(results[0], { code: clearCode, claimUrl: share + '/gift?face=classic#' + clearCode });
  assert.equal(results[1].ok, true);
  assert.equal(results[1].card.cardId, gift.cardId);
  assert.deepEqual(results.slice(2), [
    { ok: true, request }, { ok: true, request: { ...request, status: 'CANCELED' } },
    { ok: true, invoice: taxInvoice }, { ok: true, invoice: { ...taxInvoice, status: 'CANCELED' } }, { url: portalUrl },
  ]);
  const recorded = JSON.stringify(events) + fs.readdirSync(logDir, { recursive: true }).map(name => path.join(logDir, String(name)))
    .filter(file => fs.statSync(file).isFile()).map(file => fs.readFileSync(file, 'utf8')).join('');
  assert.equal(events.length, forms.length);
  for (const secret of [clearCode, share, email, refund.reason, invoice.title, invoice.deliveryEmail, invoice.taxId,
    invoice.contactName, invoice.contactPhone, portalUrl, token(), 'private-upstream-diagnostic']) assert.ok(!recorded.includes(secret));
});
