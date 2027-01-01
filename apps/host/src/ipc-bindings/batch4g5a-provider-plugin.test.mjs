import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import '../boot-settings.ts';

import { HOST_IPC_FAMILIES, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { flushMainLogSync, initLogger } from '../../../desktop/src/main/logger.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { HOST_FAMILY_ASSEMBLY, assembleHostFamilies } from '../assembly/manifest.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

const INSTANCE = 'batch4g5a-fixture';
const TOKEN = 'batch4g5a-loopback-token';
const FAMILIES = ['maker-agent-resource-settings', 'maker-subscription-pool', 'plugin-author'];
const ENTRIES = FAMILIES.flatMap(family => HOST_IPC_FAMILIES[family]);

const tree = root => fs.readdirSync(root, { recursive: true })
  .map(String).sort().map(file => {
    const full = path.join(root, file);
    const info = fs.lstatSync(full, { bigint: true });
    return [file, info.isFile() ? createHash('sha256').update(fs.readFileSync(full)).digest('hex') : null];
  });

const respond = (response, code, data) => {
  response.writeHead(code, { 'content-type': 'application/json' });
  response.end(JSON.stringify(data));
};

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const LOG_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4g5a-logs-')));
initLogger({ logDir: LOG_DIR, level: 'debug', isPackaged: true, version: 'batch4g5a-fixture' });
after(() => fs.rmSync(LOG_DIR, { recursive: true, force: true }));
const readLog = () => {
  flushMainLogSync();
  return fs.readdirSync(LOG_DIR)
    .filter(name => name.endsWith('.log')).sort()
    .map(name => fs.readFileSync(path.join(LOG_DIR, name), 'utf8')).join('');
};

const pluginSummary = {
  id: 'plugin-1',
  ghostId: 'fixture.ghost',
  name: 'Fixture Plugin',
  myRole: 'creator',
  status: 'active',
};

async function fixture(t, {
  upstream: handleUpstream, tokenHook, readUsage = async () => undefined,
  readProviderAccountUsage = async () => ({ status: 'unavailable', accounts: [] }),
} = {}) {
  t = lifoCleanup(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4g5a-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  configureUserDataDir(profile);
  const setOwner = ownerId => configureHostOwner({ userDataDir: profile, ownerId });
  setOwner('owner-a');
  t.after(() => setOwner(null));

  const upstreamCalls = [];
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const call = { method: request.method, url: request.url, body, authorization: request.headers.authorization };
    upstreamCalls.push(call);
    try {
      const result = await handleUpstream?.(call) ?? { status: 404, body: { error: 'unexpected fixture route' } };
      return respond(response, result.status ?? 200, result.body ?? {});
    } catch {
      return respond(response, 500, {});
    }
  });
  const upstreamUrl = await listen(t, upstream);

  const serverApi = createHostServerApi({
    token: () => { tokenHook?.(); return TOKEN; },
    locale: () => 'en',
    refresh: async () => false,
    invalidate: async () => {},
  });

  let held = false;
  let holdGeneration = 0;
  const assertWritable = () => { if (held) throw holdError('desktop-handover'); };
  let boundaryPending = false;
  let ownerKeyValue = 'org-owner-key';
  const isOwnerCurrent = ingress => {
    if (boundaryPending) return false;
    const now = getActiveDataOwnerPushStamp();
    return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
  };
  const families = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, testAssemblyContext({
    ownerIngress: { isOwnerCurrent, isOwnerBoundaryPending: () => boundaryPending },
    subscriptionPoolQuota: { readUsage, readProviderAccountUsage },
    pluginAuthor: {
      fetch: serverApi,
      pluginBaseUrl: () => upstreamUrl,
      authBaseUrl: () => upstreamUrl,
      clientVersion: () => '9.9.9',
      ownerKey: () => ownerKeyValue,
    },
    assertWritable,
    profileHoldGeneration: () => holdGeneration,
  }));
  const bindings = {
    ...families['maker-agent-resource-settings'],
    ...families['maker-subscription-pool'],
    ...families['plugin-author'],
  };
  const events = [];
  const route = createHostIpcRoute({
    instanceId: INSTANCE,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable,
    bindings,
    entries: ENTRIES,
    log: event => events.push(event),
  });
  const getAuthState = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const server = createHostServer({
    token: TOKEN,
    instanceId: INSTANCE,
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
    getAuthState,
  });
  const baseUrl = await listen(t, server);
  const replies = [];
  const proxy = createHostIpcProxy({
    baseUrl, token: TOKEN, instanceId: INSTANCE,
    readOwner: getAuthState,
    applyAuthState() {},
    async fetch(input, options) {
      const response = await fetch(input, options);
      if (String(input).startsWith(baseUrl + '/api/ipc/')) {
        replies.push({ status: response.status, body: await response.clone().json() });
      }
      return response;
    },
  });

  return {
    profile, setOwner, upstreamCalls, events, replies, bindings,
    hold: value => { if (value && !held) holdGeneration += 1; held = value; },
    boundary: value => { boundaryPending = value; },
    setOwnerKey: value => { ownerKeyValue = value; },
    invoke: (channel, args = []) => proxy.invoke(findHostIpcEntry(channel), args),
    logMark: () => readLog().length,
    logText: (from = 0) => readLog().slice(from),
    assertNoMismatch: () => assert.deepEqual(events.filter(event => event.outcome === 'result_mismatch'), []),
  };
}

test('agent resource settings read without writing, write under the owner and stop during a hold', { timeout: 10000 }, async t => {
  const h = await fixture(t);
  const before = tree(h.profile);
  const defaults = await h.invoke('maker:agent-resource-settings:get');
  assert.deepEqual(defaults.defaults, { maxConcurrentCommands: Math.min(64, Math.max(2, Math.ceil(os.availableParallelism() / 2))), processPriority: 'low', capToolchainThreads: true, maxDelegationDepth: 4, saveWhenPowerIsShort: true });
  assert.equal(defaults.isCustomized, false);
  assert.deepEqual(tree(h.profile), before, 'a read must not create the settings file');

  const written = await h.invoke('maker:agent-resource-settings:set', [{ key: 'maxConcurrentCommands', value: 63 }]);
  assert.equal(written.maxConcurrentCommands, 63);
  assert.equal(written.isCustomized, true);
  assert.ok(written.customizedKeys.includes('maxConcurrentCommands'));
  assert.deepEqual(await h.invoke('maker:agent-resource-settings:get'), written, 'the read-only get answers what set answered');
  const file = path.join(h.profile, 'agent-resource-settings.json');
  const onDisk = fs.readFileSync(file, 'utf8');

  h.hold(true);
  await assert.rejects(h.invoke('maker:agent-resource-settings:set', [{ key: 'processPriority', value: 'low' }]), { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.readFileSync(file, 'utf8'), onDisk, 'a hold must not change the file');
  const heldRead = await h.invoke('maker:agent-resource-settings:get');
  assert.equal(heldRead.maxConcurrentCommands, 63, 'reads stay available during a hold');
  h.hold(false);

  await assert.rejects(h.invoke('maker:agent-resource-settings:set', [{ key: 'maxConcurrentCommands', value: 999 }]), { code: 'INVALID_PARAMS' });
  assert.equal(fs.readFileSync(file, 'utf8'), onDisk, 'an invalid value must not write');

  h.setOwner('owner-b');
  const switched = await h.invoke('maker:agent-resource-settings:get');
  assert.equal(typeof switched.maxConcurrentCommands, 'number', 'the new owner reads its own profile');
  h.assertNoMismatch();
});

test('subscription pool quota keeps the conservative Host answer and drops a read that straddles an owner switch', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let usage = { plan: 'max' };
  const h = await fixture(t, {
    readUsage: async () => {
      started.resolve();
      await release.promise;
      return usage;
    },
  });

  const pending = h.invoke('maker:subscription-pool:quota', ['anthropic']);
  await started.promise;
  h.setOwner('owner-b');
  release.resolve();
  await assert.rejects(pending, { code: 'OWNER_CHANGED' });
  assert.deepEqual(h.replies.at(-1), {
    status: 409,
    body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } },
  });
  assert.equal(h.events.at(-1)?.outcome, 'owner_scope_changed');
  h.assertNoMismatch();
});

test('subscription pool quota answers usage, scheduling and availability without fabricating capacity', { timeout: 10000 }, async t => {
  const usage = { claudeUsage: { subscriptionType: 'max' } };
  const h = await fixture(t, { readUsage: async () => usage });
  assert.deepEqual(await h.invoke('maker:subscription-pool:quota', ['anthropic']), {
    providerId: 'anthropic', pooled: true, usage,
  });
  assert.deepEqual(await h.invoke('maker:subscription-pool:quota', ['anthropic', 'claude-sonnet-4-6', { scheduling: 1, ownComputer: true }]), {
    providerId: 'anthropic', model: 'claude-sonnet-4-6', scheduling: null,
  });
  assert.deepEqual(await h.invoke('maker:subscription-pool:quota', ['openai', 'gpt-5']), {
    providerId: 'openai', model: 'gpt-5', available: null,
  });
  await assert.rejects(h.invoke('maker:subscription-pool:quota', ['not a provider']), { code: 'INVALID_PARAMS' });
  h.assertNoMismatch();
});

test('the Host proxy exposes only public provider quota fields and guards the owner boundary', async t => {
  const providerId = 'kimi-code';
  const account = {
    providerId, status: 'available', updatedAtMs: 25, credits: null, creditsUnlimited: null, prepaidUsd: null,
    windows: [{ kind: 'week', label: null, usedPercent: 30, windowMinutes: 10080, resetsAtMs: 9000,
      models: ['fixture-model'], allowance: { remaining: 7, total: 10, unit: 'tokens' } }],
    balances: [{ currency: 'USD', amount: 0 }], quotaBalances: [{ unit: 'credits', remaining: 7, total: null, resetsAtMs: null }],
  };
  const seen = [];
  const h = await fixture(t, {
    readProviderAccountUsage: async id => {
      seen.push(id);
      return { status: 'available', accounts: [{ ...account, identity: 'private@example.test',
        windows: [{ ...account.windows[0], credential: 'private-fixture' }] }] };
    },
  });
  const readQuota = query => h.invoke('maker:provider-account-usage', [query]);
  for (const query of [{}, { providerId }]) {
    assert.deepEqual(await readQuota(query), { status: 'available', accounts: [account] });
  }
  await assert.rejects(readQuota({ providerId, secret: 'fixture' }), { code: 'INVALID_PARAMS' });
  await assert.rejects(readQuota({ providerId: 'other-provider' }), { code: 'SUBSCRIPTION_ACCOUNT_FAILED' });
  h.boundary(true);
  await assert.rejects(readQuota({ providerId }), { code: 'OWNER_CHANGED' });
  assert.deepEqual(seen, [undefined, providerId, 'other-provider']);
});

test('plugin author reads and writes reach the server, map failures and honour hold', { timeout: 15000 }, async t => {
  let failure = null;
  const h = await fixture(t, {
    upstream: call => {
      if (failure) return failure;
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/personal/plugins') return { body: { plugins: [pluginSummary], nextCursor: null } };
      if (url.pathname === '/api/me/skill-audience-departments') return { body: { departments: [{ id: 'd1', name: 'Design', parentId: null, sortOrder: 1 }] } };
      if (url.pathname === '/api/personal/plugins/plugin-1' && call.method === 'PATCH') return { body: { plugin: pluginSummary } };
      if (url.pathname === '/api/personal/plugins/plugin-1/maintainers') return { body: { maintainers: [] } };
      return { status: 404, body: { error: { code: 'NOT_FOUND' } } };
    },
  });
  const before = tree(h.profile);
  const page = await h.invoke('plugin-author:list-plugins');
  assert.equal(page.plugins[0].name, 'Fixture Plugin');
  const departments = await h.invoke('plugin-author:departments');
  assert.equal(departments[0].id, 'd1');
  assert.equal(h.upstreamCalls[0].authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(tree(h.profile), before, 'author management keeps no local state');

  await h.invoke('plugin-author:update-plugin', [{ pluginId: 'plugin-1', update: { status: 'disabled' } }]);
  const update = h.upstreamCalls.find(call => call.url === '/api/personal/plugins/plugin-1');
  assert.equal(update.method, 'PATCH');
  assert.deepEqual(update.body, { status: 'disabled' });

  const calls = h.upstreamCalls.length;
  h.hold(true);
  await assert.rejects(h.invoke('plugin-author:update-plugin', [{ pluginId: 'plugin-1', update: { status: 'active' } }]), { code: 'PRECONDITION_FAILED' });
  assert.equal(h.upstreamCalls.length, calls, 'a hold must not reach the server');
  h.hold(false);

  failure = { status: 403, body: { error: { code: 'FORBIDDEN' } } };
  await assert.rejects(h.invoke('plugin-author:departments'), { code: 'PERMISSION_DENIED' });
  failure = { status: 404, body: { error: { code: 'NOT_FOUND' } } };
  await assert.rejects(h.invoke('plugin-author:maintainers', ['plugin-1']), { code: 'NOT_FOUND' });
  failure = null;

  const invalidCalls = h.upstreamCalls.length;
  await assert.rejects(h.invoke('plugin-author:search-colleagues', ['']), { code: 'INVALID_PARAMS' });
  assert.equal(h.upstreamCalls.length, invalidCalls, 'invalid params stop before the server');

  h.boundary(true);
  await assert.rejects(h.invoke('plugin-author:list-plugins'), { code: 'OWNER_CHANGED' });
  h.boundary(false);

  const log = h.logText();
  assert.equal(log.includes(TOKEN), false, 'the token never reaches the Host log');
  h.assertNoMismatch();
});

test('plugin author drops a response that arrives after the account changed', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = await fixture(t, {
    upstream: async call => {
      if (new URL(call.url, 'http://127.0.0.1').pathname === '/api/personal/plugins') {
        started.resolve();
        await release.promise;
        return { body: { plugins: [pluginSummary], nextCursor: null } };
      }
      return { status: 404, body: {} };
    },
  });
  const read = h.invoke('plugin-author:list-plugins');
  await started.promise;
  h.setOwner('owner-b');
  release.resolve();
  await assert.rejects(read, { code: 'OWNER_CHANGED' });
  assert.deepEqual(h.replies.at(-1), {
    status: 409,
    body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } },
  });
  assert.equal(h.events.at(-1)?.outcome, 'owner_scope_changed');
  h.assertNoMismatch();
});

test('colleague lookup stays a read during and across a profile hold', { timeout: 10000 }, async t => {
  let cycle = false;
  const member = { membershipId: 'member-1', displayName: 'Fixture', email: null, active: true };
  const h = await fixture(t, {
    tokenHook: () => {
      if (cycle) queueMicrotask(() => { h.hold(true); h.hold(false); });
    },
    upstream: () => ({ body: { members: [member] } }),
  });
  h.hold(true);
  assert.deepEqual(await h.invoke('plugin-author:lookup-colleagues', [['member-1']]), [member]);
  h.hold(false);
  cycle = true;
  assert.deepEqual(await h.invoke('plugin-author:lookup-colleagues', [['member-1']]), [member]);
  assert.deepEqual(h.upstreamCalls.map(({ method, url, body }) => [method, url, body]),
    Array.from({ length: 2 }, () => ['POST', '/api/me/colleagues/lookup', { membershipIds: ['member-1'] }]));
  h.assertNoMismatch();
});


test('each binding refuses a stale owner before it reads or writes anything', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = await fixture(t, {
    readUsage: async () => {
      started.resolve();
      await release.promise;
      return { plan: 'max' };
    },
    upstream: () => ({ body: { departments: [] } }),
  });
  const ctx = {
    caller: 'local',
    owner: { ...getActiveDataOwnerPushStamp() },
    signal: new AbortController().signal,
  };
  const invalidSearch = h.bindings['plugin-author:search-colleagues']([''], ctx);
  await assert.rejects(invalidSearch, { code: 'INVALID_PARAMS' });
  assert.equal(h.upstreamCalls.length, 0, 'a handler-level invalid argument never reaches the server');
  const read = h.bindings['maker:subscription-pool:quota'](['anthropic'], ctx);
  await started.promise;
  h.setOwner('owner-b');

  const calls = h.upstreamCalls.length;
  await assert.rejects(h.bindings['plugin-author:departments']([], ctx), { code: 'OWNER_CHANGED' });
  assert.equal(h.upstreamCalls.length, calls, 'a stale owner never reaches the server');

  await assert.rejects(async () => h.bindings['maker:agent-resource-settings:set'](
    [{ key: 'processPriority', value: 'low' }], ctx), { code: 'OWNER_CHANGED' });
  assert.equal(fs.existsSync(path.join(h.profile, 'agent-resource-settings.json')), false,
    'a stale owner never creates the settings file');

  release.resolve();
  await assert.rejects(read, { code: 'OWNER_CHANGED' });
  h.assertNoMismatch();
});

test('agent resource settings get keeps an unreadable file byte for byte, during a hold and after it', { timeout: 10000 }, async t => {
  const h = await fixture(t);
  const file = path.join(h.profile, 'agent-resource-settings.json');
  const truncated = '{"maxConcurrentCommands":4,';
  fs.writeFileSync(file, truncated);
  const before = tree(h.profile);

  h.hold(true);
  await assert.rejects(h.invoke('maker:agent-resource-settings:get'), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(tree(h.profile), before, 'a read during a hold changes nothing in the profile');
  h.hold(false);
  await assert.rejects(h.invoke('maker:agent-resource-settings:get'), { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.readFileSync(file, 'utf8'), truncated, 'a read never repairs the file');

  const repaired = await h.invoke('maker:agent-resource-settings:set', [{ key: 'processPriority', value: 'lowest' }]);
  assert.equal(repaired.processPriority, 'lowest');
  const { maxConcurrentCommands, capToolchainThreads } = repaired.defaults;
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { maxConcurrentCommands, processPriority: 'lowest', capToolchainThreads });
  assert.deepEqual(await h.invoke('maker:agent-resource-settings:get'), repaired);
  h.assertNoMismatch();
});

const AUTHOR_WRITES = [
  ['update-plugin', { pluginId: 'plugin-1', update: { status: 'disabled' } }, { plugin: pluginSummary }],
  ['cancel-review', { pluginId: 'plugin-1', releaseId: 'release-1' }, { release: { id: 'release-1', version: '1.0.0' } }],
  ['add-maintainer', { pluginId: 'plugin-1', membershipId: 'member-1' },
    { maintainer: { id: 'grant-1', authorizationRole: 'maintainer', membershipId: 'member-1', displayName: null, email: null } }],
  ['remove-maintainer', { pluginId: 'plugin-1', authorizationId: 'grant-1' }, {}],
];
const LATE_BOUNDARIES = [
  ['a hold', h => h.hold(true), 'PRECONDITION_FAILED'],
  ['a whole hold cycle', h => { h.hold(true); h.hold(false); }, 'PRECONDITION_FAILED'],
  ['an account switch', h => h.setOwner('owner-b'), 'OWNER_CHANGED'],
];
for (const [channel, args, body] of AUTHOR_WRITES) {
  for (const [boundary, move, code] of LATE_BOUNDARIES) {
    test(`plugin-author:${channel} is not sent when ${boundary} lands between the token read and the dispatch`, { timeout: 10000 }, async t => {
      let armed = false;
      const h = await fixture(t, {
        tokenHook: () => {
          if (!armed) return;
          armed = false;
          queueMicrotask(() => move(h));
        },
        upstream: () => ({ body }),
      });
      armed = true;
      await assert.rejects(h.invoke(`plugin-author:${channel}`, [args]), { code });
      assert.equal(armed, false, 'the boundary was armed by the token read');
      assert.deepEqual(h.upstreamCalls, [], 'the write never reached the server');
    });
  }
}

test('update-plugin does not send its change when a hold starts during its audience read', { timeout: 10000 }, async t => {
  const visibilityAudience = { type: 'matchAny', roles: ['model_admin'] };
  const h = await fixture(t, {
    upstream: call => {
      if (call.method === 'GET') h.hold(true);
      return { body: { plugin: { ...pluginSummary, visibilityAudience } } };
    },
  });
  await assert.rejects(h.invoke('plugin-author:update-plugin', [{ pluginId: 'plugin-1', update: { visibilityAudience } }]),
    { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(h.upstreamCalls.map(call => call.method), ['GET'], 'the read ran, the PATCH did not');
});

test('cancel-review and remove-maintainer succeed without a contract mismatch', { timeout: 10000 }, async t => {
  const h = await fixture(t, {
    upstream: call => ({ body: call.method === 'DELETE' ? {} : { release: { id: 'release-1', version: '1.0.0' } } }),
  });
  assert.equal(await h.invoke('plugin-author:cancel-review', [{ pluginId: 'plugin-1', releaseId: 'release-1' }]), undefined);
  assert.equal(await h.invoke('plugin-author:remove-maintainer', [{ pluginId: 'plugin-1', authorizationId: 'grant-1' }]), undefined);
  assert.deepEqual(h.upstreamCalls.map(call => call.method), ['POST', 'DELETE']);
  assert.deepEqual(h.events.map(event => [event.channel, event.outcome]), [
    ['plugin-author:cancel-review', 'ok'],
    ['plugin-author:remove-maintainer', 'ok'],
  ]);
});

test('a parameter error does not echo a field name the caller sent', { timeout: 10000 }, async t => {
  const h = await fixture(t, { upstream: () => ({ body: { members: [] } }) });
  const identity = 'synthetic-person@example.invalid';
  await assert.rejects(h.invoke('plugin-author:department-members', [{ departmentId: 'd1', page: 1, [identity]: true }]),
    { code: 'INVALID_PARAMS' });
  assert.deepEqual(h.replies.at(-1), {
    status: 400,
    body: { ok: false, error: { code: 'INVALID_PARAMS', message: 'argument 1 has a field that is not part of the contract' } },
  });
  assert.equal(JSON.stringify(h.events).includes(identity), false);
  assert.deepEqual(h.upstreamCalls, []);
});

test('the production Host log records an author failure without the token or the identity the server echoed', { timeout: 10000 }, async t => {
  const identity = 'synthetic-review-personal@example.invalid';
  const h = await fixture(t, {
    upstream: () => ({ status: 403, body: { error: { code: 'FORBIDDEN', message: identity } } }),
  });
  const mark = h.logMark();
  await assert.rejects(h.invoke('plugin-author:search-colleagues', [identity]), { code: 'PERMISSION_DENIED' });
  assert.equal(h.upstreamCalls.length, 1);
  assert.equal(h.upstreamCalls[0].authorization, `Bearer ${TOKEN}`, 'the request carried the token');
  const log = h.logText(mark);
  assert.match(log, /serverApiFetch\.redacted_not_ok.*path=\/api\/me\/colleagues.*status=403/, 'the failure is in the real log');
  const visible = log + JSON.stringify(h.replies) + JSON.stringify(h.events);
  assert.equal(visible.includes(identity), false, 'no identity in the log, reply or route events');
  assert.equal(visible.includes(TOKEN), false, 'no token in the log, reply or route events');
});

test('a plugin author write whose caller aborted after admission is not sent', { timeout: 10000 }, async t => {
  const controller = new AbortController();
  let armed = false;
  const h = await fixture(t, {
    tokenHook: () => {
      if (!armed) return;
      armed = false;
      queueMicrotask(() => controller.abort());
    },
    upstream: () => ({ body: { plugin: pluginSummary } }),
  });
  const ctx = { caller: 'local', owner: { ...getActiveDataOwnerPushStamp() }, signal: controller.signal };
  armed = true;
  await assert.rejects(h.bindings['plugin-author:update-plugin']([{ pluginId: 'plugin-1', update: { status: 'disabled' } }], ctx));
  assert.equal(armed, false, 'the abort was armed by the token read');
  assert.deepEqual(h.upstreamCalls, [], 'an aborted call never reaches the server');
});
