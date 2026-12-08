import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseClientEndpointManifest } from '@cindy/maker-shared/client-endpoints';
import { HOST_IPC_FAMILIES, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.ts';
import { createBillingOperations } from '../../../desktop/src/main/billing/billingCore.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { initLogger } from '../../../desktop/src/main/logger.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { billingFamily } from '../assembly/billing.ts';
import { createHostReplyScopes } from '../assembly/manifest.ts';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const BEARER = 'Bearer synthetic-host-bearer';
const GIFT_CODE = 'G0Q7-3456-789A-BCDE';
const SHARE = 'https://share.example.invalid';
const NOW = '2026-07-23T12:00:00.000Z';
const ORDER = {
  orderId: 'order_1', productCode: 'credit_topup', offerCode: 'credit_topup_custom', amount: '20',
  currency: 'cny', status: 'PENDING', paymentAction: null, createdAt: NOW, updatedAt: NOW,
};
const SUBSCRIPTION = {
  subscriptionId: 'subscription_1', status: 'INCOMPLETE', currentPeriodStartAt: null, currentPeriodEndAt: null,
  entitlementValidUntil: null, cancelAtPeriodEnd: false, effectivePlan: null, purchaseAttemptId: 'attempt_1',
  paymentAction: null,
};
const UPSTREAM = {
  '/api/model-access/balance': {
    planCredits: '7.000000001', purchasedCredits: '5.000000002', promotionalCredits: '0.345678898',
    available: '12.345678901', scale: 9, observedAt: NOW,
  },
  '/api/model-access/credit-usage': {
    available: '12.345678901',
    plan: { remaining: '7.000000001', used: '3', total: '10.000000001' },
    purchased: { remaining: '5.000000002', used: '5', total: '10.000000002' },
    promotional: { remaining: '0.345678898', used: '0.654321102', total: '1' },
    promotionalGrants: [{
      grantId: 'welcome', displayName: 'Welcome', originalAmount: '1', usedAmount: '0.654321102',
      remainingAmount: '0.345678898', expiresAt: '2026-08-23T12:00:00.000Z', state: 'active',
    }],
    promotionalGrantsComplete: true, promotionalGrantConsistency: 'OBSERVED', ledgerUpdatedAt: NOW, scale: 9, observedAt: NOW,
  },
  '/api/billing/catalog': { products: [] },
  '/api/billing/orders': { orders: [ORDER], nextCursor: null },
  '/api/billing/payment-history': { records: [], nextCursor: null },
  '/api/billing/orders/order_1': ORDER,
  '/api/billing/subscription': { subscription: SUBSCRIPTION },
  '/api/gift-cards/purchase-policy': {
    currency: 'USD', dailyLimit: 5, windowHours: 24, remaining: 4, maxQuantityPerOrder: 5, maxOrderAmount: null,
    maxSenderNameLength: 20, maxMessageLength: 240, faces: ['cindy'], emailCooldownSeconds: 60,
  },
  '/api/gift-cards/purchased': { cards: [], nextCursor: null },
  '/api/gift-cards/preview': { card: {
    status: 'AVAILABLE', source: 'PLATFORM', amount: '20', currency: 'USD', faceCode: 'cindy',
    senderName: 'Cindy Team', message: null, claimDeadline: '2026-12-31T16:00:00.000Z', validityDays: 90,
    claimedAt: null,
  } },
};
const READS = [
  ['billing:get-balance'],
  ['billing:get-credit-usage'],
  ['billing:get-catalog'],
  ['billing:list-orders', { limit: 10 }],
  ['billing:list-payment-history', { limit: 10, cursor: 'next_1' }],
  ['billing:get-order', { orderId: 'order_1' }],
  ['billing:get-current-subscription'],
  ['billing:get-gift-card-purchase-policy'],
  ['billing:list-purchased-gift-cards', { limit: 10, cursor: 'page_1' }],
  ['billing:preview-gift-card', { code: GIFT_CODE.toLowerCase() }],
];

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port;
}

function readAll(root) {
  return fs.readdirSync(root, { recursive: true }).map(name => path.join(root, String(name)))
    .filter(file => fs.statSync(file).isFile()).map(file => fs.readFileSync(file, 'utf8')).join('\n');
}

test('billing reads use the Host bearer, match the Desktop core, and stay within the current owner', { timeout: 20_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-billing-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(path.join(root, 'profile'));
  configureAppDataDir(path.join(root, 'app-data'));
  const logDir = path.join(root, 'logs');
  initLogger({ logDir, level: 'debug', isPackaged: true, version: '4g1b-fixture' });
  commitVolatileAppSession('cloud', 'owner-a');

  let token = 'synthetic-host-bearer';
  let membership = 'personal';
  let override;
  let beforeReply;
  let beforeWrite;
  const calls = [];
  const upstream = http.createServer(async (request, reply) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(request.url, 'http://upstream.invalid');
    calls.push({ method: request.method, url: request.url, auth: request.headers.authorization,
      body: raw ? JSON.parse(raw) : undefined });
    await beforeReply?.();
    const [status, body, headers] = override?.(url) ?? (request.headers.authorization !== BEARER
      ? [401, { error: { code: 'UNAUTHORIZED', message: 'untrusted diagnostic' } }]
      : [200, UPSTREAM[url.pathname]]);
    reply.writeHead(status, { 'content-type': 'application/json', ...headers });
    reply.end(JSON.stringify(body ?? { error: { code: 'NOT_FOUND', message: 'missing' } }));
  });
  const baseUrl = await listen(t, upstream);
  let configuredEndpoint = baseUrl;
  let renewals = 0;
  let invalidations = 0;
  const request = createHostServerApi({
    token: () => token, locale: () => 'zh-CN',
    refresh: async () => { renewals++; return true; },
    invalidate: async () => { invalidations++; },
  });
  const queue = createInputQueue({});
  const assertWritable = () => {
    const held = queue.profileHoldReason();
    if (held) throw holdError(held);
  };
  const assembly = testAssemblyContext({ billing: {
    request, token: () => token, membershipKind: () => typeof membership === 'function' ? membership() : membership,
    baseUrl: () => configuredEndpoint, shareBaseUrl: () => SHARE,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    now: () => Date.now(),
  } });
  const bindings = billingFamily.bind(assembly);
  assert.deepEqual(Object.keys(bindings).filter(channel => findHostIpcEntry(channel).access === 'read').sort(), READS.map(([channel]) => channel).sort());
  const routeLogs = [];
  const ipcRoute = createHostIpcRoute({
    entries: HOST_IPC_FAMILIES.billing, bindings, instanceId: '4g1b-host',
    readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, log: event => routeLogs.push(event),
    captureReplyScope: createHostReplyScopes(assembly),
  });
  const deliveredRoute = { ...ipcRoute, async handle(request) {
    const routed = await ipcRoute.handle(request);
    await beforeWrite?.();
    return routed;
  } };
  const localToken = 'synthetic-local-api-token';
  const hostUrl = await listen(t, createHostServer({
    token: localToken, instanceId: '4g1b-host', probe: () => ({}), isOwnerReady: () => true,
    ipcRoute: deliveredRoute, getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  }));
  let ownerView = { ...getActiveDataOwnerPushStamp(), canEnterApp: true };
  const proxy = createHostIpcProxy({
    token: localToken, instanceId: '4g1b-host', baseUrl: hostUrl,
    readOwner: () => ownerView, applyAuthState: value => { ownerView = value; },
  });
  const invoke = (channel, ...args) => proxy.invoke(findHostIpcEntry(channel), args);
  const refreshOwner = () => { ownerView = { ...getActiveDataOwnerPushStamp(), canEnterApp: true }; };
  const embedded = createBillingOperations({
    fetch: (url, options) => request(url, { ...options, skipAutoRefresh: true, skipSessionInvalidation: true }),
    getBaseUrl: () => baseUrl, getShareBaseUrl: () => SHARE, now: () => Date.now(),
    paymentHistoryFallbacks: new Map(),
  }).requests;

  for (const [channel, payload] of READS) {
    const viaHost = await invoke(channel, ...(payload === undefined ? [] : [payload]));
    const hostCall = calls.at(-1);
    const direct = await embedded[channel](payload);
    assert.deepEqual(viaHost, direct, channel);
    assert.deepEqual(calls.at(-1), hostCall, channel);
  }
  assert.equal(calls.length, READS.length * 2);
  assert.ok(calls.every(call => call.auth === BEARER));
  assert.deepEqual(calls.filter((_, index) => index % 2 === 0).map(call => call.method + ' ' + call.url), [
    'GET /api/model-access/balance',
    'GET /api/model-access/credit-usage',
    'GET /api/billing/catalog',
    'GET /api/billing/orders?limit=10',
    'GET /api/billing/payment-history?limit=10&cursor=next_1&includeGiftCards=true',
    'GET /api/billing/orders/order_1',
    'GET /api/billing/subscription',
    'GET /api/gift-cards/purchase-policy',
    'GET /api/gift-cards/purchased?limit=10&cursor=page_1',
    'POST /api/gift-cards/preview',
  ]);
  assert.equal((await invoke('billing:preview-gift-card', { code: GIFT_CODE })).ok, true);
  assert.equal((await invoke('billing:get-balance')).available, '12.345678901');

  override = url => url.searchParams.get('includeGiftCards') ? [400, { error: { code: 'INVALID_PARAMS' } }] : undefined;
  const beforeFallback = calls.length;
  await invoke('billing:list-payment-history', { limit: 5 });
  await invoke('billing:list-payment-history', { limit: 5 });
  assert.deepEqual(calls.slice(beforeFallback).map(call => call.url), [
    '/api/billing/payment-history?limit=5&includeGiftCards=true',
    '/api/billing/payment-history?limit=5',
    '/api/billing/payment-history?limit=5',
  ]);
  override = undefined;

  const reauth = { code: 'ACCOUNT_REAUTH_REQUIRED' };
  const beforeRejected = calls.length;
  await assert.rejects(invoke('billing:list-orders', { limit: 0 }), { code: 'INVALID_PARAMS' });
  token = null;
  await assert.rejects(invoke('billing:get-balance'), reauth);
  token = 'synthetic-host-bearer';
  membership = 'organization';
  await assert.rejects(invoke('billing:get-catalog'), { code: 'PERMISSION_DENIED' });
  membership = 'personal';
  configuredEndpoint = undefined;
  await assert.rejects(invoke('billing:get-catalog'), { code: 'UNSUPPORTED_CAPABILITY' });
  configuredEndpoint = baseUrl;
  assert.equal(calls.length, beforeRejected);

  override = () => [401, { error: { code: 'UNAUTHORIZED', message: 'untrusted diagnostic' } }];
  await assert.rejects(invoke('billing:get-catalog'), reauth);
  await assert.rejects(invoke('billing:get-balance'), reauth);
  override = () => [401, { error: { code: 'ACCOUNT_UNAVAILABLE', message: 'untrusted diagnostic' } }];
  await assert.rejects(invoke('billing:get-catalog'), reauth);
  assert.equal(calls.length - beforeRejected, 3);
  assert.equal(renewals, 0);
  assert.equal(invalidations, 0);

  override = url => url.pathname === '/api/model-access/credit-usage'
    ? [429, { error: { code: 'RATE_LIMITED', message: 'slow down' } }, { 'retry-after': '120' }] : undefined;
  const beforeLimit = calls.length;
  const limited = await invoke('billing:get-credit-usage').then(() => null, error => error.code);
  assert.ok(limited);
  await assert.rejects(invoke('billing:get-credit-usage'), { code: limited });
  assert.equal(calls.length - beforeLimit, 1);

  beforeWrite = () => queue.holdForDesktop('fixture hold');
  assert.equal((await invoke('billing:get-catalog')).products.length, 0);
  beforeWrite = undefined;
  assert.ok(queue.profileHoldReason());
  assert.equal((await invoke('billing:get-catalog')).products.length, 0);
  override = undefined;

  commitVolatileAppSession('cloud', 'owner-b');
  refreshOwner();
  assert.equal((await invoke('billing:get-credit-usage')).available, '12.345678901');
  assert.equal(calls.length - beforeLimit, 4);

  const beforeDelivery = calls.length;
  beforeWrite = () => commitVolatileAppSession('cloud', 'owner-b', true);
  await assert.rejects(invoke('billing:get-catalog'), { code: 'OWNER_CHANGED' });
  refreshOwner();
  beforeWrite = () => commitVolatileAppSession('cloud', 'owner-w');
  await assert.rejects(invoke('billing:get-balance'), { code: 'OWNER_CHANGED' });
  refreshOwner();
  override = () => [404, { error: { code: 'NOT_FOUND', message: 'order of the previous owner' } }];
  beforeWrite = () => commitVolatileAppSession('cloud', 'owner-x', true);
  const stale = await invoke('billing:get-order', { orderId: 'order_1' }).then(() => null, error => error);
  assert.equal(stale?.code, 'OWNER_CHANGED');
  assert.ok(!/NOT_FOUND|previous owner/.test(stale.message));
  override = undefined;
  beforeWrite = undefined;
  refreshOwner();
  assert.equal(calls.length - beforeDelivery, 3);
  assert.equal((await invoke('billing:get-catalog')).products.length, 0);

  beforeReply = () => commitVolatileAppSession('cloud', 'owner-c');
  await assert.rejects(invoke('billing:get-catalog'), { code: 'OWNER_CHANGED' });
  beforeReply = undefined;
  refreshOwner();
  const outboundFetch = hostOutbound.outboundFetch;
  const mock = context.mock.method(hostOutbound, 'outboundFetch', async (url, options, admit) => {
    commitVolatileAppSession('cloud', 'owner-d');
    return outboundFetch(url, options, admit);
  });
  const beforeSwitch = calls.length;
  await assert.rejects(invoke('billing:get-order', { orderId: 'order_1' }), { code: 'OWNER_CHANGED' });
  assert.equal(calls.length, beforeSwitch);
  mock.mock.restore();
  refreshOwner();
  membership = () => { commitVolatileAppSession('cloud', 'owner-e'); return 'personal'; };
  await assert.rejects(invoke('billing:get-order', { orderId: 'order_1' }), { code: 'OWNER_CHANGED' });
  assert.equal(calls.length, beforeSwitch);
  membership = 'personal';
  commitVolatileAppSession('signed-out');
  ownerView = { ...getActiveDataOwnerPushStamp(), canEnterApp: false };
  await assert.rejects(invoke('billing:get-balance'), reauth);
  assert.equal(calls.length, beforeSwitch);

  assert.ok(!routeLogs.some(event => event.outcome === 'result_mismatch'));
  const recorded = JSON.stringify(routeLogs) + readAll(logDir);
  for (const secret of [GIFT_CODE, GIFT_CODE.toLowerCase(), GIFT_CODE.replaceAll('-', ''), 'synthetic-host-bearer']) {
    assert.ok(!recorded.includes(secret), secret);
  }
  assert.ok(routeLogs.some(event => event.channel === 'billing:preview-gift-card'));
});

test('the Host reads the same billing and share endpoints as the Desktop manifest parser', () => {
  const configDir = path.resolve(import.meta.dirname, '../../../../config');
  for (const [region, file] of [['cn', 'endpoint.json'], ['global', 'endpoint.global.json']]) {
    const parsed = parseClientEndpointManifest(fs.readFileSync(path.join(configDir, file), 'utf8'));
    assert.equal(parsed.ok, true, file);
    const host = readAuthEndpoints(region, configDir);
    assert.ok(parsed.endpoints.modelAccessApiBaseUrl && parsed.endpoints.shareBaseUrl, file);
    assert.equal(host.modelAccessApiBaseUrl, parsed.endpoints.modelAccessApiBaseUrl, file);
    assert.equal(host.shareBaseUrl, parsed.endpoints.shareBaseUrl, file);
  }
});
