import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { requestDeltas } from '../../../../packages/anthropic-compat-proxy/src/delta-request.ts';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostClaudeProxyRuntime } from './claude-proxy-runtime.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY } from '../../../desktop/src/main/maker-host/claude-gateway-config.ts';
import { readClaudeSessionRoute } from '../../../desktop/src/main/maker-host/claude-session-route-registry.ts';
import { authenticatePiProxySession } from '../../../desktop/src/main/maker-host/pi-proxy-session-auth.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;

const GATEWAY_KEY = 'fake-gateway-key';
const CLASSIFIER_PREFIX = 'You are a security monitor for autonomous AI coding agents.';

async function fixture(t, owner, negotiate = false) {
  const versions = new Map();
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-claude-proxy-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  configureAppDataDir(path.join(profile, 'app-data'));
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete process.env[key];
  const requests = [];
  let upgrades = 0;
  const upstream = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => { chunks.push(chunk); });
    req.on('end', () => {
      const wire = Buffer.concat(chunks);
      let full = wire;
      const session = req.headers['x-delta-session'];
      if (negotiate && req.headers['x-delta-base']) {
        const { v, h, t, n, s } = JSON.parse(req.headers['x-delta-base']);
        const prior = versions.get(v);
        if (!prior || prior.session !== session) { res.writeHead(409, { 'x-delta-result': 'miss' }).end(); return; }
        full = Buffer.concat([prior.body.subarray(0, h), wire.subarray(8), prior.body.subarray(prior.body.length - t)]);
        if (full.length !== n || createHash('sha256').update(full).digest('hex') !== s) {
          res.writeHead(409, { 'x-delta-result': 'mismatch' }).end();
          return;
        }
        res.setHeader('x-delta-result', 'applied');
      }
      if (negotiate && req.headers['x-delta-accept'] === '1') {
        const version = `1.${Math.floor(Date.now() / 1000) + 600}.${randomBytes(16).toString('base64url')}.${randomBytes(32).toString('base64url')}`;
        versions.set(version, { session, body: full });
        res.setHeader('x-delta-version', version);
      }
      const body = full.toString('utf8');
      requests.push({ url: req.url, headers: req.headers, body, wireBytes: wire.length });
      const classifier = body.includes(CLASSIFIER_PREFIX);
      res.writeHead(classifier ? 400 : 200, { 'content-type': 'application/json' });
      res.end(classifier ? '{"type":"error","error":{"type":"invalid_request_error","message":"classifier fixture failure"}}'
        : '{"id":"msg_fixture","type":"message","role":"assistant","content":[{"type":"text","text":"ok"}]}');
    });
  });
  upstream.on('upgrade', (_req, socket) => { upgrades += 1; socket.destroy(); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const gatewayEndpoint = `http://127.0.0.1:${upstream.address().port}`;
  const tasks = new Map();
  let gatewayKey = GATEWAY_KEY;
  const start = async (extra = {}) => {
    const runtime = createHostClaudeProxyRuntime({ ...extra, profileDir: profile,
      gateway: () => ({ credential: gatewayKey, endpoint: gatewayEndpoint, requestDeltaEnabled: true }),
      fastRequestPolicy: { subscriptionRequestAllowsFast: () => false, withSubscriptionFastRequestPolicy: decision => decision },
      isOpenAiSubscriptionProviderId: id => id === 'openai',
      resolveTaskId: sdk => tasks.get(sdk) ?? null,
    });
    t.after(() => runtime.close());
    await runtime.ready();
    return runtime;
  };
  return { requests, upgrades: () => upgrades, gatewayEndpoint, tasks, start, profile,
    setGatewayKey: key => { gatewayKey = key; } };
}

const post = (runtime, headers, body = { model: 'claude-sonnet-4-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, url = '/v1/messages') =>
  fetch(new URL(url, runtime.endpoint()), { method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...headers }, body: JSON.stringify(body) });

function upgradeStatus(endpoint, headers = []) {
  const url = new URL(endpoint);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname);
    let data = '';
    // real-wait: bound the handshake if the proxy never answers.
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('upgrade timed out')); }, 2_000);
    socket.once('error', reject);
    socket.once('connect', () => socket.write([
      'GET /v1/responses HTTP/1.1', `Host: ${url.host}`, 'Connection: Upgrade', 'Upgrade: websocket',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', ...headers, '', ''].join('\r\n')));
    socket.on('data', chunk => { data += chunk.toString('latin1'); });
    socket.once('close', () => { clearTimeout(timer); resolve(data.split('\r\n')[0] ?? ''); });
  });
}

test('the Host loopback proxy listens on 127.0.0.1 and admits only the credentials Cindy gave its agents', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'claude-proxy-gate');
  const runtime = await env.start();
  assert.equal(runtime.isReady(), true);
  assert.equal(new URL(runtime.endpoint()).hostname, '127.0.0.1');
  assert.notEqual(new URL(runtime.endpoint()).origin, env.gatewayEndpoint);

  for (const headers of [{}, { 'x-api-key': 'not-a-cindy-credential' }, { authorization: `Bearer ${GATEWAY_KEY}` },
    { 'x-cindy-pi-session-id': 'task-x', 'x-cindy-pi-session-token': 'forged' }]) {
    const res = await post(runtime, headers);
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.equal((await res.json()).error.code, 'inbound_credentials_required');
  }
  assert.equal(await upgradeStatus(runtime.endpoint()), 'HTTP/1.1 401 Unauthorized');
  assert.equal(env.requests.length, 0);
  assert.equal(env.upgrades(), 0);

  assert.equal((await post(runtime, { 'x-api-key': GATEWAY_KEY })).status, 200);
  assert.equal(env.requests.at(-1).headers['x-api-key'], GATEWAY_KEY);
  const secret = runtime.inboundSecret();
  assert.equal(Buffer.from(secret, 'base64url').length, 32);
  assert.equal((await post(runtime, { 'x-api-key': secret })).status, 200);
  assert.equal(env.requests.at(-1).headers['x-api-key'], GATEWAY_KEY);
  assert.ok(env.requests.every(request => !JSON.stringify(request.headers).includes(secret)), 'the secret never leaves the Host');
  const release = runtime.registerPiProxySession('task-pi', 'pi-token-fixture');
  t.after(release);
  assert.equal((await post(runtime, { 'x-cindy-pi-session-id': 'task-pi', 'x-cindy-pi-session-token': 'pi-token-fixture' })).status, 200);
  assert.equal(env.requests.length, 3);
  assert.equal(await upgradeStatus(runtime.endpoint(), [`x-api-key: ${GATEWAY_KEY}`]), 'HTTP/1.1 426 Upgrade Required');
  assert.equal(env.upgrades(), 0);
});

test('real Claude and Pi host routes negotiate delta only for authenticated managed sessions', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'claude-pi-delta-host');
  const runtime = await env.start();
  const input = { model: 'claude-sonnet-4-5', max_tokens: 8, messages: [{ role: 'user', content: randomBytes(800_000).toString('base64') }] };
  const claude = { 'x-api-key': GATEWAY_KEY, authorization: `Bearer ${GATEWAY_KEY}`, 'x-claude-code-session-id': 'sdk-delta' };
  const send = async headers => {
    const response = await post(runtime, headers, input, '/v1/messages?beta=true');
    assert.equal(response.status, 200);
    await response.text();
    return env.requests.at(-1);
  };
  assert.equal((await send(claude)).headers['x-delta-accept'], undefined);
  env.tasks.set('sdk-delta', 'claude-task');
  const verified = await send(claude);
  assert.equal(verified.url, '/v1/messages?beta=true');
  assert.equal(verified.headers['x-delta-accept'], '1');
  assert.equal(verified.headers['x-api-key'], GATEWAY_KEY);
  assert.equal(verified.headers.authorization, `Bearer ${GATEWAY_KEY}`);
  assert.equal((await send(claude)).headers['x-delta-session'], verified.headers['x-delta-session']);
  assert.equal((await send({ ...claude, authorization: 'Bearer different-fixture' })).headers['x-delta-accept'], undefined);
  env.tasks.set('sdk-delta', 'remapped-task');
  assert.notEqual((await send(claude)).headers['x-delta-session'], verified.headers['x-delta-session']);

  const rootHeaders = { 'x-cindy-pi-session-id': 'pi-task', 'x-cindy-pi-session-token': 'main-fixture', 'x-api-key': GATEWAY_KEY };
  const childHeaders = { ...rootHeaders, 'x-cindy-pi-session-token': 'child-fixture' };
  const release = runtime.registerPiProxySession('pi-task', 'main-fixture');
  t.after(release);
  t.after(runtime.registerPiProxySession('pi-task', 'child-fixture', () => null, { scope: 'subagent-route' }));
  const root = await send(rootHeaders);
  assert.equal(root.headers['x-delta-accept'], '1');
  assert.equal(root.headers['x-cindy-pi-session-token'], undefined);
  const child = await send(childHeaders);
  assert.equal(child.headers['x-delta-accept'], '1');
  assert.equal(child.headers['x-cindy-pi-session-token'], undefined);
  assert.notEqual(child.headers['x-delta-session'], root.headers['x-delta-session']);
  assert.equal((await send(rootHeaders)).headers['x-delta-session'], root.headers['x-delta-session']);
  release();
  t.after(runtime.registerPiProxySession('pi-task', 'main-fixture'));
  const restarted = await send(rootHeaders);
  assert.equal(restarted.headers['x-delta-accept'], '1');
  assert.notEqual(restarted.headers['x-delta-session'], root.headers['x-delta-session']);
});

for (const change of ['key', 'account', 'Pi re-registration']) {
  test(`real host stops an in-flight delta preparation after ${change}`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const mocks = t.mock;
    t = lifoCleanup(t);
    const env = await fixture(t, 'delta-preparation-owner');
    const runtime = await env.start();
    const input = { model: 'claude-sonnet-4-5', max_tokens: 8, messages: [{ role: 'user', content: randomBytes(800_000).toString('base64') }] };
    const headers = { 'x-api-key': GATEWAY_KEY, 'x-cindy-pi-session-id': 'pi-task', 'x-cindy-pi-session-token': 'registration-fixture' };
    const release = runtime.registerPiProxySession('pi-task', 'registration-fixture');
    t.after(release);
    const send = () => post(runtime, headers, input, '/v1/messages?beta=true');
    const seed = await send();
    assert.equal(seed.status, 200);
    await seed.text();
    assert.equal(env.requests[0].headers['x-delta-accept'], '1');
    const prepare = requestDeltas.prepare.bind(requestDeltas);
    const mock = mocks.method(requestDeltas, 'prepare', async (body, generation) => {
      const pending = prepare(body, generation);
      if (change === 'key') env.setGatewayKey('rotated-fixture-key');
      if (change === 'account') configureHostOwner({ userDataDir: env.profile, ownerId: 'next-delta-preparation-owner' });
      if (change === 'Pi re-registration') {
        release();
        t.after(runtime.registerPiProxySession('pi-task', 'registration-fixture'));
      }
      return await pending;
    });
    try {
      const response = await send();
      assert.equal(response.status, 503);
      await response.text();
      assert.equal(mock.mock.callCount(), 1);
      assert.equal(env.requests.length, 1);
    } finally {
      mock.mock.restore();
    }
  });
}

test('closing one host proxy preserves another proxy’s managed delta session', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'delta-dispose-isolation');
  const other = await env.start();
  const active = await env.start();
  const input = { model: 'claude-sonnet-4-5', max_tokens: 8, messages: [{ role: 'user', content: randomBytes(800_000).toString('base64') }] };
  env.tasks.set('sdk-active', 'task-active');
  const send = () => post(active, { 'x-api-key': GATEWAY_KEY, 'x-claude-code-session-id': 'sdk-active' }, input);
  const seed = await send();
  assert.equal(seed.status, 200);
  await seed.text();
  const session = env.requests.at(-1).headers['x-delta-session'];
  assert.ok(session);
  await other.close();
  const resumed = await send();
  assert.equal(resumed.status, 200);
  await resumed.text();
  assert.equal(env.requests.at(-1).headers['x-delta-session'], session);
});

test('Pi host rebuild starts with a full body while a surviving host still sends a delta', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'delta-rebuild-isolation', true);
  const first = await env.start();
  const active = await env.start();
  const input = { model: 'claude-sonnet-4-5', max_tokens: 8, messages: [{ role: 'user', content: randomBytes(800_000).toString('base64') }] };
  const send = async (runtime, id, token) => {
    const reply = await post(runtime, { 'x-api-key': GATEWAY_KEY, 'x-cindy-pi-session-id': id, 'x-cindy-pi-session-token': token }, input);
    assert.equal(reply.status, 200);
    await reply.text();
    return env.requests.at(-1);
  };
  first.registerPiProxySession('rebuilt-task', 'first-token');
  active.registerPiProxySession('surviving-task', 'active-token');
  const old = await send(first, 'rebuilt-task', 'first-token');
  const surviving = await send(active, 'surviving-task', 'active-token');
  await first.close();
  const rebuilt = await env.start();
  rebuilt.registerPiProxySession('rebuilt-task', 'rebuilt-token');
  const fresh = await send(rebuilt, 'rebuilt-task', 'rebuilt-token');
  assert.equal(fresh.wireBytes, old.wireBytes, 'new registration must send the full body');
  assert.notEqual(fresh.headers['x-delta-session'], old.headers['x-delta-session']);
  const next = await send(active, 'surviving-task', 'active-token');
  assert.equal(next.wireBytes, 8);
  assert.equal(next.headers['x-delta-session'], surviving.headers['x-delta-session']);
  assert.equal(next.body, surviving.body);
});

test('the last managed host close drops the process-wide delta cache', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'delta-last-host-close', true);
  const runtime = await env.start();
  const input = { model: 'claude-sonnet-4-5', max_tokens: 8, messages: [{ role: 'user', content: randomBytes(800_000).toString('base64') }] };
  env.tasks.set('sdk-last', 'task-last');
  const response = await post(runtime, { 'x-api-key': GATEWAY_KEY, 'x-claude-code-session-id': 'sdk-last' }, input);
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(env.requests.at(-1).headers['x-delta-accept'], '1');
  const generation = requestDeltas.selectGateway(env.gatewayEndpoint, GATEWAY_KEY);
  await runtime.close();
  assert.equal(requestDeltas.isCurrentGeneration(generation), false);
});

test('the public provider placeholder is not an inbound credential on the Host', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'claude-proxy-placeholder');
  const runtime = await env.start();
  const res = await post(runtime, { 'x-api-key': CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY });
  assert.equal(res.status, 401);
  assert.equal(env.requests.length, 0);
});

test('without a Codex runtime, subscription routes are refused locally and never reach the gateway', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'claude-proxy-subscription');
  const runtime = await env.start();
  const claude = await post(runtime, { 'x-api-key': GATEWAY_KEY }, { model: 'chatgpt/gpt-5.4', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(claude.status, 403);
  assert.equal((await claude.json()).error.code, 'subscription_route_unavailable');
  const release = runtime.registerPiProxySession('task-sub', 'pi-sub-token', () => 'openai');
  t.after(release);
  const pi = await post(runtime, { 'x-cindy-pi-session-id': 'task-sub', 'x-cindy-pi-session-token': 'pi-sub-token',
    'x-cindy-pi-provider-id': 'openai' }, { model: 'gpt-5.4', input: [] });
  assert.equal(pi.status, 403);
  assert.equal((await pi.json()).error.code, 'subscription_route_unavailable');
  assert.equal(env.requests.length, 0);
});

test('with the subscription bridge, the proxy hands ChatGPT routes to it and never to the gateway', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'claude-proxy-bridge');
  const calls = [];
  const answer = (res, lane) => {
    calls.push(lane);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ bridged: lane }));
  };
  const subscriptions = {
    bridge: {
      getResponsesBridgeHandler: () => ({ handle: async ({ res }) => answer(res, 'claude') }),
      getPiNativeSubscriptionHandler: () => async ({ res }) => answer(res, 'pi'),
    },
    piWebSocket: {
      resolvePiWebSocketUpstream: () => null,
      createPiWebSocketRequestPreparer: () => async () => {},
      piWebSocketTransforms: () => [],
    },
  };
  const runtime = await env.start({ subscriptions });
  const claude = await post(runtime, { 'x-api-key': GATEWAY_KEY }, { model: 'chatgpt/gpt-5.4', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(claude.status, 200);
  assert.deepEqual(await claude.json(), { bridged: 'claude' });
  const release = runtime.registerPiProxySession('task-bridge', 'pi-bridge-token', () => 'openai');
  t.after(release);
  const pi = await post(runtime, { 'x-cindy-pi-session-id': 'task-bridge', 'x-cindy-pi-session-token': 'pi-bridge-token',
    'x-cindy-pi-provider-id': 'openai' }, { model: 'gpt-5.4', input: [] });
  assert.equal(pi.status, 200);
  assert.deepEqual(await pi.json(), { bridged: 'pi' });
  assert.deepEqual(calls, ['claude', 'pi']);
  assert.equal((await post(runtime, { 'x-api-key': GATEWAY_KEY })).status, 200);
  assert.equal(env.requests.length, 1);
  assert.equal((await post(runtime, {}, { model: 'chatgpt/gpt-5.4', max_tokens: 8, messages: [] })).status, 401);
  assert.deepEqual(calls, ['claude', 'pi']);
});

test('closing the runtime forgets the route records and Pi tokens of its tasks; the next runtime has a new secret', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'claude-proxy-close');
  const first = await env.start();
  env.tasks.set('sdk-1', 'task-1');
  assert.equal((await post(first, { 'x-api-key': GATEWAY_KEY, 'x-claude-code-session-id': 'sdk-1' })).status, 200);
  assert.equal(readClaudeSessionRoute('task-1'), 'gateway');
  first.registerPiProxySession('task-2', 'pi-token-2');
  assert.equal(authenticatePiProxySession('task-2', 'pi-token-2'), true);
  const oldSecret = first.inboundSecret();
  const oldGatewaySecret = first.gatewayInboundSecret();
  const oldEndpoint = first.endpoint();
  await first.close();
  assert.equal(readClaudeSessionRoute('task-1'), null);
  assert.equal(authenticatePiProxySession('task-2', 'pi-token-2'), false);
  await assert.rejects(post({ endpoint: () => oldEndpoint }, { 'x-api-key': oldSecret }));
  await assert.rejects(post({ endpoint: () => oldEndpoint }, { 'x-api-key': oldGatewaySecret }));
  const second = await env.start();
  assert.notEqual(second.inboundSecret(), oldSecret);
  assert.notEqual(second.gatewayInboundSecret(), oldGatewaySecret);
  assert.equal((await post(second, { 'x-api-key': oldSecret })).status, 401);
  assert.equal((await post(second, { 'x-api-key': oldGatewaySecret })).status, 401);
});

test('a gateway request carries the key current when it arrives, through a key change; an owner change refuses it', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'claude-proxy-gateway-secret');
  const runtime = await env.start();
  const secret = runtime.gatewayInboundSecret();
  assert.equal(Buffer.from(secret, 'base64url').length, 32);
  assert.notEqual(secret, runtime.inboundSecret());
  env.tasks.set('sdk-key', 'task-key');
  env.tasks.set('sdk-secret', 'task-secret');
  assert.equal((await post(runtime, { 'x-api-key': GATEWAY_KEY, 'x-claude-code-session-id': 'sdk-key' })).status, 200);
  assert.equal((await post(runtime, { 'x-api-key': secret, 'x-claude-code-session-id': 'sdk-secret' })).status, 200);
  assert.equal(env.requests.at(-1).headers['x-api-key'], GATEWAY_KEY);
  assert.equal(readClaudeSessionRoute('task-secret'), readClaudeSessionRoute('task-key'));
  assert.equal(readClaudeSessionRoute('task-secret'), 'gateway');
  env.setGatewayKey('fixture-gateway-key-2');
  assert.equal((await post(runtime, { 'x-api-key': secret })).status, 200);
  assert.equal(env.requests.at(-1).headers['x-api-key'], 'fixture-gateway-key-2');
  assert.equal((await post(runtime, { 'x-api-key': GATEWAY_KEY })).status, 401, 'the replaced key is no longer admitted');
  env.setGatewayKey(null);
  assert.equal((await post(runtime, { 'x-api-key': secret })).status, 401);
  env.setGatewayKey(GATEWAY_KEY);
  assert.equal((await post(runtime, { 'x-api-key': secret })).status, 200);
  const releasePi = runtime.registerPiProxySession('task-pi-key', 'pi-key-token');
  t.after(releasePi);
  const pi = { 'x-cindy-pi-session-id': 'task-pi-key', 'x-cindy-pi-session-token': 'pi-key-token', 'x-api-key': GATEWAY_KEY };
  assert.equal((await post(runtime, pi)).status, 200);
  env.setGatewayKey('fixture-gateway-key-3');
  assert.equal((await post(runtime, pi)).status, 200);
  assert.equal(env.requests.at(-1).headers['x-api-key'], GATEWAY_KEY);
  env.setGatewayKey(GATEWAY_KEY);
  configureHostOwner({ userDataDir: env.profile, ownerId: 'claude-proxy-gateway-secret-next' });
  const before = env.requests.length;
  assert.equal((await post(runtime, { 'x-api-key': secret })).status, 401);
  assert.equal(env.requests.length, before);
  assert.ok(env.requests.every(request => !JSON.stringify(request.headers).includes(secret)), 'the secret never leaves the Host');
});

test('an Auto classifier request that fails reaches the agent as the error it is', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'claude-proxy-classifier');
  const runtime = await env.start();
  env.tasks.set('sdk-auto', 'task-auto');
  const res = await post(runtime, { 'x-api-key': GATEWAY_KEY, 'x-claude-code-session-id': 'sdk-auto' },
    { model: 'claude-sonnet-4-5', max_tokens: 8, system: [{ type: 'text', text: CLASSIFIER_PREFIX }],
      messages: [{ role: 'user', content: 'is this tool call safe?' }] });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.message, 'classifier fixture failure');
  assert.equal(env.requests.length, 1);
});

test('a non-Claude model loses the Anthropic-only field its upstream rejects; a Claude model keeps it', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const env = await fixture(t, 'claude-proxy-strip');
  const runtime = await env.start();
  const body = model => ({ model, max_tokens: 8, output_config: { effort: 'high' }, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal((await post(runtime, { 'x-api-key': GATEWAY_KEY }, body('gpt-5.4'))).status, 200);
  assert.equal('output_config' in JSON.parse(env.requests.at(-1).body), false);
  assert.equal((await post(runtime, { 'x-api-key': GATEWAY_KEY }, body('claude-sonnet-4-5'))).status, 200);
  assert.deepEqual(JSON.parse(env.requests.at(-1).body).output_config, { effort: 'high' });
});
