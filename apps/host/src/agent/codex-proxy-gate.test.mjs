import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostProviderConfig } from './provider-config.ts';
import { createHostModelAccess } from './model-access.ts';
import { createHostCodexRuntime } from './codex-runtime.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { CODEX_PROXY_TOKEN_ENV, CODEX_PROXY_TOKEN_HEADER } from './codex-proxy-inbound.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostGroupStorage } from '../assembly/provider-group-storage.ts';
import { createCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import { customProviderSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY } from '../../../desktop/src/main/maker-host/codex-gateway-config.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { setSessionProvider, clearSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { buildFeishuAdapterCore } from '../../../desktop/src/main/im/feishu/adapterCore.ts';
import { beginChannelToolScope } from '../../../desktop/src/main/im/shared/channelToolScope.ts';
import { beginGroupHistoryAccess } from '../../../desktop/src/main/im/shared/groupHistoryAccess.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const GATEWAY_KEY = 'synthetic-gateway-key';

const responsesSse = id => [
  { type: 'response.created', response: { id } },
  { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg-${id}`, content: [{ type: 'output_text', text: 'ok' }] } },
  { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const anthropicSse = [
  ['message_start', { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-claude', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
  ['message_stop', { type: 'message_stop' }],
].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');

function upgradeStatus(endpoint, headers = []) {
  const url = new URL(endpoint);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname);
    let data = '';
    // real-wait: bound the handshake if the proxy never answers.
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('upgrade timed out')); }, 3_000);
    socket.once('error', reject);
    socket.once('connect', () => socket.write([
      `GET ${url.pathname.replace(/\/$/, '')}/responses HTTP/1.1`, `Host: ${url.host}`, 'Connection: Upgrade', 'Upgrade: websocket',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', ...headers, '', ''].join('\r\n')));
    socket.on('data', chunk => { data += chunk.toString('latin1'); });
    socket.once('close', () => { clearTimeout(timer); resolve(data.split('\r\n')[0] ?? ''); });
  });
}

test('every Codex proxy of the Host runtime admits only its token and never forwards it', { timeout: 120_000 }, async t => {
  t = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-codex-gate-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const savedEnv = { ...process.env };
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]; Object.assign(process.env, savedEnv); });
  process.env.HOME = process.env.USERPROFILE = path.join(root, 'home');
  const fixtureHome = process.env.HOME;
  t.mock.method(os, 'homedir', () => fixtureHome);
  await fs.mkdir(process.env.HOME);
  for (const key of ['XDT_OFFICIAL_SHARED_PROFILE', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'XDT_CODEX_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[key];

  const requests = [];
  let upgrades = 0;
  const quotaResetTime = new Date(Date.now() + 15 * 60_000);
  quotaResetTime.setSeconds(0, 0);
  const quotaResetClock = quotaResetTime.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, headers: req.headers, raw });
    if (req.url?.startsWith('/anthropic/')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' }).end(anthropicSse);
      return;
    }
    if (req.url?.startsWith('/custom-openai/') && req.url.endsWith('/responses') && raw.includes('quota-text')) {
      res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: {
        type: 'usage_limit_reached',
        message: `The usage limit has been reached. Try again at ${quotaResetClock}.`,
      } }));
      return;
    }
    if (req.url?.endsWith('/responses')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' }).end(responsesSse(`r${requests.length}`));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"No optional endpoint in fixture"}}');
  });
  upstream.on('upgrade', (_req, socket) => { upgrades += 1; socket.destroy(); });
  upstream.on('connect', (_req, socket) => socket.destroy());
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)); });
  const endpoint = `http://127.0.0.1:${upstream.address().port}`;
  process.env.HTTP_PROXY = process.env.HTTPS_PROXY = process.env.ALL_PROXY = endpoint;
  process.env.NO_PROXY = '127.0.0.1,localhost';

  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  const ownerId = 'codex-gate-fixture';
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, ownerId);
  t.after(async () => { clearCurrentDbClient(database); await database.dispose(); });
  const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 7)) });
  let modelAccess;
  const config = createHostProviderConfig({ profileDir: profile, ownerId, credentials, getCodexBinary: () => null,
    gatewayConnected: () => Boolean(modelAccess?.gateway.credential), openExternal: async () => { throw new Error('Unexpected browser request'); } });
  t.after(() => config.close());
  modelAccess = createHostModelAccess({ ownerId, region: 'global', readKey: () => config.builtinStore.get('xd'),
    writeKey: value => config.builtinStore.set('xd', value), request: async () => ({ endpoint, apiKey: GATEWAY_KEY }),
    onKeyChanged: () => {}, publish: () => {}, isProfileHeld: () => false, profileHoldGeneration: () => 0 });
  await modelAccess.start();
  t.after(() => modelAccess.close());
  const secret = (id, value) => credentials.write(`owner_${dataOwnerStorageKey(ownerId)}_${customProviderSecretStorageKey(id, 'codex')}`, value);
  await createCustomProvider({ id: 'cprov-responses', name: 'Synthetic Responses API', auth: { method: 'apiKey' },
    runtimes: { codex: { baseUrl: `${endpoint}/custom-openai`, wireProtocol: 'openai-responses',
      models: [{ id: 'fixture-model', name: 'Fixture', contextWindow: 8192, maxOutput: 1024 }] } } });
  secret('cprov-responses', 'synthetic-responses-key');
  await createCustomProvider({ id: 'cprov-anthropic', name: 'Synthetic Anthropic API', auth: { method: 'apiKey' },
    runtimes: { codex: { baseUrl: `${endpoint}/anthropic`, wireProtocol: 'anthropic-messages',
      models: [{ id: 'fixture-claude', name: 'Fixture Claude', contextWindow: 8192, maxOutput: 1024 }] } } });
  secret('cprov-anthropic', 'synthetic-anthropic-key');
  await config.list();
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: config.remoteBridgeToken });
  t.after(() => mcp.close());
  const runtime = createHostCodexRuntime({ profileDir: profile, binaryPath: () => path.join(root, 'no-codex-binary'), config, modelAccess, mcp,
    groupStorage: createHostGroupStorage(() => null), publish: () => {} });
  t.after(() => runtime.close());
  const token = runtime.inboundToken();
  const codexHome = path.join(profile, 'codex-home');

  const spawns = {
    main: await runtime.deps.prepareCodexExtraSpawnConfig([], { credentialMode: 'gateway-key', codexHome }),
    controlPlane: await runtime.deps.prepareCodexExtraSpawnConfig([], { hostPurpose: 'control-plane', credentialMode: 'gateway-key', codexHome }),
    scoped: await runtime.deps.prepareCodexExtraSpawnConfig([], { localAuthPolicy: 'isolated', hostScopeKey: 'scope-a', credentialMode: 'gateway-key', codexHome }),
  };
  const baseUrls = {};
  for (const [kind, spawn] of Object.entries(spawns)) {
    const args = spawn.extraArgs;
    assert.equal(spawn.extraEnv[CODEX_PROXY_TOKEN_ENV], token, `${kind}: token in the environment`);
    assert.ok(args.every(arg => !arg.includes(token)), `${kind}: token never on the command line`);
    const providers = [];
    for (let i = 0; i + 1 < args.length; i++) {
      const match = args[i] === '-c' && /^model_providers\.([^.]+)\.base_url="([^"]*)"$/.exec(args[i + 1]);
      if (match) providers.push([match[1], match[2]]);
    }
    assert.ok(providers.length > 0, kind);
    for (const [id, url] of providers) {
      assert.equal(new URL(url).hostname, '127.0.0.1', `${kind}/${id} points at a loopback proxy`);
      assert.ok(args.includes(`model_providers.${id}.env_http_headers.${CODEX_PROXY_TOKEN_HEADER}="${CODEX_PROXY_TOKEN_ENV}"`), `${kind}/${id} carries the header`);
      baseUrls[`${kind}/${id}`] = url;
    }
  }
  const proxies = {
    main: baseUrls['main/cindy_gateway'],
    controlPlane: baseUrls['controlPlane/cindy_gateway'],
    scoped: baseUrls['scoped/cindy_gateway'],
  };
  assert.equal(new Set(Object.values(proxies)).size, 3, 'three distinct proxies');
  const post = (base, headers, body) => fetch(`${base.replace(/\/$/, '')}/responses`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const tokenFree = list => list.every(request => !(CODEX_PROXY_TOKEN_HEADER in request.headers) && !JSON.stringify(request.headers).includes(token));

  for (const [kind, base] of Object.entries(proxies)) {
    for (const headers of [{}, { authorization: `Bearer ${GATEWAY_KEY}` }, { authorization: `Bearer ${CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY}` },
      { [CODEX_PROXY_TOKEN_HEADER]: `${token}x` }]) {
      const res = await post(base, headers, { model: 'gpt-5.4', input: 'hi', stream: true });
      assert.equal(res.status, 403, `${kind} ${JSON.stringify(Object.keys(headers))}`);
      assert.equal((await res.json()).error?.code ?? 'inbound_credentials_required', 'inbound_credentials_required');
    }
    assert.equal(await upgradeStatus(base), 'HTTP/1.1 403 Forbidden', `${kind} WebSocket`);
  }
  assert.equal(requests.length, 0);
  assert.equal(upgrades, 0);

  for (const [kind, base] of Object.entries(proxies)) {
    const before = requests.length;
    const res = await post(base, { authorization: `Bearer ${GATEWAY_KEY}`, [CODEX_PROXY_TOKEN_HEADER]: token },
      { model: 'gpt-5.4', input: 'hi', stream: true });
    assert.equal(res.status, 200, kind);
    await res.text();
    const sent = requests.slice(before);
    assert.ok(sent.length > 0, kind);
    assert.ok(tokenFree(sent), `${kind}: the token header never reaches the upstream`);
  }

  for (const [providerId, model, upstreamPath, key] of [
    ['cprov-responses', 'fixture-model', '/custom-openai/', 'synthetic-responses-key'],
    ['cprov-anthropic', 'fixture-claude', '/anthropic/', 'synthetic-anthropic-key'],
  ]) {
    const sessionId = `task-${providerId}`, threadId = `thread-${providerId}`;
    runtime.proxy.registerComposed(sessionId, threadId, 'fixture instructions');
    setSessionProvider(sessionId, providerId);
    try {
      const before = requests.length;
      const res = await post(proxies.main, { authorization: `Bearer ${GATEWAY_KEY}`, 'thread-id': threadId, [CODEX_PROXY_TOKEN_HEADER]: token },
        { model, input: 'hi', stream: true });
      const text = await res.text();
      assert.equal(res.status, 200, `${providerId}: ${text.slice(0, 300)}`);
      const sent = requests.slice(before);
      assert.ok(sent.some(r => r.url.startsWith(upstreamPath)), `${providerId} reached ${upstreamPath}: ${JSON.stringify(sent.map(r => r.url))}`);
      assert.ok(sent.filter(r => r.url.startsWith(upstreamPath)).every(r => r.headers['x-api-key'] === key || r.headers.authorization === `Bearer ${key}`),
        `${providerId} carries its own key`);
      assert.ok(tokenFree(sent), `${providerId}: the token header never reaches the upstream`);
      const refused = await post(proxies.main, { authorization: `Bearer ${GATEWAY_KEY}`, 'thread-id': threadId }, { model, input: 'hi', stream: true });
      assert.equal(refused.status, 403);
      await refused.text();
      if (providerId === 'cprov-responses') {
        const limited = await post(proxies.main, { authorization: `Bearer ${GATEWAY_KEY}`, 'thread-id': threadId, [CODEX_PROXY_TOKEN_HEADER]: token },
          { model, input: 'quota-text', stream: true });
        const body = await limited.json();
        assert.equal(limited.status, 429);
        assert.equal(body.error.type, 'usage_limit_reached');
        assert.equal(body.error.message, `The usage limit has been reached. Try again at ${quotaResetClock}.`);
        assert.equal(body.error.resets_at, quotaResetTime.getTime() / 1000);
      }
    } finally {
      clearSessionProvider(sessionId);
      runtime.proxy.unregister(sessionId);
    }
  }

  await t.test('only full replays from a live native Feishu group reuse prior media', async () => {
    const appId = 'cli_abc123', chatId = 'oc_example', threadId = 'synthetic-thread';
    let binding = 'original';
    const adapter = buildFeishuAdapterCore({
      getBotAppId: () => appId, getService: () => 'feishu', cardBindingGeneration: () => binding,
      getStatus: () => ({ kind: 'connected', appId }), getOwnerOpenId: () => 'owner',
    }, {}, { ui: {}, text: () => '' });
    const event = { senderId: 'g/' + chatId, contextId: appId, chatId, messageId: 'message' };
    const sessionId = adapter.sessions.sessionIdFor(appId, event.senderId);
    const columns = adapter.sessions.extraInsertColumns(appId, event.senderId);
    opened.db.prepare(`INSERT INTO sessions
      (id, created_at, updated_at, agent_kind, source, sdk_session_id, feishu_bot_app_id, feishu_open_id)
      VALUES (?, 1, 1, 'codex', ?, ?, ?, ?)`).run(sessionId, adapter.sessions.source, threadId,
        columns.feishuBotAppId, columns.feishuOpenId);
    const instance = { sessionId, sessionInstanceId: 'native' };
    const start = n => {
      opened.db.prepare('UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ? WHERE id = ?')
        .run(n * 2, n * 2 - 1, sessionId);
      const endHistory = beginGroupHistoryAccess({ ...instance, scope: adapter.groupHistoryAccessFor(event) });
      const endChannel = beginChannelToolScope({ ...instance, scope: adapter.channelToolScopeFor(event) });
      return () => { endChannel(); endHistory(); };
    };
    const image = { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
    const audio = { type: 'input_audio', audio_url: 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==' };
    const send = async (thread = threadId) => {
      const res = await post(proxies.main, { authorization: `Bearer ${GATEWAY_KEY}`, 'thread-id': thread, [CODEX_PROXY_TOKEN_HEADER]: token },
        { model: 'gpt-5.4', stream: true, input: [
          { role: 'user', content: [image, audio] }, { role: 'user', content: [{ type: 'input_text', text: 'follow up' }, audio] },
        ] });
      await res.text();
      assert.equal(res.status, 200);
      const { input } = JSON.parse(requests.at(-1).raw);
      assert.deepEqual(input.at(-1).content.at(-1), audio);
      return input[0].content;
    };
    delete process.env.CINDY_FEISHU_PRIOR_MEDIA_LANE;
    runtime.deps.registerCodexSystemPromptForThread({ sessionId, threadId, text: '' });
    let end = start(1);
    try {
      const inline = await send();
      assert.equal(inline[0].type, 'input_image');
      assert.deepEqual(inline[1], audio);
      process.env.CINDY_FEISHU_PRIOR_MEDIA_LANE = appId + '/' + chatId;
      assert.deepEqual(await send(), inline);
      end();
      end = start(2);
      assert.deepEqual(await send('other'), inline);
      const prior = await send();
      assert.equal(prior.length, 2);
      for (const part of prior) {
        assert.equal(part.type, 'input_text');
        assert.match(part.text, /Preserved local file:/);
      }
      assert.deepEqual(await send(), prior);
      const refs = opened.db.prepare("SELECT hash FROM media_refs WHERE ref_kind = 'session-attachment' AND ref_id = ?").all(sessionId);
      assert.equal(refs.length, 2);
      const expected = [image.image_url, audio.audio_url].map(url =>
        createHash('sha256').update(Buffer.from(url.split(',')[1], 'base64')).digest('hex'));
      assert.deepEqual(refs.map(ref => ref.hash).sort(), expected.sort());
      binding = 'changed';
      assert.deepEqual(await send(), inline);
    } finally {
      end();
      runtime.proxy.unregister(sessionId);
      delete process.env.CINDY_FEISHU_PRIOR_MEDIA_LANE;
    }
  });
});
