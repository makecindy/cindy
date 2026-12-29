import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { findHostIpcEntry, hostIpcFingerprint, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { buildUserProvider, mergeDiscoveredRuntimeModels, type CustomProviderConfig } from '@cindy/model-providers';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { setCustomProviders } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { randomBytes } from 'node:crypto';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { hostOutbound } from '../../outbound.mjs';
import { createHostProviderConfig } from '../provider-config.js';
import { wireWave4ModelProviders } from '../../assembly/wiring/wave4-model-providers.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createProviderFetchSources } from './providerFetchSources.js';
import { providerCustomFamily } from '../../assembly/provider-custom.js';
import { createProviderSettingsQueues } from '../../ipc-bindings/provider-custom.js';
import { getCustomProvider, createCustomProvider } from '../../../../desktop/src/main/maker-host/custom-provider-store.js';
import type { HostAssemblyContext } from '../../assembly/context.js';

type CaptureDocument = Parameters<typeof createProviderFetchSources>[0]['document'];

async function fixture(t: TestContext, writable = false, captureDocument?: CaptureDocument) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'provider-fetch-')));
  configureUserDataDir(root);
  const occupancy = await acquireHostAdmission(root, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  const lease = Object.assign(occupancy.admission!, { assertDeliveryCurrent: () => occupancy.admission!.assertCurrent() });
  const db = new Database(join(root, 'providers.db'));
  if (writable) db.exec('CREATE TABLE custom_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, runtimes TEXT NOT NULL, '
    + 'auth TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)');
  else db.exec("CREATE TABLE custom_providers (id TEXT PRIMARY KEY, name TEXT); INSERT INTO custom_providers VALUES ('fixture','original')");
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'owner');
  const requests: IncomingMessage[] = [];
  let handler = (req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    } else {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'model' }], content: [{ type: 'text', text: 'ok' }] }));
    }
  };
  const server = createServer((req, res) => { requests.push(req); handler(req, res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  setCustomProviders([buildUserProvider({ id: 'fixture', name: 'Fixture', auth: { method: 'apiKey' },
    runtimes: { codex: { baseUrl: url, models: [{ id: 'model', name: 'Model' }] } } })]);
  let owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const state = { hold: 0, held: false, boundary: false, document: {}, authorized: true, beforeDispatch: () => {} };
  const makeCaller = (abort = new AbortController()): HostIpcHandlerContext => ({
    caller: 'local', callerDocument: 'fixture-doc', owner: { ...owner }, signal: abort.signal,
    assertCallerAuthorized() { if (!state.authorized) throw Error('caller revoked'); },
  });
  db.exec('CREATE TABLE tokens (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const readToken = (id: string) =>
    (db.prepare('SELECT value FROM tokens WHERE id=?').get(id) as { value: string } | undefined)?.value ?? null;
  const sources = createProviderFetchSources({
    authority: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => state.boundary, profileHoldGeneration: () => state.hold,
      assertWritable() { if (state.held) throw Error('profile held'); } },
    admission: () => lease,
    document: captureDocument ?? (() => {
      const identity = state.document;
      return { identity, assertCurrent() { if (identity !== state.document) throw Error('document retired'); } };
    }),
    oauthStorage: { read: readToken, readStrict: readToken, write(id, value) {
      return db.prepare('UPDATE tokens SET value=? WHERE id=?').run(value, id).changes === 1;
    }, remove: () => assert.fail() },
    readHeaders: () => ({ 'x-saved': 'yes' }), readKey: () => 'fixture-token',
    outbound: (input, init, check) => hostOutbound.outboundFetch(input, init, () => { state.beforeDispatch(); check!(); }),
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    setCustomProviders([]);
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    await rm(root, { recursive: true, force: true });
  });
  return { url, requests, sources, state, makeCaller, db,
    respond(fn: typeof handler) { handler = fn; },
    switchOwner() { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
    release: () => occupancy.release(),
    spec: { baseUrl: url, agent: 'codex' as const, authMethod: 'apiKey' as const, apiKey: 'fixture-token' } };
}

test('provider detection forwards Codex credentials and limits headers to authorized probes', async t => {
  const f = await fixture(t);
  const result = await f.sources.detect(f.makeCaller(), { ...f.spec, requestId: 'detect', headers: { 'X-Test': 'context' } });
  assert.ok(result.catalog?.ok);
  assert.ok(f.requests.some(r => r.url?.startsWith('/v1/models') && r.headers.authorization === 'Bearer fixture-token'));
  assert.ok(f.requests.some(r => r.url === '/v1/model/info' && r.headers['x-test'] === 'context'));
  assert.ok(f.requests.some(r => r.url === '/lmstudio-greeting' && !r.headers.authorization));
});

test('saved listings use the saved endpoint and consume a receipt only for the original SQLite revision', async t => {
  const f = await fixture(t);
  const list = () => f.sources.modelsFetch(f.makeCaller(), { ...f.spec, baseUrl: f.url + '/bad', savedProviderId: 'fixture' });
  const old = (await list()).listingReceipt;
  assert.ok(old);
  assert.ok(f.requests.every(r => !r.url?.includes('/bad') && r.headers['x-saved'] === 'yes'));
  f.db.prepare("UPDATE custom_providers SET name='replacement'").run();
  assert.throws(() => f.sources.consumeListingReceipt(f.makeCaller(), old, 'fixture', 'codex'));
  const fresh = (await list()).listingReceipt!;
  f.sources.consumeListingReceipt(f.makeCaller(), fresh, 'fixture', 'codex');
  assert.throws(() => f.sources.consumeListingReceipt(f.makeCaller(), fresh, 'fixture', 'codex'));
});

test('connection checks exercise compatible wire protocols and refuse SDK-owned transports before sending', async t => {
  const f = await fixture(t);
  for (const wireProtocol of ['openai-chat', 'anthropic-messages', 'openai-responses', 'google-generative-ai'] as const) {
    const count = f.requests.length;
    const result = await f.sources.testConnection(f.makeCaller(), { kind: 'adhoc', spec: { ...f.spec, modelId: 'model', wireProtocol } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(f.requests.length, count + 1);
    assert.equal(f.requests[count]!.method, 'POST');
  }
  for (const api of ['google-vertex', 'bedrock-converse-stream'] as const) {
    const count = f.requests.length;
    await assert.rejects(f.sources.testConnection(f.makeCaller(), { kind: 'adhoc', spec: { ...f.spec, modelId: 'model', api } }), /native SDK/);
    setCustomProviders([buildUserProvider({ id: 'fixture', name: 'Native', auth: { method: 'oauth',
      oauth: { authorizeUrl: f.url + '/authorize', tokenUrl: f.url + '/token', clientId: 'test', scopes: 'models' } },
      runtimes: { pi: { baseUrl: f.url, models: [{ id: 'model', name: 'Model', piApi: api }] } } })]);
    f.db.prepare('INSERT OR REPLACE INTO tokens VALUES (?,?)').run('fixture',
      JSON.stringify({ access_token: 'expired', expires_at: 1, refresh_token: 'fixture-refresh' }));
    await assert.rejects(f.sources.testConnection(f.makeCaller(), { kind: 'saved', providerId: 'fixture', agent: 'pi' }), /native SDK/);
    assert.equal(f.requests.length, count);
  }
});

test('only the current listing can be delivered and cancellation cannot take the successor result', async t => {
  const f = await fixture(t);
  const first = Promise.withResolvers<void>();
  let n = 0;
  f.respond((_req, res) => {
    if (++n === 1 || n === 3) { (n === 1 ? first : third).resolve(); return; }
    res.setHeader('content-type', 'application/json');
    res.end('{"data":[{"id":"next"}]}');
  });
  const third = Promise.withResolvers<void>();
  const listing = f.sources.modelsFetch(f.makeCaller(), f.spec);
  await first.promise;
  const rejected = assert.rejects(listing);
  const successor = await f.sources.modelsFetch(f.makeCaller(), f.spec);
  await rejected;
  assert.equal(successor.models?.[0]?.id, 'next');
  const input = { kind: 'adhoc' as const, spec: { ...f.spec, modelId: 'model' }, requestId: 'old' };
  const pending = f.sources.testConnection(f.makeCaller(), input);
  await third.promise;
  const cancelled = assert.rejects(pending);
  await f.sources.testConnection(f.makeCaller(), { kind: 'cancel', requestId: 'old' });
  await cancelled;
  assert.equal((await f.sources.testConnection(f.makeCaller(), { ...input, requestId: 'new' })).ok, true);
  assert.equal(n, 4);
});

test('dispatch rechecks hold and delivery keeps only the original account, lease, document and caller', async t => {
  const f = await fixture(t);
  f.state.beforeDispatch = () => { f.state.hold++; };
  await assert.rejects(f.sources.modelsFetch(f.makeCaller(), f.spec));
  assert.equal(f.requests.length, 0);
  f.state.beforeDispatch = () => {};
  for (const phase of ['hold', 'abort', 'document', 'caller', 'account', 'lease']) {
    const abort = new AbortController();
    const call = f.makeCaller(abort);
    f.state.held = false;
    f.state.authorized = true;
    f.respond((_req, res) => {
      if (phase === 'hold') { f.state.hold++; f.state.held = true; }
      if (phase === 'abort') abort.abort();
      if (phase === 'document') f.state.document = {};
      if (phase === 'caller') f.state.authorized = false;
      if (phase === 'account') f.switchOwner();
      if (phase === 'lease') f.release();
      res.setHeader('content-type', 'application/json');
      res.end('{"data":[{"id":"model"}]}');
    });
    const result = f.sources.modelsFetch(call, f.spec);
    if (phase === 'hold') assert.equal((await result).ok, true);
    else await assert.rejects(result, phase);
  }
  assert.equal(f.requests.length, 6);
});

test('saved OAuth model discovery refreshes through the guarded transport and preserves a replacement login', async t => {
  const f = await fixture(t);
  const original = JSON.stringify({ access_token: 'old', expires_at: 1, refresh_token: 'refresh' });
  f.db.prepare('INSERT INTO tokens VALUES (?,?)').run('fixture', original);
  setCustomProviders([buildUserProvider({ id: 'fixture', name: 'Fixture', auth: { method: 'oauth',
    oauth: { authorizeUrl: f.url + '/authorize', tokenUrl: f.url + '/token', clientId: 'test', scopes: 'models' } },
    runtimes: { codex: { baseUrl: f.url, models: [{ id: 'model', name: 'Model' }] } } })]);
  let replace = false;
  f.respond((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/token') {
      if (replace) f.db.prepare("UPDATE tokens SET value='replacement'").run();
      res.end(JSON.stringify({ access_token: 'renewed', expires_in: 3600 }));
    } else {
      assert.equal(req.headers.authorization, 'Bearer renewed');
      res.end('{"data":[{"id":"model"}]}');
    }
  });
  const list = () => f.sources.modelsFetch(f.makeCaller(), { ...f.spec, savedProviderId: 'fixture', authMethod: 'oauth' });
  assert.ok((await list()).listingReceipt);
  assert.deepEqual(f.requests.map(r => r.method), ['POST', 'GET']);
  f.db.prepare('UPDATE tokens SET value=?').run(original);
  replace = true;
  await assert.rejects(list());
  assert.deepEqual(f.requests.map(r => r.method), ['POST', 'GET', 'POST']);
  assert.deepEqual(f.db.prepare('SELECT value FROM tokens').get(), { value: 'replacement' });
});

async function refreshFixture(t: TestContext, captureDocument?: CaptureDocument) {
  const fixtureState = await fixture(t, true, captureDocument);
  const { sources, url } = fixtureState;
  const initial = { id: 'fixture', name: 'Fixture', runtimes: { codex: { baseUrl: url, models: [{ id: 'manual', name: 'Manual' }] } } };
  await createCustomProvider(initial);
  const handlers = providerCustomFamily.bind({
    providerDocument: () => ({ diagnostics: sources }),
    assertWritable() {},
    providerCustom: {
      providerSettingsQueues: createProviderSettingsQueues(),
      providerCustom: {
        getConfig: () => ({
          customProviderHeaders: { splitCustomProviderHeaders: (config: unknown) => ({ config, headers: {} }) },
          publicViewsReadOnly: () => [], list: async () => [],
          mutationSecrets: { readHeaders: () => null, readKey: () => null },
        }),
        codexHostChange: () => ({
          listBusyLocalSessionIds: () => ['busy'],
          prepare: async () => ({ async finalize() {}, cancel() {} }),
        }),
        hasProviderGroup: () => false,
      },
      withAvailabilityPolicyMutation: async (_id: string, run: () => unknown) => run(),
      broadcastProviderChanged() {}, broadcastReferenceModelPricingChanged() {},
      isOwnerCurrent: () => true, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0,
    },
  } as unknown as HostAssemblyContext);
  const update = handlers['maker:provider:custom:update'];
  return { ...fixtureState, update, initial, read: () => getCustomProvider('fixture') };
}

test('persists a Host listing only for the document that discovered the models', async t => {
  const { sources, makeCaller, spec, update, initial, read, respond } = await refreshFixture(t, caller => {
    const identity = getHostDocumentLifetime(caller);
    return { identity, assertCurrent: () => identity.throwIfAborted() };
  });
  const fetchEntry = findHostIpcEntry('maker:provider:models-fetch')!;
  const updateEntry = findHostIpcEntry('maker:provider:custom:update')!;
  const owner = makeCaller().owner;
  const connection = new AbortController();
  t.after(() => connection.abort());
  const stream = {
    id: 'fixture-stream', signal: connection.signal,
    registerDocument: () => ({ retire() {}, bindAuthenticatedRequest: () => true }),
  };
  const route = createHostIpcRoute({
    instanceId: 'fixture-host', entries: [fetchEntry, updateEntry], readOwnerStamp: () => owner, assertWritable() {},
    bindings: {
      [fetchEntry.channel]: ([input], caller) => sources.modelsFetch(caller, input as typeof spec),
      [updateEntry.channel]: update,
    },
  });
  const call = (document: string, channel: string, body: object) => route.handle({
    channel, caller: 'local-api:fixture-host', trustedNativeClient: true, documentStream: stream,
    assertCallerAuthorized: () => connection.signal.throwIfAborted(),
    headers: { 'x-cindy-host-instance': 'fixture-host', 'x-cindy-ipc-document': document,
      'x-cindy-model-connection': stream.id,
      'x-cindy-ipc-contract': channel === DOCUMENT_LIFETIME_CONTROL ? '' : hostIpcFingerprint(findHostIpcEntry(channel)!) },
    body: { ...body, owner },
  });
  const open = async (document: string) => {
    const reply = await call(document, DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(reply.status, 200);
    return reply.body.result;
  };
  const document = 'provider-settings';
  const ticket = await open(document);
  const otherDocument = 'other-settings';
  const otherTicket = await open(otherDocument);
  const list = async () => {
    const reply = await call(document, fetchEntry.channel, {
      args: [{ ...spec, savedProviderId: initial.id }], documentTicket: ticket,
    });
    assert.equal(reply.status, 200);
    const result = reply.body.result as Awaited<ReturnType<typeof sources.modelsFetch>>;
    assert.ok(result.listingReceipt);
    return result.listingReceipt;
  };
  const save = (args: unknown[]) => call(document, updateEntry.channel, { args, documentTicket: ticket });
  assert.deepEqual((await call(document, updateEntry.channel, {
    args: [{ ...initial, name: 'Renamed' }, {}, { listingReceipts: {} }],
  })).body, { ok: true, result: { ok: true } });
  assert.equal((await read())?.name, 'Renamed');

  respond((_req, res) => res.end(JSON.stringify({ data: [{ id: 'upstream' }] })));
  const config = structuredClone({ ...initial, name: 'Renamed' });
  const models = [...config.runtimes.codex.models, { id: 'upstream', name: 'Upstream', discoveredMetadata: {}, listedUpstream: true }];
  config.runtimes.codex.models = models;
  const args = [config, {}, { listingReceipts: { codex: await list() } }];
  assert.equal((await call(document, updateEntry.channel, { args })).status, 403);
  assert.equal((await call(otherDocument, updateEntry.channel, { args, documentTicket: otherTicket })).status, 409);
  assert.deepEqual((await save(args)).body, { ok: true, result: { ok: true } });
  assert.deepEqual((await read())?.runtimes.codex?.models.filter(model => model.listedUpstream).map(model => model.id), ['upstream']);
  assert.equal((await save(args)).status, 409);
  for (const missing of [true, false]) {
    const id = missing ? 'replacement' : 'upstream';
    respond((_req, res) => res.end(JSON.stringify({ data: [{ id }] })));
    const refreshed = structuredClone(config);
    refreshed.runtimes.codex.models = models.map(model => model.id === 'upstream' && missing
      ? { ...model, missingUpstream: true } : model);
    assert.deepEqual((await save([refreshed, {}, { listingReceipts: { codex: await list() } }])).body,
      { ok: true, result: { ok: true } });
    const stored = (await read())?.runtimes.codex?.models;
    assert.deepEqual(stored?.map(model => model.id), ['manual', 'upstream']);
    assert.deepEqual(stored?.filter(model => model.missingUpstream).map(model => model.id), missing ? ['upstream'] : []);
  }
});

test('a newer listing supersedes an older response before the settings write', async t => {
  const { sources, makeCaller, spec, update, initial, read } = await refreshFixture(t);
  const list = () => sources.modelsFetch(makeCaller(), { ...spec, savedProviderId: initial.id });
  const older = await list();
  const newer = await list();
  assert.ok(older.listingReceipt && newer.listingReceipt);
  const save = (receipt: string) => update([initial, {}, { listingReceipts: { codex: receipt } }], makeCaller());
  const before = await read();
  await assert.rejects(async () => save(older.listingReceipt!));
  assert.deepEqual(await read(), before);
  await save(newer.listingReceipt);
});

test('a pending Codex reload confirmation permits one confirmed save with the same listing', async t => {
  const { sources, makeCaller, spec, update, initial, read } = await refreshFixture(t);
  const result = await sources.modelsFetch(makeCaller(), { ...spec, savedProviderId: initial.id });
  assert.ok(result.listingReceipt);
  const config = structuredClone(initial);
  Object.assign(config.runtimes.codex, { supportsImageGeneration: true, wireProtocol: 'openai-responses' });
  const options = { source: 'manual-settings', listingReceipts: { codex: result.listingReceipt } };
  const before = await read();
  assert.deepEqual(await update([config, {}, options], makeCaller()), {
    ok: false, confirmationRequired: 'codex-image-generation-reload', busyCount: 1,
  });
  assert.deepEqual(await read(), before);
  const confirm = async () => update([config, {}, { ...options, codexImageGenerationRestartPolicy: 'interrupt' }], makeCaller());
  await confirm();
  assert.equal((await read())?.runtimes.codex?.supportsImageGeneration, true);
  await assert.rejects(confirm);
});

test('switching a saved Pi protocol with fresh discovery keeps the model source on the Host', async t => {
  const f = await fixture(t, true);
  const initial: CustomProviderConfig = { id: 'fixture', name: 'Fixture', auth: { method: 'none' },
    runtimes: { pi: { baseUrl: f.url, wireProtocol: 'openai-chat', models: [{ id: 'a/gpt-5.5', name: 'GPT' }] } } };
  await createCustomProvider(initial);
  setCustomProviders([buildUserProvider(initial)]);
  const handlers = providerCustomFamily.bind({
    providerDocument: () => ({ diagnostics: f.sources }),
    assertWritable() {},
    providerCustom: {
      providerSettingsQueues: createProviderSettingsQueues(),
      providerCustom: {
        getConfig: () => ({
          customProviderHeaders: { splitCustomProviderHeaders: (config: unknown) => ({ config, headers: {} }) },
          publicViewsReadOnly: () => [], list: async () => [],
          mutationSecrets: { readHeaders: () => ({ 'x-saved': 'yes' }), readKey: () => null },
        }),
        codexHostChange: () => ({
          listBusyLocalSessionIds: () => [],
          prepare: async () => ({ async finalize() {}, cancel() {} }),
        }),
        hasProviderGroup: () => false,
      },
      withAvailabilityPolicyMutation: async (_id: string, run: () => unknown) => run(),
      broadcastProviderChanged() {}, broadcastReferenceModelPricingChanged() {},
      isOwnerCurrent: () => true, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0,
    },
  } as unknown as HostAssemblyContext);
  const update = handlers['maker:provider:custom:update'];
  f.respond((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'a/gpt-5.5', display_name: 'GPT',
      owned_by: 'A', magpie_label: 'GPT · Supplier A' }] }));
  });
  const fetched = await f.sources.modelsFetch(f.makeCaller(), {
    agent: 'pi', savedProviderId: initial.id, baseUrl: f.url, authMethod: 'none', wireProtocol: 'anthropic-messages',
  });
  assert.equal(fetched.ok, true);
  assert.equal(fetched.models?.[0]?.discoveredSource?.providerId, 'A');
  assert.equal(f.requests.at(-1)?.headers['anthropic-version'], '2023-06-01');
  const current = (await getCustomProvider(initial.id))!;
  const next = { ...current, runtimes: { pi: {
    ...current.runtimes.pi!, wireProtocol: 'anthropic-messages' as const,
    models: mergeDiscoveredRuntimeModels(current.runtimes.pi!.models, fetched.models!),
  } } };
  assert.deepEqual(await update([next, {}, { source: 'manual-settings' }], f.makeCaller()), { ok: true });
  const saved = (await getCustomProvider(initial.id))!;
  assert.equal(saved.runtimes.pi?.wireProtocol, 'anthropic-messages');
  assert.equal(saved.runtimes.pi?.models[0]?.discoveredSource?.providerId, 'A');
  assert.equal(saved.runtimes.pi?.models[0]?.discoveredSource?.label, 'GPT · Supplier A');
});

test('modelsFetch and testConnection refresh keep providerConfig.oauth cache in sync for rotating refresh tokens', async t => {
  const realNow = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: realNow });
  const root = await realpath(await mkdtemp(join(tmpdir(), 'provider-oauth-sync-')));
  configureUserDataDir(root);
  const occupancy = await acquireHostAdmission(root, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  const lease = Object.assign(occupancy.admission!, { assertDeliveryCurrent: () => occupancy.admission!.assertCurrent() });
  const db = new Database(join(root, 'providers.db'));
  db.exec("CREATE TABLE custom_providers (id TEXT PRIMARY KEY, name TEXT); INSERT INTO custom_providers VALUES ('fixture','original')");
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'owner');
  const prevOwner = getActiveDataOwnerPushStamp();
  configureHostOwner({ userDataDir: root, ownerId: 'owner' });
  const owner = getActiveDataOwnerPushStamp();
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: root, keyPromise: Promise.resolve(randomBytes(16)) });
  const config = createHostProviderConfig({
    profileDir: root, ownerId: 'owner', credentials,
    openExternal: async () => assert.fail('unexpected openExternal'),
    isProfileHeld: () => false, profileHoldGeneration: () => 0,
  });

  const tokenAttempts: string[] = [];
  let validRefresh = 'refresh-1';
  let refreshCount = 0;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/token') {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const sent = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('refresh_token') ?? '';
        tokenAttempts.push(sent);
        if (sent !== validRefresh) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        refreshCount += 1;
        validRefresh = `refresh-${refreshCount + 1}`;
        res.end(JSON.stringify({ access_token: `renewed-${refreshCount}`, refresh_token: validRefresh, expires_in: 180 }));
      });
      return;
    }
    if (req.url?.endsWith('/models')) {
      assert.equal(req.headers.authorization, `Bearer renewed-${refreshCount}`);
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'model' }] }));
      return;
    }
    assert.equal(req.headers.authorization, `Bearer renewed-${refreshCount}`);
    res.end(JSON.stringify({ id: 'resp_1', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], status: 'completed' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const oauthDescriptor = { authorizeUrl: url + '/authorize', tokenUrl: url + '/token', clientId: 'test', scopes: 'models' };
  setCustomProviders([buildUserProvider({
    id: 'fixture', name: 'Fixture', auth: { method: 'oauth', oauth: oauthDescriptor },
    runtimes: { codex: { baseUrl: url, models: [{ id: 'model', name: 'Model' }] } },
  })]);

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await config.close();
    setCustomProviders([]);
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (prevOwner.dataOwnerId) configureHostOwner({ userDataDir: root, ownerId: prevOwner.dataOwnerId });
    await rm(root, { recursive: true, force: true });
  });

  const authority = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => 0,
    assertWritable: () => lease.assertCurrent(),
  };
  const wired = wireWave4ModelProviders({
    account: { authenticated: true, realm: 'global' },
    admission: lease,
    captureWave4: () => null,
    eventHub: { publish() {} },
    sessionControlAdmission: { current: () => lease },
    taskWriteAdmission: authority,
    hostWriteRefusal: () => null,
    providerConfig: config,
    hostLog: { warn() {} },
    hostProviderSettings: { broadcastProviderChanged() {} },
  } as unknown as Parameters<typeof wireWave4ModelProviders>[0]);

  const doc = new AbortController();
  t.after(() => doc.abort());
  const now = Date.now();
  config.recipeSecretIo.write('fixture', JSON.stringify({ access_token: 'initial', refresh_token: 'refresh-1', expires_at: now + 300_000 }));
  assert.equal(await config.oauth.readGenericOAuthAccessToken('fixture', oauthDescriptor), 'initial');
  assert.deepEqual(tokenAttempts, []);

  t.mock.timers.tick(240_000);

  const fetchEntry = findHostIpcEntry('maker:provider:models-fetch')!;
  const testEntry = findHostIpcEntry('maker:provider:test-connection')!;
  const route = createHostIpcRoute({
    instanceId: 'fixture-host', entries: [fetchEntry, testEntry], readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => lease.assertCurrent(),
    bindings: {
      [fetchEntry.channel]: ([input], req) => wired.providerDocument(req).diagnostics.modelsFetch(req, input as Parameters<ReturnType<typeof wired.providerDocument>['diagnostics']['modelsFetch']>[1]),
      [testEntry.channel]: ([input], req) => wired.providerDocument(req).diagnostics.testConnection(req, input as Parameters<ReturnType<typeof wired.providerDocument>['diagnostics']['testConnection']>[1]),
    },
  });
  const stream = { id: 'fixture-stream', signal: doc.signal, registerDocument: () => ({ retire() {}, bindAuthenticatedRequest: () => true }) };
  const call = (channel: string, body: object) => route.handle({
    channel, caller: 'local-api:fixture-host', trustedNativeClient: true, documentStream: stream,
    assertCallerAuthorized: () => doc.signal.throwIfAborted(),
    headers: {
      'x-cindy-host-instance': 'fixture-host', 'x-cindy-ipc-document': 'provider-settings',
      'x-cindy-model-connection': stream.id,
      'x-cindy-ipc-contract': channel === DOCUMENT_LIFETIME_CONTROL ? '' : hostIpcFingerprint(findHostIpcEntry(channel)!),
    },
    body: { ...body, owner },
  });
  const opened = await call(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
  assert.equal(opened.status, 200);
  const ticket = opened.body.result;

  const fetched = await call(fetchEntry.channel, {
    args: [{ baseUrl: url, agent: 'codex', savedProviderId: 'fixture', authMethod: 'oauth' }],
    documentTicket: ticket,
  });
  assert.equal(fetched.status, 200);
  assert.equal((fetched.body.result as { ok: boolean }).ok, true);
  assert.deepEqual(tokenAttempts, ['refresh-1']);

  assert.equal(await config.oauth.readGenericOAuthAccessToken('fixture', oauthDescriptor), 'renewed-1');
  assert.deepEqual(tokenAttempts, ['refresh-1']);

  t.mock.timers.tick(90_000);
  const tested = await call(testEntry.channel, {
    args: [{ kind: 'saved', providerId: 'fixture', agent: 'codex' }],
    documentTicket: ticket,
  });
  assert.equal(tested.status, 200);
  assert.equal((tested.body.result as { ok: boolean }).ok, true);
  assert.deepEqual(tokenAttempts, ['refresh-1', 'refresh-2']);

  assert.equal(await config.oauth.readGenericOAuthAccessToken('fixture', oauthDescriptor), 'renewed-2');
  assert.deepEqual(tokenAttempts, ['refresh-1', 'refresh-2']);
});

async function oauthSyncHarness(t: TestContext, options: {
  onToken(req: IncomingMessage, res: ServerResponse, sent: string, count: number): void;
}) {
  const realNow = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: realNow });
  const root = await realpath(await mkdtemp(join(tmpdir(), 'provider-oauth-concurrent-')));
  configureUserDataDir(root);
  const occupancy = await acquireHostAdmission(root, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  const lease = Object.assign(occupancy.admission!, { assertDeliveryCurrent: () => occupancy.admission!.assertCurrent() });
  const db = new Database(join(root, 'providers.db'));
  db.exec("CREATE TABLE custom_providers (id TEXT PRIMARY KEY, name TEXT); INSERT INTO custom_providers VALUES ('fixture','original')");
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'owner');
  const prevOwner = getActiveDataOwnerPushStamp();
  configureHostOwner({ userDataDir: root, ownerId: 'owner' });
  const owner = getActiveDataOwnerPushStamp();
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: root, keyPromise: Promise.resolve(randomBytes(16)) });
  const hold = { held: false, generation: 0 };
  const config = createHostProviderConfig({
    profileDir: root, ownerId: 'owner', credentials,
    openExternal: async () => assert.fail('unexpected openExternal'),
    isProfileHeld: () => hold.held, profileHoldGeneration: () => hold.generation,
  });

  const tokenAttempts: string[] = [];
  let tokenCount = 0;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/token') {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const sent = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('refresh_token') ?? '';
        tokenAttempts.push(sent);
        tokenCount += 1;
        options.onToken(req, res, sent, tokenCount);
      });
      return;
    }
    if (req.url?.endsWith('/models')) {
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'model' }] }));
      return;
    }
    res.end(JSON.stringify({ id: 'resp_1', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], status: 'completed' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const oauthDescriptor = { authorizeUrl: url + '/authorize', tokenUrl: url + '/token', clientId: 'test', scopes: 'models' };
  setCustomProviders([buildUserProvider({
    id: 'fixture', name: 'Fixture', auth: { method: 'oauth', oauth: oauthDescriptor },
    runtimes: { codex: { baseUrl: url, models: [{ id: 'model', name: 'Model' }] } },
  })]);

  const doc = new AbortController();
  t.after(async () => {
    doc.abort();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await config.close();
    setCustomProviders([]);
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (prevOwner.dataOwnerId) configureHostOwner({ userDataDir: root, ownerId: prevOwner.dataOwnerId });
    await rm(root, { recursive: true, force: true });
  });

  const authority = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => hold.generation,
    assertWritable: () => { if (hold.held) throw Error('profile held'); lease.assertCurrent(); },
  };
  const wired = wireWave4ModelProviders({
    account: { authenticated: true, realm: 'global' },
    admission: lease,
    captureWave4: () => null,
    eventHub: { publish() {} },
    sessionControlAdmission: { current: () => lease },
    taskWriteAdmission: authority,
    hostWriteRefusal: () => null,
    providerConfig: config,
    hostLog: { warn() {} },
    hostProviderSettings: { broadcastProviderChanged() {} },
  } as unknown as Parameters<typeof wireWave4ModelProviders>[0]);

  const fetchEntry = findHostIpcEntry('maker:provider:models-fetch')!;
  const route = createHostIpcRoute({
    instanceId: 'fixture-host', entries: [fetchEntry], readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => lease.assertCurrent(),
    bindings: {
      [fetchEntry.channel]: ([input], req) => wired.providerDocument(req).diagnostics.modelsFetch(req, input as Parameters<ReturnType<typeof wired.providerDocument>['diagnostics']['modelsFetch']>[1]),
    },
  });
  const stream = { id: 'fixture-stream', signal: doc.signal, registerDocument: () => ({ retire() {}, bindAuthenticatedRequest: () => true }) };
  const call = (channel: string, body: object) => route.handle({
    channel, caller: 'local-api:fixture-host', trustedNativeClient: true, documentStream: stream,
    assertCallerAuthorized: () => doc.signal.throwIfAborted(),
    headers: {
      'x-cindy-host-instance': 'fixture-host', 'x-cindy-ipc-document': 'provider-settings',
      'x-cindy-model-connection': stream.id,
      'x-cindy-ipc-contract': channel === DOCUMENT_LIFETIME_CONTROL ? '' : hostIpcFingerprint(findHostIpcEntry(channel)!),
    },
    body: { ...body, owner },
  });
  const opened = await call(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
  assert.equal(opened.status, 200);
  const ticket = opened.body.result;
  const modelsFetch = () => call(fetchEntry.channel, {
    args: [{ baseUrl: url, agent: 'codex', savedProviderId: 'fixture', authMethod: 'oauth' }],
    documentTicket: ticket,
  });

  const now = Date.now();
  config.recipeSecretIo.write('fixture', JSON.stringify({
    access_token: 'initial', refresh_token: 'refresh-1', expires_at: now + 60_000,
  }));
  return { config, oauthDescriptor, hold, tokenAttempts, modelsFetch };
}

function observeModelRead(t: TestContext, h: Awaited<ReturnType<typeof oauthSyncHarness>>) {
  const read = Promise.withResolvers<void>();
  const storage = h.config.recipeSecretIo;
  const original = storage.readStrict;
  t.mock.method(storage, 'readStrict', (id: string) => {
    const value = original(id);
    if (id === 'fixture') read.resolve();
    return value;
  });
  return read.promise;
}

test('modelsFetch joins a pending chat renewal when refresh tokens do not rotate', async t => {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = await oauthSyncHarness(t, {
    onToken(_req, res) {
      arrived.resolve();
      void release.promise.then(() => {
        res.end(JSON.stringify({ access_token: 'renewed', refresh_token: 'refresh-1', expires_in: 180 }));
      });
    },
  });
  const chat = h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor);
  await arrived.promise;
  const started = observeModelRead(t, h);
  const models = h.modelsFetch();
  await started;
  release.resolve();
  const fetched = await models;
  assert.equal(fetched.status, 200);
  assert.equal((fetched.body.result as { ok: boolean }).ok, true);
  assert.equal(await chat, 'renewed');
  assert.equal(await h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor), 'renewed');
  assert.deepEqual(h.tokenAttempts, ['refresh-1']);
});

test('chat joins a pending modelsFetch renewal without replaying a consumed refresh token', async t => {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = await oauthSyncHarness(t, {
    onToken(_req, res, _sent, count) {
      if (count > 1) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      arrived.resolve();
      void release.promise.then(() => {
        res.end(JSON.stringify({ access_token: 'renewed-1', refresh_token: 'refresh-2', expires_in: 180 }));
      });
    },
  });
  const models = h.modelsFetch();
  await arrived.promise;
  const chat = h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor);
  release.resolve();
  const fetched = await models;
  assert.equal(fetched.status, 200);
  assert.equal((fetched.body.result as { ok: boolean }).ok, true);
  assert.equal(await chat, 'renewed-1');
  assert.equal(await h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor), 'renewed-1');
  assert.deepEqual(h.tokenAttempts, ['refresh-1']);
});

for (const withChat of [false, true]) {
  test(`replacing modelsFetch retries a cancelled renewal once (waiting chat: ${withChat})`, async t => {
    const arrived = Promise.withResolvers<void>();
    const h = await oauthSyncHarness(t, {
      onToken(_req, res, _sent, count) {
        if (count === 1) return arrived.resolve();
        res.end(JSON.stringify({ access_token: `renewed-${count}`, expires_in: 180 }));
      },
    });
    t.mock.timers.tick(61_000);
    const first = h.modelsFetch();
    await arrived.promise;
    const chat = withChat ? h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor) : null;
    const [cancelled, fetched, token] = await Promise.all([first, h.modelsFetch(), chat]);
    assert.notEqual(cancelled.status, 200);
    assert.equal(fetched.status, 200);
    assert.equal((fetched.body.result as { ok: boolean }).ok, true);
    if (withChat) assert.equal(token, 'renewed-2');
    assert.deepEqual(h.tokenAttempts, ['refresh-1', 'refresh-1']);
  });
}

test('chat can renew after a shared modelsFetch renewal fails', async t => {
  const arrived = Promise.withResolvers<ServerResponse>();
  const h = await oauthSyncHarness(t, {
    onToken(_req, res, _sent, count) {
      if (count === 1) return arrived.resolve(res);
      res.end(JSON.stringify({ access_token: 'renewed-2', expires_in: 180 }));
    },
  });
  t.mock.timers.tick(61_000);
  const models = h.modelsFetch();
  const response = await arrived.promise;
  const chat = h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor);
  response.writeHead(503).end();
  assert.equal(await chat, 'renewed-2');
  assert.equal(((await models).body.result as { ok: boolean }).ok, false);
  assert.deepEqual(h.tokenAttempts, ['refresh-1', 'refresh-1']);
});

test('chat does not retry a failed shared renewal after a desktop account switch', async t => {
  const arrived = Promise.withResolvers<ServerResponse>();
  const h = await oauthSyncHarness(t, {
    onToken(_req, res, _sent, count) {
      if (count === 1) return arrived.resolve(res);
      res.writeHead(503).end();
    },
  });
  t.mock.timers.tick(61_000);
  const models = h.modelsFetch();
  const response = await arrived.promise;
  const chat = h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor);
  h.hold.held = true;
  h.hold.generation += 1;
  h.config.recipeSecretIo.write('fixture', JSON.stringify({
    access_token: 'account-b', refresh_token: 'refresh-b', expires_at: Date.now() + 300_000,
  }));
  h.hold.held = false;
  response.writeHead(503).end();
  await assert.rejects(chat, /provider_oauth_login_changed/);
  assert.notEqual((await models).status, 200);
  assert.deepEqual(h.tokenAttempts, ['refresh-1']);
  assert.equal(await h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor), 'account-b');
});

test('modelsFetch renewing a replacement account after a hold still advances login generation', async t => {
  const chatTokenArrived = Promise.withResolvers<void>();
  const releaseChatToken = Promise.withResolvers<void>();
  const h = await oauthSyncHarness(t, {
    onToken(_req, res, sent) {
      if (sent === 'refresh-1') {
        chatTokenArrived.resolve();
        void releaseChatToken.promise.then(() => {
          res.end(JSON.stringify({ access_token: 'renewed-a', refresh_token: 'refresh-1', expires_in: 180 }));
        });
        return;
      }
      assert.equal(sent, 'refresh-b');
      res.end(JSON.stringify({ access_token: 'renewed-b', refresh_token: 'refresh-b', expires_in: 180 }));
    },
  });

  const chatRead = h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor);
  await chatTokenArrived.promise;

  h.hold.held = true;
  h.hold.generation += 1;
  h.config.recipeSecretIo.write('fixture', JSON.stringify({
    access_token: 'account-b', refresh_token: 'refresh-b', expires_at: Date.now() + 60_000,
  }));
  h.hold.held = false;

  const fetched = await h.modelsFetch();
  assert.equal(fetched.status, 200);
  assert.equal((fetched.body.result as { ok: boolean }).ok, true);

  releaseChatToken.resolve();
  await assert.rejects(chatRead, /provider_oauth_login_changed/);
  assert.equal(await h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor), 'renewed-b');
});

test('modelsFetch renewal followed by a desktop account switch during a hold still rejects the stale chat read', async t => {
  const modelsTokenArrived = Promise.withResolvers<void>();
  const releaseModelsToken = Promise.withResolvers<void>();
  const h = await oauthSyncHarness(t, {
    onToken(_req, res) {
      modelsTokenArrived.resolve();
      void releaseModelsToken.promise.then(() => {
        res.end(JSON.stringify({ access_token: 'renewed-a-models', refresh_token: 'refresh-1', expires_in: 180 }));
      });
    },
  });

  const models = h.modelsFetch();
  await modelsTokenArrived.promise;
  const chatRead = h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor);
  const rejected = assert.rejects(chatRead, /provider_oauth_login_changed/);
  const sync = h.config.oauth.syncRefreshedGenericOAuthToken;
  t.mock.method(h.config.oauth, 'syncRefreshedGenericOAuthToken', (...args: Parameters<typeof sync>) => {
    sync(...args);
    h.hold.held = true;
    h.hold.generation += 1;
    h.config.recipeSecretIo.write('fixture', JSON.stringify({
      access_token: 'account-b', refresh_token: 'refresh-b', expires_at: Date.now() + 300_000,
    }));
    h.hold.held = false;
  });
  releaseModelsToken.resolve();
  assert.notEqual((await models).status, 200);
  assert.deepEqual(h.tokenAttempts, ['refresh-1']);
  await rejected;
  assert.equal(await h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor), 'account-b');
});

for (const ttl of [60, 180]) {
  test(`grace-window rotation with a delayed chat response keeps the latest refresh token (ttl ${ttl})`, async t => {
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let latest = 1;
    const h = await oauthSyncHarness(t, {
      onToken(_req, res, sent, count) {
        if (sent !== 'refresh-1' && sent !== `refresh-${latest}`) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        const issue = () => {
          latest++;
          return JSON.stringify({ access_token: `access-${latest}`, refresh_token: `refresh-${latest}`, expires_in: ttl });
        };
        if (count === 1) {
          const early = ttl === 180 ? issue() : null;
          arrived.resolve();
          void release.promise.then(() => { res.end(early ?? issue()); });
        } else res.end(issue());
      },
    });
    const read = () => h.config.oauth.readGenericOAuthAccessToken('fixture', h.oauthDescriptor);
    const chat = read();
    await arrived.promise;
    const started = observeModelRead(t, h);
    const models = h.modelsFetch();
    await started;
    release.resolve();
    assert.equal(((await models).body.result as { ok: boolean }).ok, true);
    assert.equal(await chat, 'access-2');
    assert.deepEqual(h.tokenAttempts, ['refresh-1']);
    assert.equal(((await h.modelsFetch()).body.result as { ok: boolean }).ok, true);
    const expected = ttl === 60 ? 3 : 2;
    assert.equal(JSON.parse(h.config.recipeSecretIo.readStrict('fixture')!).refresh_token, `refresh-${expected}`);
    t.mock.timers.tick((ttl + 1) * 1000);
    assert.equal(await read(), `access-${expected + 1}`);
    assert.equal(h.tokenAttempts.at(-1), `refresh-${expected}`);
  });
}
