import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { GithubSetup } from '../../../desktop/src/main/git-context/githubSetup.js';
import { GithubReadTransport } from '../../../desktop/src/main/git-context/githubReadTransport.js';
import { GithubReadService } from '../../../desktop/src/main/git-context/githubReadService.js';
import { SharedRead } from '../../../desktop/src/main/git-context/sharedRead.js';
import { ghArtifact } from '../../../desktop/src/main/git-context/ghArtifact.js';
import { githubInstallationAccess } from '../../../desktop/src/main/git-context/githubInstallationAccess.js';
import { createOutboundTransport } from '../../../desktop/src/main/maker-host/outbound-fetch.js';
import { toolInstallRecordPath } from '../../../desktop/src/main/managed-tools/installed.js';
import { ownerStoragePrefix } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import { configureUserDataDir, configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { commitVolatileAppSession, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { providerOAuthStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { gitGithubIpcBindings, gitGithubReplyClaim } from '../ipc-bindings/git-github.js';
import { createHostReplyScopes } from '../assembly/manifest.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.js';
import { createHostServerApi } from '../server-api.js';
import { createHostServer } from '../server.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostGithubService, invalidateHostGithubStatuses, type GithubHostDeps } from './github.js';
import { createHostPullRequestReader, normalizeHostScopeFailure } from './github-pr-read.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';

const ownerA = { dataOwnerId: 'fixture-a', ownerGeneration: 1 };
const ownerB = { dataOwnerId: 'fixture-b', ownerGeneration: 2 };
const ipcToken = 'fixture-local-api';
const deadline = { timeout: 7_000 };

async function serve(t: TestContext, server: ReturnType<typeof createServer>) {
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

async function fixture(t: TestContext, options: {
  upstream?: RequestListener;
  onServerToken?: () => void;
  beforeReply?: (reply: { status: number }) => Promise<void>;
  prepareProfile?: (profile: string) => Promise<void>;
  profile?: string;
  initialOwner?: typeof ownerA;
  github?: Partial<GithubHostDeps>;
} = {}) {
  const profile = options.profile ?? await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-github-'));
  configureUserDataDir(profile);
  if (!options.profile) t.after(() => fs.rm(profile, { recursive: true, force: true }));
  await options.prepareProfile?.(profile);
  let upstream = options.upstream ? await serve(t, createServer(options.upstream)) : null;
  let owner = options.initialOwner ?? ownerA;
  let hold = false;
  let generation = 0;
  const { assertWritable } = createHostWriteAdmission(() => hold ? 'Profile held by Desktop' : null, () => false);
  const entries = HOST_IPC_FAMILIES['git-github'];
  const mismatches: string[] = [];
  const github = createHostGithubService({
    owner: () => owner, isBoundaryPending: () => false,
    profileHoldGeneration: () => generation, held: () => hold, assertWritable, profileDir: profile,
    readGhToken: async () => ({ ok: false, reason: 'gh-missing' }),
    credentials: async () => ({ read: () => null, write: () => assert.fail('unexpected write'), remove: () => assert.fail('unexpected removal') }),
    webhookBaseUrl: () => upstream,
    serverApi: createHostServerApi({
      token() { options.onServerToken?.(); return 'fixture-cindy-token'; },
      locale: () => 'en', refresh: async () => false, invalidate: async () => {},
    }),
    openExternal: async () => assert.fail('unexpected browser open'),
    changed: () => {},
    ...options.github,
  });
  t.after(github.cancelBackground);
  const ipcRoute = createSkillhubHostIpcRoute({
    instanceId: 'fixture-host', bindings: gitGithubIpcBindings({ github }), entries,
    readOwnerStamp: () => owner, assertWritable,
    captureReplyScope: createHostReplyScopes(testAssemblyContext(), [], [gitGithubReplyClaim(() => github)]),
    log: event => { if (event.outcome === 'result_mismatch') mismatches.push(event.detail ?? 'unknown'); },
  });
  const baseUrl = await serve(t, createHostServer({
    token: ipcToken, instanceId: 'fixture-host', probe: () => ({}), isOwnerReady: () => true,
    ipcRoute: {
      ...ipcRoute,
      async handle(request: Parameters<typeof ipcRoute.handle>[0]) {
        const reply = await ipcRoute.handle(request);
        await options.beforeReply?.(reply);
        return reply;
      },
    },
  }) as ReturnType<typeof createServer>);
  t.after(() => assert.deepEqual(mismatches, []));
  return {
    profile, github,
    disconnectEndpoint() { upstream = null; },
    setOwner(next: typeof ownerA) { owner = next; },
    enterHold() { hold = true; generation++; },
    releaseHold() { hold = false; },
    async invoke(channel: string, args: unknown[] = [], stamp = owner, signal?: AbortSignal) {
      const entry = findHostIpcEntry(channel);
      assert.ok(entry);
      const response = await fetch(baseUrl + hostIpcPath(channel), {
        method: 'POST', signal,
        headers: {
          Authorization: 'Bearer ' + ipcToken, 'Content-Type': 'application/json',
          [HOST_INSTANCE_HEADER]: 'fixture-host', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        },
        body: JSON.stringify({ owner: stamp, args }),
      });
      return { status: response.status, ...await response.json() };
    },
  };
}

const channel = (suffix: string) => 'git-context:github-' + suffix;

test('MCP device-flow completion invalidates Host pull request status cache', deadline, async t => {
  const { github } = await fixture(t);
  const invalidate = t.mock.method(github.pulls, 'invalidateStatuses');
  invalidateHostGithubStatuses();
  assert.equal(invalidate.mock.callCount(), 1);
});

test('Host startup restores the installed gh directory after existing PATH entries', deadline, async t => {
  const artifact = ghArtifact(process.platform, process.arch);
  assert.ok(artifact);
  const pathKey = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
  const originalPath = process.env[pathKey];
  t.after(() => {
    if (originalPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = originalPath;
  });
  let binaryDir = '';
  const { github } = await fixture(t, {
    async prepareProfile(profile) {
      const record = toolInstallRecordPath(path.join(profile, 'managed-tools'), artifact);
      const generation = '00000000-0000-0000-0000-000000000001';
      const binary = path.join(path.dirname(record), generation, ...artifact.executable.split('/'));
      binaryDir = path.dirname(binary);
      await fs.mkdir(binaryDir, { recursive: true });
      await fs.writeFile(binary, 'fixture');
      await fs.writeFile(record, JSON.stringify({ sha256: artifact.sha256, generation }));
    },
  });
  const expected = [originalPath, binaryDir].filter(Boolean).join(path.delimiter);
  await github.managedGhReady;
  assert.equal(process.env[pathKey], expected);
});

test('star rechecks hold generation in the transport after reading its token', deadline, async t => {
  const enteredProxy = Promise.withResolvers<void>();
  const dispatch = Promise.withResolvers<void>();
  let sent = 0;
  const transport = createOutboundTransport(async () => {
    enteredProxy.resolve();
    await dispatch.promise;
    return null;
  }, { warn() {}, debug() {} });
  const transportFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url: URL | string, init?: RequestInit) => {
    if (String(url).startsWith('https://api.github.com/')) {
      sent++;
      assert.equal(init?.method, 'PUT');
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return transportFetch(url, init);
  });
  const host = await fixture(t, {
    github: { readGhToken: async () => ({ ok: true, token: 'fixture-gh-token' }), outbound: transport },
  });
  const pending = host.invoke(channel('star:add'));
  await enteredProxy.promise;
  queueMicrotask(() => {
    host.enterHold();
    host.releaseHold();
    dispatch.resolve();
  });
  const rejected = await pending;
  assert.equal(rejected.status, 409);
  assert.equal(rejected.error.code, 'PRECONDITION_FAILED');
  assert.equal(sent, 0);
  assert.deepEqual(await host.invoke(channel('star:add')), { status: 200, ok: true, result: true });
  assert.equal(sent, 1);
});

test('star discards credentials read across an owner switch', deadline, async t => {
  const reading = Promise.withResolvers<void>();
  const credential = Promise.withResolvers<{ ok: true; token: string }>();
  let sent = 0;
  const host = await fixture(t, { github: {
    readGhToken() { reading.resolve(); return credential.promise; },
    outbound: { guardedOutboundFetch: async () => assert.fail('unexpected download'),
      async outboundFetch(_url, _init, beforeDispatch) {
        beforeDispatch?.();
        sent++;
        return new Response(null, { status: 204 });
      } },
  } });
  const pending = host.invoke(channel('star:add'));
  await reading.promise;
  host.setOwner(ownerB);
  credential.resolve({ ok: true, token: 'fixture-old-owner-token' });
  assert.deepEqual(await pending, {
    status: 409, ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' },
  });
  assert.equal(sent, 0);
  assert.equal((await host.invoke(channel('setup:status'), [], ownerA)).status, 409);
});

test('app disconnect rechecks hold in the dispatch turn after reading the Cindy token', deadline, async t => {
  const requests: string[] = [];
  let afterToken = () => {};
  const host = await fixture(t, {
    upstream(req, res) { requests.push(req.method!); res.end(JSON.stringify({ available: true })); },
    onServerToken: () => afterToken(),
  });
  afterToken = () => queueMicrotask(() => host.enterHold());
  const rejected = await host.invoke(channel('app:disconnect'));
  assert.equal(rejected.status, 409);
  assert.equal(rejected.error.code, 'PRECONDITION_FAILED');
  assert.deepEqual(requests, []);
  assert.deepEqual(await host.invoke(channel('app:status')), { status: 200, ok: true, result: { available: true } });
  assert.deepEqual(requests, ['GET']);
});

test('held app access skips refresh, recovery writes and owner-crossing reads', deadline, async t => {
  const keys: string[] = [];
  const host = await fixture(t, {
    upstream() { assert.fail('held access refreshed a credential'); },
    github: {
      credentials: async () => ({
        read(key) {
          keys.push(key);
          return JSON.stringify({ userId: '1', login: 'fixture', accessToken: 'fixture-expired',
            refreshToken: 'fixture-refresh', expiresAt: 1, refreshExpiresAt: Date.now() + 180_000 });
        },
        write() { assert.fail('held access wrote a credential'); },
        remove() { assert.fail('held access removed a credential'); },
      }),
    },
  });
  host.enterHold();
  assert.deepEqual(await host.invoke(channel('app:access')), { status: 200, ok: true, result: { status: 'missing' } });
  host.setOwner(ownerB);
  assert.equal((await host.invoke(channel('app:access'), [], ownerA)).status, 409);
  assert.deepEqual(await host.invoke(channel('app:access')), { status: 200, ok: true, result: { status: 'missing' } });
  assert.equal(keys.length, 2);
  assert.match(keys[0]!, /^owner_/);
  assert.notEqual(keys[0], keys[1]);
  await assert.rejects(fs.stat(path.join(host.profile, 'safe-storage')), { code: 'ENOENT' });
});

test('setup preserves legacy and SSO options and refuses login after an awaited account probe enters hold', deadline, async t => {
  const probing = Promise.withResolvers<void>();
  const account = Promise.withResolvers<boolean>();
  let loginCount = 0;
  const setup = new GithubSetup({
    resolveBinary: async () => 'fixture-gh',
    available: async () => true,
    authenticated: async () => { probing.resolve(); return account.promise; },
    install: async () => assert.fail('unexpected install'),
    login: async () => { loginCount++; },
    connected() {},
  });
  const host = await fixture(t, { github: { setup } });
  assert.equal((await host.invoke(channel('setup:start'), [{ organization: 'x/y' }])).status, 400);
  assert.equal((await host.invoke(channel('setup:start'), [{ token: 'fixture-invalid' }])).status, 400);
  assert.deepEqual(await host.invoke(channel('setup:status')), { status: 200, ok: true, result: { phase: 'idle' } });
  assert.deepEqual(await host.invoke(channel('setup:start'), [{ mode: 'refresh', organization: ' example-org ' }]), {
    status: 200, ok: true, result: { phase: 'checking', mode: 'refresh', organization: 'example-org' },
  });
  await probing.promise;
  queueMicrotask(() => {
    host.enterHold();
    account.resolve(true);
  });
  await account.promise;
  assert.equal((await host.invoke(channel('setup:cancel'))).status, 200);
  assert.equal(loginCount, 0);
  host.releaseHold();
  const retry = await host.invoke(channel('setup:start'));
  assert.deepEqual(retry, { status: 200, ok: true, result: { phase: 'checking' } });
  assert.deepEqual(await host.invoke(channel('setup:status')), { status: 200, ok: true, result: { phase: 'connected' } });
  assert.equal(loginCount, 0);
});

test('setup completion reports connected after finishing authentication', deadline, async t => {
  const connected = Promise.withResolvers<void>();
  const setup = new GithubSetup({
    resolveBinary: async () => 'fixture-gh',
    available: async () => true,
    authenticated: async () => true,
    install: async () => assert.fail('unexpected install'),
    login: async () => assert.fail('unexpected login'),
    connected() { connected.resolve(); },
  });
  const host = await fixture(t, { github: { setup } });
  assert.deepEqual(await host.invoke(channel('setup:start')), {
    status: 200, ok: true, result: { phase: 'checking' },
  });
  await connected.promise;
  assert.deepEqual(await host.invoke(channel('setup:status')), {
    status: 200, ok: true, result: { phase: 'connected' },
  });
});

test('app browser callback keeps its grant in the initiating owner store and rejects unsafe install URLs', deadline, async t => {
  const records = new Map<string, string>();
  const requests: string[] = [];
  let redirect = '';
  let state = '';
  let opened = '';
  let installUrl = 'https://example.invalid/apps/fixture/installations/new';
  const future = Date.now() + 600_000;
  const grant = { userId: '1', login: 'fixture', accessToken: 'fixture-app-token',
    refreshToken: 'fixture-app-refresh', expiresAt: future, refreshExpiresAt: future };
  const host = await fixture(t, {
    async upstream(req, res) {
      requests.push(req.method + ' ' + req.url);
      switch (req.url) {
        case '/api/v1/github/connect': {
          const { state: received, redirectUri } = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
          state = received;
          redirect = redirectUri;
          res.end(JSON.stringify({ url: 'https://github.com/login/oauth/authorize?code_challenge_method=S256&state=' + state }));
          return;
        }
        case '/api/v1/github/connect/complete':
          res.end(JSON.stringify({ url: installUrl, grant }));
          return;
        default:
          res.end(JSON.stringify({ available: true, userAuthorization: true, installUrl,
            accessToken: grant.accessToken, authentication: grant }));
      }
    },
    github: {
      openExternal: async url => { opened = url; },
      credentials: async () => ({
        read: key => records.get(key) ?? null,
        write: (key, value) => { records.set(key, value); },
        remove: key => { records.delete(key); },
      }),
    },
  });
  assert.equal((await host.invoke(channel('app:install'))).status, 400);
  assert.equal(opened, '');
  installUrl = 'https://github.com/apps/fixture/installations/new';
  assert.deepEqual(await host.invoke(channel('app:install')), { status: 200, ok: true, result: { opened: true } });
  assert.equal(opened, installUrl);
  assert.deepEqual(await host.invoke(channel('app:connect')), { status: 200, ok: true, result: { opened: true } });
  assert.match(opened, /^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  const callback = await fetch(redirect + '?code=fixture-code&state=' + state, { redirect: 'manual' });
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get('location'), installUrl);
  assert.deepEqual([...records.values()].map(value => JSON.parse(value)), [grant]);
  assert.deepEqual(await host.invoke(channel('app:status')), {
    status: 200, ok: true, result: { available: true, userAuthorization: true },
  });
  assert.deepEqual(await host.invoke(channel('app:connect')), { status: 200, ok: true, result: { opened: true } });
  host.enterHold();
  const denied = await fetch(redirect + '?code=fixture-hold&state=' + state, { redirect: 'manual' });
  assert.equal(denied.status, 410);
  assert.equal(requests.filter(request => request === 'POST /api/v1/github/connect/complete').length, 1);
  assert.equal(records.size, 1);
  host.releaseHold();
  assert.deepEqual(await host.invoke(channel('app:disconnect')), {
    status: 200, ok: true, result: { available: true, userAuthorization: true },
  });
  assert.equal(records.size, 0);
});

test('star passes the client abort signal through to an in-flight dispatch', deadline, async t => {
  const dispatch = Promise.withResolvers<AbortSignal>();
  const done = Promise.withResolvers<void>();
  const host = await fixture(t, { github: {
    readGhToken: async () => ({ ok: true, token: 'fixture-gh-token' }),
    outbound: {
      guardedOutboundFetch: async () => assert.fail('unexpected download'),
      async outboundFetch(_input, init, beforeDispatch) {
        beforeDispatch?.();
        const signal = init?.signal;
        assert.ok(signal);
        dispatch.resolve(signal);
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        done.resolve();
        signal.throwIfAborted();
        throw new Error('expected cancellation');
      },
    },
  } });
  const abort = new AbortController();
  const pending = host.invoke(channel('star:add'), [], ownerA, abort.signal);
  await dispatch.promise;
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await done.promise;
  assert.equal((await dispatch.promise).aborted, true);
});

for (const boundary of ['owner', 'endpoint'] as const) {
  test(`app status is withheld when the ${boundary} changes just before HTTP writes the reply`, deadline, async t => {
    const handled = Promise.withResolvers<void>();
    const send = Promise.withResolvers<void>();
    const host = await fixture(t, {
      upstream(_req, res) { res.end(JSON.stringify({ available: true, login: 'fixture-owner' })); },
      async beforeReply() { handled.resolve(); await send.promise; },
    });
    const pending = host.invoke(channel('app:status'));
    await handled.promise;
    if (boundary === 'owner') host.setOwner(ownerB);
    else host.disconnectEndpoint();
    send.resolve();
    assert.deepEqual(await pending, {
      status: 409, ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' },
    });
    const result = boundary === 'owner'
      ? { available: true, login: 'fixture-owner' }
      : { available: false };
    assert.deepEqual(await host.invoke(channel('app:status')), { status: 200, ok: true, result });
  });
}


const fixtureGrant = (expiresAt = Date.now() + 500_000) => ({
  userId: '1', login: 'fixture', accessToken: 'fixture-access', refreshToken: 'fixture-old',
  expiresAt, refreshExpiresAt: Date.now() + 3_600_000,
});
const fixtureInstall = (index: number) => ({
  id: index + 1, account: { login: 'fixture-org' }, app_slug: 'fixture-app',
  repository_selection: 'all', permissions: {}, suspended_at: '2026-01-01',
});
const appAccess = channel('app:access');
const emptyInstallations = {
  guardedOutboundFetch: async () => assert.fail('unexpected download'),
  async outboundFetch(_url: unknown, _init: unknown, check?: () => void) {
    check?.();
    return Response.json({ total_count: 0, installations: [] });
  },
};

async function disconnectFixture(t: TestContext, expiresAt?: number) {
  const refreshAccepted = Promise.withResolvers<void>();
  const releaseRefresh = Promise.withResolvers<void>();
  const disconnectStarted = Promise.withResolvers<void>();
  const events: string[] = [];
  let raw: string | null = JSON.stringify(fixtureGrant(expiresAt));
  let openings = 0;
  t.after(() => releaseRefresh.resolve());
  const host = await fixture(t, {
    async upstream(req, res) {
      if (req.method === 'DELETE') {
        events.push('delete');
        res.writeHead(204).end();
      } else if (req.method === 'POST' && req.url === '/api/v1/github/user-token/refresh') {
        refreshAccepted.resolve();
        await releaseRefresh.promise;
        events.push('refresh-reply');
        res.end(JSON.stringify(fixtureGrant()));
      } else {
        assert.equal(req.method, 'GET');
        res.end(JSON.stringify({ available: true }));
      }
    },
    github: {
      async credentials() {
        if (++openings === 2) disconnectStarted.resolve();
        return {
          read: () => raw,
          write(_key, value) { events.push('write'); raw = value; },
          remove() { events.push('clear'); raw = null; },
        };
      },
      outbound: emptyInstallations,
    },
  });
  return { host, refreshAccepted, releaseRefresh, disconnectStarted, events, record: () => raw };
}

test('task archive PR lookup keeps an expired grant untouched and sends no refresh', deadline, async t => {
  let reads = 0, writes = 0, requests = 0;
  const raw = JSON.stringify(fixtureGrant(1));
  const { github } = await fixture(t, {
    upstream(_req, res) { requests++; res.writeHead(503).end(); },
    github: { credentials: async () => ({
      read(key) {
        if (!key.includes('github-app')) return null;
        reads++;
        return raw;
      },
      write: () => { writes++; }, remove: () => { writes++; },
    }), outbound: emptyInstallations },
  });
  const ctx = { owner: ownerA, caller: 'local' as const, signal: new AbortController().signal };
  const result = await github.pulls.archiveStatuses(ctx, [{ provider:'github',owner:'org',repo:'repo',prNumber:1 }]);
  assert.equal(result[0]?.ok, false);
  assert.ok(reads > 0);
  assert.deepEqual([writes, requests], [0, 0]);
});

test('disconnect sends no DELETE when refresh holds the credential lock and succeeds on retry', deadline, async t => {
  const { host, refreshAccepted, releaseRefresh, events, record } = await disconnectFixture(t, 1);
  const refresh = host.invoke(appAccess);
  await refreshAccepted.promise;
  try {
    const busy = await host.invoke(channel('app:disconnect'));
    assert.equal(busy.status, 409);
    assert.equal(busy.error.code, 'PRECONDITION_FAILED');
    assert.match(busy.error.message, /GitHub credentials are busy/);
    assert.deepEqual([...events], ['write']);
  } finally {
    releaseRefresh.resolve();
    await refresh;
  }
  assert.equal((await host.invoke(channel('app:disconnect'))).status, 200);
  assert.deepEqual(events, ['write', 'refresh-reply', 'write', 'delete', 'clear']);
  assert.equal(record(), null);
});

test('disconnect deletes upstream once before removing the local grant', deadline, async t => {
  const { host, events, record } = await disconnectFixture(t);
  assert.equal((await host.invoke(channel('app:disconnect'))).status, 200);
  assert.deepEqual(events, ['delete', 'clear']);
  assert.equal(record(), null);
});

test('disconnect queues behind a delayed refresh reply so it cannot restore cleared authorization', deadline, async t => {
  const { host, refreshAccepted, releaseRefresh, disconnectStarted, events, record } = await disconnectFixture(t, 1);
  const refresh = host.invoke(appAccess);
  await refreshAccepted.promise;
  const disconnect = host.invoke(channel('app:disconnect'));
  await disconnectStarted.promise;
  releaseRefresh.resolve();
  assert.equal((await disconnect).status, 200);
  await refresh;
  assert.deepEqual(events, ['write', 'refresh-reply', 'write', 'delete', 'clear']);
  assert.equal((await host.invoke(appAccess)).result.status, 'missing');
  assert.equal(record(), null);
});

test('an accepted refresh settles its locked record across hold and is recoverable after restart', deadline, async t => {
  const accepted = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const records = new Map<string, string>();
  const writes: unknown[] = [];
  const submissions: unknown[] = [];
  let removed = 0;
  const upstream = await serve(t, createServer(async (req, res) => {
    const submitted = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
    submissions.push(submitted);
    if (submitted.recovery === 'fixture-sealed') {
      res.end(JSON.stringify({ ...fixtureGrant(), refreshToken: 'fixture-renewed' }));
    } else if (submissions.length === 1) {
      accepted.resolve();
      await reply.promise;
      res.end(JSON.stringify({ recovery: 'fixture-sealed' }));
    } else {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { code: 'GITHUB_AUTHORIZATION_EXPIRED' } }));
    }
  }));
  const deps = {
    webhookBaseUrl: () => upstream,
    credentials: async () => ({
      read: (key: string) => records.get(key) ?? null,
      write(key: string, value: string) { records.set(key, value); writes.push(JSON.parse(value)); },
      remove(key: string) { removed++; records.delete(key); },
    }),
    outbound: emptyInstallations,
  };
  const { providerOAuthStorageKey } = await import('../../../desktop/src/shared/providerSecrets.js');
  const key = ownerStoragePrefix(ownerA.dataOwnerId)
    + providerOAuthStorageKey('cindy-github-app-' + createHash('sha256').update(upstream).digest('hex'));
  records.set(key, JSON.stringify(fixtureGrant(1)));
  const original = await fixture(t, { github: deps });
  const pending = original.invoke(appAccess);
  await accepted.promise;
  assert.equal(JSON.parse(records.get(key)!).refreshPending, true);
  original.enterHold();
  reply.resolve();
  assert.equal((await pending).result.status, 'unavailable');
  assert.equal(JSON.parse(records.get(key)!).recovery, 'fixture-sealed');

  const heldRead = await original.invoke(appAccess);
  assert.equal(heldRead.result.status, 'unavailable');
  assert.deepEqual((await original.invoke(channel('setup:connection'))).result, { status: 'network', source: 'github-app' });
  assert.equal(writes.length, 2, 'held reads create no new writes after settlement');
  original.releaseHold();

  const restarted = await fixture(t, { github: deps });
  assert.deepEqual((await restarted.invoke(appAccess)).result, { status: 'ready', installations: [] });
  assert.deepEqual(submissions, [{ refreshToken: 'fixture-old' }, { recovery: 'fixture-sealed' }]);
  assert.equal(removed, 0);
  assert.equal(JSON.parse(records.get(key)!).refreshToken, 'fixture-renewed');
});

for (const [status, body] of [[503, '{}'], [401, '{"error":{"code":"UNAUTHORIZED"}}']] as const) {
  test(`an ambiguous one-use refresh (${status}) survives restart without replaying the token`, deadline, async t => {
    let raw = JSON.stringify(fixtureGrant(1));
    let requests = 0;
    const upstream = await serve(t, createServer((_req, res) => {
      requests++;
      res.writeHead(status);
      res.end(body);
    }));
    const deps = {
      webhookBaseUrl: () => upstream,
      credentials: async () => ({
        read: (key: string) => key.includes('github-app') ? raw : null, write: (_key: string, value: string) => { raw = value; },
        remove: () => assert.fail('ambiguous outcomes must preserve the authorization'),
      }),
      outbound: emptyInstallations,
    };
    const host = await fixture(t, { github: deps });
    assert.equal((await host.invoke(appAccess)).result.status, 'unavailable');
    const restarted = await fixture(t, { github: deps });
    assert.equal((await restarted.invoke(appAccess)).result.status, 'unavailable');
    assert.deepEqual((await restarted.invoke(channel('setup:connection'))).result, { status: 'auth', source: 'github-app' });
    assert.equal(requests, 1);
    assert.equal(JSON.parse(raw).refreshPending, true);
  });
}

test('connection refused during refresh clears refreshPending and retries once after recovery', deadline, async t => {
  const closed = createServer();
  await new Promise<void>((resolve, reject) => {
    closed.once('error', reject);
    closed.listen(0, '127.0.0.1', resolve);
  });
  const closedAddress = closed.address();
  assert.ok(closedAddress && typeof closedAddress !== 'string');
  await new Promise<void>(resolve => closed.close(() => resolve()));

  let base = 'http://127.0.0.1:' + closedAddress.port;
  let raw = JSON.stringify(fixtureGrant(1));
  let requests = 0;
  const deps = {
    webhookBaseUrl: () => base,
    credentials: async () => ({
      read: (key: string) => key.includes('github-app') ? raw : null,
      write: (_key: string, value: string) => { raw = value; },
      remove: () => assert.fail('unconnected refresh failure must preserve the authorization'),
    }),
    outbound: emptyInstallations,
  };
  const offlineHost = await fixture(t, { github: deps });
  assert.equal((await offlineHost.invoke(appAccess)).result.status, 'unavailable');
  assert.equal(JSON.parse(raw).refreshPending, undefined);

  base = await serve(t, createServer((_req, res) => {
    requests++;
    res.end(JSON.stringify({ ...fixtureGrant(), refreshToken: 'fixture-renewed' }));
  }));
  const recoveredHost = await fixture(t, { github: deps });
  assert.deepEqual((await recoveredHost.invoke(appAccess)).result, { status: 'ready', installations: [] });
  assert.equal(requests, 1);
  assert.equal(JSON.parse(raw).refreshPending, undefined);
  assert.equal(JSON.parse(raw).refreshToken, 'fixture-renewed');
});

function transportErrorWithCode(code: string) {
  return Object.assign(new Error(code), { code });
}

for (const [label, makeError, expectCleared] of [
  ['ENOTFOUND', () => new TypeError('fetch failed', { cause: transportErrorWithCode('ENOTFOUND') }), true],
  ['EAI_AGAIN', () => new TypeError('fetch failed', { cause: transportErrorWithCode('EAI_AGAIN') }), true],
  ['ENETUNREACH', () => new TypeError('fetch failed', { cause: transportErrorWithCode('ENETUNREACH') }), true],
  ['EHOSTUNREACH', () => new TypeError('fetch failed', { cause: transportErrorWithCode('EHOSTUNREACH') }), true],
  ['UND_ERR_CONNECT_TIMEOUT', () => new TypeError('fetch failed', { cause: transportErrorWithCode('UND_ERR_CONNECT_TIMEOUT') }), true],
  ['AggregateError all pre-connect', () => new TypeError('fetch failed', {
    cause: new AggregateError([transportErrorWithCode('ECONNREFUSED'), transportErrorWithCode('ENETUNREACH')], 'all failed'),
  }), true],
  ['ECONNRESET', () => new TypeError('fetch failed', { cause: transportErrorWithCode('ECONNRESET') }), false],
  ['ETIMEDOUT', () => new TypeError('fetch failed', { cause: transportErrorWithCode('ETIMEDOUT') }), false],
  ['UND_ERR_HEADERS_TIMEOUT', () => new TypeError('fetch failed', { cause: transportErrorWithCode('UND_ERR_HEADERS_TIMEOUT') }), false],
  ['AggregateError mixed', () => new TypeError('fetch failed', {
    cause: new AggregateError([transportErrorWithCode('ENETUNREACH'), transportErrorWithCode('ECONNRESET')], 'mixed'),
  }), false],
  ['AbortError', () => new DOMException('This operation was aborted', 'AbortError'), false],
] as const) {
  test(`refresh transport failure (${label}) ${expectCleared ? 'clears' : 'keeps'} refreshPending`, deadline, async t => {
    let raw = JSON.stringify(fixtureGrant(1));
    let attempts = 0;
    let shouldFail = true;
    t.mock.method(hostOutbound, 'outboundFetch', async (_url: unknown, _init: unknown, beforeDispatch?: () => void) => {
      beforeDispatch?.();
      attempts++;
      if (shouldFail) throw makeError();
      return Response.json({ ...fixtureGrant(), refreshToken: 'fixture-renewed' });
    });
    const deps = {
      webhookBaseUrl: () => 'https://fixture.invalid',
      credentials: async () => ({
        read: (key: string) => key.includes('github-app') ? raw : null,
        write: (_key: string, value: string) => { raw = value; },
        remove: () => assert.fail('transport error must preserve the authorization'),
      }),
      outbound: emptyInstallations,
    };
    const host = await fixture(t, { github: deps });
    assert.equal((await host.invoke(appAccess)).result.status, 'unavailable');
    assert.equal(JSON.parse(raw).refreshPending, expectCleared ? undefined : true);

    shouldFail = false;
    const restarted = await fixture(t, { github: deps });
    const nextAccess = await restarted.invoke(appAccess);
    if (expectCleared) {
      assert.deepEqual(nextAccess.result, { status: 'ready', installations: [] });
      assert.equal(attempts, 2);
      assert.equal(JSON.parse(raw).refreshToken, 'fixture-renewed');
    } else {
      assert.equal(nextAccess.result.status, 'unavailable');
      assert.equal(attempts, 1);
      assert.equal(JSON.parse(raw).refreshPending, true);
      assert.deepEqual((await restarted.invoke(channel('setup:connection'))).result, { status: 'auth', source: 'github-app' });
    }
  });
}

test('same-owner disconnect retires an in-flight installation response', deadline, async t => {
  const reading = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let raw: string | null = JSON.stringify(fixtureGrant());
  const host = await fixture(t, {
    upstream(_req, res) { res.end(JSON.stringify({ available: true })); },
    github: {
      credentials: async () => ({ read: () => raw, write() {}, remove: () => { raw = null; } }),
      outbound: {
        ...emptyInstallations,
        async outboundFetch(_url, _init, check) {
          check?.();
          reading.resolve();
          await reply.promise;
          return Response.json({ total_count: 1, installations: [fixtureInstall(0)] });
        },
      },
    },
  });
  const pending = host.invoke(appAccess);
  await reading.promise;
  assert.equal((await host.invoke(channel('app:disconnect'))).status, 200);
  assert.equal(raw, null);
  reply.resolve();
  assert.deepEqual(await pending, {
    status: 409, ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' },
  });
  assert.equal((await host.invoke(appAccess)).result.status, 'missing');
});

test('installation count accepts 99 and 100 and refuses 101 at the first page', deadline, async t => {
  let total = 99;
  let requests = 0;
  const host = await fixture(t, { github: {
    webhookBaseUrl: () => 'https://fixture.invalid',
    credentials: async () => ({ read: () => JSON.stringify(fixtureGrant()), write() {}, remove() {} }),
    outbound: {
      ...emptyInstallations,
      async outboundFetch(_url, _init, check) {
        check?.();
        requests++;
        return Response.json({ total_count: total, installations: Array.from({ length: Math.min(total, 100) }, (_, i) => fixtureInstall(i)) });
      },
    },
  } });
  for (const count of [99, 100, 101]) {
    total = count;
    const { result } = await host.invoke(appAccess);
    assert.equal(result.status, count <= 100 ? 'ready' : 'unavailable');
    assert.equal(result.installations?.length, count <= 100 ? count : undefined);
  }
  assert.equal(requests, 3);
});

test('repository count budget preserves the installation list and completed counts', deadline, async () => {
  const budget = new AbortController();
  const requested: string[] = [];
  const result = await githubInstallationAccess(async () => 'fixture-token', async (input, init) => {
    const route = new URL(String(input)).pathname;
    requested.push(route);
    if (route === '/user/installations') {
      return Response.json({ total_count: 3, installations: [0, 1, 2].map(index => ({ ...fixtureInstall(index), suspended_at: null })) });
    }
    if (route === '/user/installations/1/repositories') return Response.json({ total_count: 7 });
    budget.abort();
    init?.signal?.throwIfAborted();
    return Response.json({ total_count: 9 });
  }, () => true, { maxPages: 2, maxInstallations: 100, repositoryCountSignal: budget.signal });
  assert.deepEqual(requested, ['/user/installations', '/user/installations/1/repositories', '/user/installations/2/repositories']);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.installations.map(item => item.visibleRepositories), [7, null, null]);
});

test('unreadable App credential keeps its temporary error and still permits a fallback PAT', deadline, async t => {
  let fallback: string | null = null;
  const host = await fixture(t, { github: {
    webhookBaseUrl: () => 'https://fixture.invalid',
    credentials: async () => ({
      read(key) { if (key.includes('oauth')) throw new Error('temporary read failure'); return fallback; },
      write() {}, remove() {},
    }),
    outbound: {
      ...emptyInstallations,
      async outboundFetch(_url, init, check) {
        check?.();
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-fallback');
        return Response.json({ login: 'fixture' });
      },
    },
  } });
  assert.deepEqual((await host.invoke(channel('setup:connection'))).result, { status: 'network', source: 'github-app' });
  fallback = 'fixture-fallback';
  assert.deepEqual((await host.invoke(channel('setup:connection'))).result, {
    status: 'connected', source: 'token', login: 'fixture',
  });
});

test('queued refresh does not create a profile lock in hold', deadline, async t => {
  const base = 'https://fixture.invalid';
  const raw = JSON.stringify(fixtureGrant(1));
  const host = await fixture(t, { github: {
    webhookBaseUrl: () => base,
    credentials: async () => ({ read: () => raw, write: () => assert.fail(), remove: () => assert.fail() }),
  } });
  const dir = path.join(host.profile, 'safe-storage', 'github-app-locks');
  const lock = path.join(dir, createHash('sha256').update(ownerA.dataOwnerId + ':' + base).digest('hex') + '.lock');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: 'fixture-nonce' }));
  const tried = Promise.withResolvers<void>();
  let held = false;
  let published = 0;
  const open = fs.open.bind(fs);
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const acquisition = args[0] === lock && args[1] === 'wx';
    try {
      const handle = await open(...args);
      if (held && acquisition) published++;
      return handle;
    } catch (error) {
      if (acquisition) tried.resolve();
      throw error;
    }
  });
  const pending = host.invoke(appAccess);
  await tried.promise;
  host.enterHold();
  held = true;
  await fs.unlink(lock);
  assert.equal((await pending).result.status, 'unavailable');
  assert.equal(published, 0);
});

test('Cindy session rejection preserves an unspent GitHub grant across sign-in', deadline, async t => {
  let raw = JSON.stringify(fixtureGrant(1));
  let calls = 0;
  let rotations = 0;
  let sessionValid = false;
  const upstream = await serve(t, createServer((_req, res) => {
    calls++;
    if (!sessionValid) {
      res.writeHead(401);
      res.end(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }));
      return;
    }
    rotations++;
    res.end(JSON.stringify(fixtureGrant()));
  }));
  const github = {
    webhookBaseUrl: () => upstream,
    credentials: async () => ({
      read: () => raw, write: (_key: string, value: string) => { raw = value; },
      remove: () => assert.fail('Cindy session expiry must preserve the GitHub grant'),
    }),
    outbound: emptyInstallations,
  };
  const host = await fixture(t, { github });
  assert.equal((await host.invoke(appAccess)).result.status, 'unavailable');
  sessionValid = true;
  const restarted = await fixture(t, { github });
  assert.equal((await restarted.invoke(appAccess)).result.status, 'ready');
  assert.equal(calls, 2);
  assert.equal(rotations, 1);
  assert.equal(JSON.parse(raw).refreshPending, undefined);
});

test('an accepted recovery receipt settles for the original owner during account handoff', deadline, async t => {
  const accepted = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const records = new Map<string, string>();
  let originalKey = '';
  const calls: unknown[] = [];
  const upstream = await serve(t, createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
    calls.push(body);
    if (body.recovery === 'fixture-sealed') {
      res.end(JSON.stringify(fixtureGrant()));
      return;
    }
    accepted.resolve();
    await reply.promise;
    res.end(JSON.stringify({ recovery: 'fixture-sealed' }));
  }));
  const github = {
    webhookBaseUrl: () => upstream,
    credentials: async () => ({
      read(key: string) {
        if (!originalKey) {
          originalKey = key;
          records.set(key, JSON.stringify(fixtureGrant(1)));
        }
        return records.get(key) ?? null;
      },
      write(key: string, value: string) { records.set(key, value); },
      remove: () => assert.fail('handoff must preserve the original grant'),
    }),
    outbound: emptyInstallations,
  };
  const host = await fixture(t, { github });
  const pending = host.invoke(appAccess);
  await accepted.promise;
  const { beginAppSessionBoundary } = await import('../../../desktop/src/main/appSessionState.js');
  const releaseBoundary = beginAppSessionBoundary();
  host.setOwner(ownerB);
  reply.resolve();
  assert.equal((await pending.finally(releaseBoundary)).status, 409);
  assert.equal((await host.invoke(appAccess)).result.status, 'missing');
  host.setOwner({ ...ownerA, ownerGeneration: 3 });
  assert.equal((await host.invoke(appAccess)).result.status, 'ready');
  assert.deepEqual(calls, [{ refreshToken: 'fixture-old' }, { recovery: 'fixture-sealed' }]);
  assert.equal(records.size, 1);
});

test('PR reads and item identification stay available under hold', deadline, async t => {
  const paths: string[] = [];
  const host = await fixture(t, { github: {
    readGhToken: async () => ({ ok: true, token: 'fixture-gh-token' }),
    outbound: {
      ...emptyInstallations,
      async outboundFetch(input, init, check) {
        check?.();
        const url = new URL(String(input));
        assert.equal(url.origin, 'https://api.github.com');
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-gh-token');
        paths.push(url.pathname);
        if (url.pathname === '/repos/fixture/demo/issues/1')
          return Response.json({ title: 'Fixture item', state: 'open', pull_request: {} });
        assert.equal(url.pathname, '/graphql');
        return Response.json({ data: { repository: { pullRequest: {
          state: 'OPEN', title: 'Fixture PR', headRefName: 'feature', headRefOid: 'fixture-head', body: 'private metadata',
        } } } });
      },
    },
  } });
  host.enterHold();
  const q = { owner: 'fixture', repo: 'demo', prNumber: 1 };
  const summary = await host.invoke('git-context:pr-status', [[q]]);
  assert.equal(summary.status, 200);
  assert.equal(summary.result[0].title, 'Fixture PR');
  assert.equal('metadata' in summary.result[0], false);
  const read = await host.invoke('git-context:github-read', [{ method: 'get_pr_status', args: { pr: { repo: 'fixture/demo', number: 1 } } }]);
  assert.equal(read.status, 200);
  assert.equal(read.result.pr.title, 'Fixture PR');
  const item = await host.invoke('git-context:github-item:resolve', ['fixture/demo', 1]);
  assert.deepEqual(item.result, { ok: true, kind: 'pr', title: 'Fixture item', state: 'open' });
  assert.deepEqual(paths, ['/graphql', '/repos/fixture/demo/issues/1']);
});

test('Host PR status recovers with another local gh account after the active token returns 404', deadline, async t => {
  const seen: string[] = [];
  const host = await fixture(t, { github: {
    readGhToken: async () => ({ ok: true, token: 'fixture-active' }),
    listGhLogins: async () => ({ logins: ['active', 'work'], complete: true, activeLogin: 'active' }),
    readGhTokenForLogin: async login => login === 'work' ? 'fixture-work' : null,
    outbound: {
      ...emptyInstallations,
      async outboundFetch(input, init, check) {
        check?.();
        const url = new URL(String(input));
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        seen.push(`${auth}:${url.pathname}`);
        if (auth === 'Bearer fixture-work') {
          if (url.pathname === '/repos/fixture/demo') return Response.json({ id: 1 });
          if (url.pathname === '/graphql') return Response.json({ data: { repository: { pullRequest: {
            state: 'OPEN', title: 'Private PR', headRefName: 'feature', headRefOid: 'fixture-head',
          } } } });
        }
        return new Response('Not Found', { status: 404 });
      },
    },
  } });
  const q = { owner: 'fixture', repo: 'demo', prNumber: 1 };
  const first = await host.invoke('git-context:pr-status', [[q]]);
  assert.equal(first.status, 200);
  assert.equal(first.result[0].ok, true);
  assert.equal(first.result[0].title, 'Private PR');
  assert.ok(seen.includes('Bearer fixture-work:/repos/fixture/demo'));
  assert.ok(seen.includes('Bearer fixture-work:/graphql'));
  const before = seen.length;
  const second = await host.invoke('git-context:pr-status', [[q], { refresh: true }]);
  assert.equal(second.status, 200);
  assert.equal(second.result[0].ok, true);
  const later = seen.slice(before);
  assert.ok(later.length > 0);
  assert.ok(later.every(entry => entry.startsWith('Bearer fixture-work:')));
});

test('transient default gh token failure keeps the remembered PR account', deadline, async t => {
  const seen: string[] = [];
  let activeRead: { ok: true; token: string } | { ok: false; reason: 'gh-timeout' | 'gh-exec-failed' | 'gh-not-logged-in' | 'gh-missing' } =
    { ok: true, token: 'fixture-active' };
  const host = await fixture(t, { github: {
    readGhToken: async () => activeRead,
    listGhLogins: async () => ({ logins: ['active', 'work'], complete: true, activeLogin: 'active' }),
    readGhTokenForLogin: async login => login === 'work' ? 'fixture-work' : null,
    outbound: {
      ...emptyInstallations,
      async outboundFetch(input, init, check) {
        check?.();
        const url = new URL(String(input));
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        seen.push(`${auth}:${url.pathname}`);
        if (auth === 'Bearer fixture-work') {
          if (url.pathname === '/repos/fixture/demo') return Response.json({ id: 1 });
          if (url.pathname === '/graphql') return Response.json({ data: { repository: { pullRequest: {
            state: 'OPEN', title: 'Private PR', headRefName: 'feature', headRefOid: 'fixture-head',
          } } } });
        }
        return new Response('Not Found', { status: 404 });
      },
    },
  } });
  const q = { owner: 'fixture', repo: 'demo', prNumber: 1 };
  const first = await host.invoke('git-context:pr-status', [[q]]);
  assert.equal(first.result[0].ok, true);
  assert.ok(seen.includes('Bearer fixture-work:/graphql'));
  activeRead = { ok: false, reason: 'gh-timeout' };
  const before = seen.length;
  const second = await host.invoke('git-context:pr-status', [[q], { refresh: true }]);
  assert.equal(second.status, 200);
  assert.equal(second.result[0].ok, true);
  assert.equal(second.result[0].title, 'Private PR');
  const later = seen.slice(before);
  assert.ok(later.length > 0);
  assert.ok(later.every(entry => entry.startsWith('Bearer fixture-work:')));
});

test('GitHub App authorization changes reset the remembered PR account', deadline, async t => {
  const seen: string[] = [];
  let activeToken = 'fixture-active';
  let grant: string | null = JSON.stringify(fixtureGrant());
  const host = await fixture(t, {
    upstream(req, res) {
      if (req.method === 'DELETE') res.writeHead(204).end();
      else res.end(JSON.stringify({ available: false }));
    },
    github: {
      readGhToken: async () => ({ ok: true, token: activeToken }),
      listGhLogins: async () => ({ logins: ['active', 'work'], complete: true, activeLogin: 'active' }),
      readGhTokenForLogin: async login => login === 'work' ? 'fixture-work' : null,
      credentials: async () => ({
        read: () => grant,
        write: (_key, value) => { grant = value; return true; },
        remove: () => { grant = null; return true; },
      }),
      outbound: {
        ...emptyInstallations,
        async outboundFetch(input, init, check) {
          check?.();
          const url = new URL(String(input));
          const auth = new Headers(init?.headers).get('Authorization') ?? '';
          seen.push(`${auth}:${url.pathname}`);
          if (auth === 'Bearer fixture-work' || auth === 'Bearer fixture-active-2') {
            if (url.pathname === '/repos/fixture/demo') return Response.json({ id: 1 });
            if (url.pathname === '/graphql') return Response.json({ data: { repository: { pullRequest: {
              state: 'OPEN', title: 'Private PR', headRefName: 'feature', headRefOid: 'fixture-head',
            } } } });
          }
          return new Response('Not Found', { status: 404 });
        },
      },
    },
  });
  const q = { owner: 'fixture', repo: 'demo', prNumber: 1 };
  const first = await host.invoke('git-context:pr-status', [[q]]);
  assert.equal(first.status, 200);
  assert.equal(first.result[0].title, 'Private PR');
  assert.ok(seen.some(entry => entry.startsWith('Bearer fixture-work:')));
  activeToken = 'fixture-active-2';
  assert.equal((await host.invoke('git-context:github-app:disconnect')).status, 200);
  const before = seen.length;
  const second = await host.invoke('git-context:pr-status', [[q], { refresh: true }]);
  assert.equal(second.status, 200);
  assert.equal(second.result[0].ok, true);
  const later = seen.slice(before);
  assert.ok(later.length > 0);
  assert.ok(later.every(entry => entry.startsWith('Bearer fixture-active-2:')));
});

test('active gh account changes reset the remembered PR account', deadline, async t => {
  const seen: string[] = [];
  let activeToken = 'fixture-active';
  const host = await fixture(t, { github: {
    readGhToken: async () => ({ ok: true, token: activeToken }),
    listGhLogins: async () => ({ logins: ['active', 'work'], complete: true, activeLogin: 'active' }),
    readGhTokenForLogin: async login => login === 'work' ? 'fixture-work' : null,
    outbound: {
      ...emptyInstallations,
      async outboundFetch(input, init, check) {
        check?.();
        const url = new URL(String(input));
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        seen.push(`${auth}:${url.pathname}`);
        if (auth === 'Bearer fixture-work' && activeToken === 'fixture-active-2') return new Response('Forbidden', { status: 403 });
        if (auth === 'Bearer fixture-work' || auth === 'Bearer fixture-active-2') {
          if (url.pathname === '/repos/fixture/demo') return Response.json({ id: 1 });
          if (url.pathname === '/graphql') return Response.json({ data: { repository: { pullRequest: {
            state: 'OPEN', title: auth === 'Bearer fixture-work' ? 'Private PR' : 'Switched PR',
            headRefName: 'feature', headRefOid: 'fixture-head',
          } } } });
        }
        return new Response('Not Found', { status: 404 });
      },
    },
  } });
  const q = { owner: 'fixture', repo: 'demo', prNumber: 1 };
  const first = await host.invoke('git-context:pr-status', [[q]]);
  assert.equal(first.status, 200);
  assert.equal(first.result[0].title, 'Private PR');
  activeToken = 'fixture-active-2';
  const before = seen.length;
  const second = await host.invoke('git-context:pr-status', [[q], { refresh: true }]);
  assert.equal(second.status, 200);
  assert.equal(second.result[0].ok, true);
  assert.equal(second.result[0].title, 'Switched PR');
  const later = seen.slice(before);
  assert.ok(later.length > 0);
  assert.ok(later.every(entry => entry.startsWith('Bearer fixture-active-2:')));
});

test('a followed pull request keeps its dates, reports each status it reads, and stops reporting under hold', deadline, async t => {
  let fetched = 0, invalidated = 0;
  const observed: Array<[number, string | undefined]> = [];
  const host = await fixture(t, { github: {
    pullRequestObserved: (query, result) => { observed.push([query.prNumber, result.ok ? String(result.metadata?.merged_at) : undefined]); },
    pullRequestsInvalidated: () => { invalidated++; },
    readGhToken: async () => ({ ok: true, token: 'fixture-gh-token' }),
    outbound: {
      ...emptyInstallations,
      async outboundFetch() {
        fetched++;
        return Response.json({ data: { repository: { pullRequest: {
          state: 'MERGED', title: 'Fixture PR', headRefName: 'feature', headRefOid: 'fixture-head', mergedAt: '2026-12-01T00:00:00Z',
        } } } });
      },
    },
  } });
  const { pulls } = host.github, query = { owner: 'fixture', repo: 'demo', prNumber: 1 };
  const ctx = (owner = ownerA) => ({ owner, signal: AbortSignal.timeout(5_000) });
  assert.deepEqual(await pulls.followed(ctx(), [query], { cached: true }), [undefined]);
  const [status] = await pulls.followed(ctx(), [query], { refresh: true });
  assert.ok(status!.ok);
  assert.equal(status.metadata?.merged_at, '2026-12-01T00:00:00Z');
  assert.deepEqual(observed, [[1, '2026-12-01T00:00:00Z']]);
  const [cached] = await pulls.followed(ctx(), [query], { cached: true });
  assert.ok(cached?.ok);
  assert.equal(fetched, 1);
  await assert.rejects(pulls.followed(ctx(ownerB), [query], { refresh: true }));
  host.enterHold();
  pulls.invalidateStatuses();
  assert.equal(invalidated, 1);
  await pulls.followed(ctx(), [query], { refresh: true });
  assert.equal(fetched, 2);
  assert.equal(observed.length, 1);
});

test('MR status reads the configured GitLab host without forwarding GitHub credentials', deadline, async t => {
  const paths: string[] = [];
  const host = await fixture(t, { github: {
    readGitlabToken: host => host === 'git.fixture.invalid' ? 'fixture-glab-token' : null,
    outbound: {
      ...emptyInstallations,
      async outboundFetch(input, init, check) {
        check?.();
        const url = new URL(String(input));
        assert.equal(url.origin, 'https://git.fixture.invalid');
        assert.equal(new Headers(init?.headers).get('Authorization'), null);
        assert.equal(new Headers(init?.headers).get('PRIVATE-TOKEN'), 'fixture-glab-token');
        assert.equal(init?.redirect, 'manual');
        paths.push(url.pathname);
        if (url.pathname === '/api/graphql') return Response.json({ data: {} });
        if (url.pathname === '/api/v4/projects/group%2Fsub%2Fproject/merge_requests/2')
          return new Response(null, { status: 301, headers: { Location: '/api/v4/projects/42/merge_requests/2' } });
        assert.equal(url.pathname, '/api/v4/projects/42/merge_requests/2');
        return Response.json({ iid: 2, title: 'Fixture MR', state: 'merged', source_branch: 'topic' });
      },
    },
  } });
  const query = { provider: 'gitlab', host: 'git.fixture.invalid', owner: 'group/sub', repo: 'project', prNumber: 2 };
  const result = await host.invoke('git-context:mr-status', [[query]]);
  assert.equal(result.status, 200);
  assert.equal(result.result[0].status, 'merged');
  assert.equal(result.result[0].title, 'Fixture MR');
  assert.equal(paths.length, 3);
});

test('aborting one IPC waiter does not cancel the shared GitHub read', deadline, async t => {
  const dispatched = Promise.withResolvers<AbortSignal>();
  const joined = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const callerFinished = Promise.withResolvers<number>();
  let reads = 0;
  let requests = 0;
  t.after(() => release.resolve());
  const read = GithubReadTransport.prototype.read;
  t.mock.method(GithubReadTransport.prototype, 'read', function (this: GithubReadTransport, ...args: Parameters<typeof read>) {
    const pending = read.apply(this, args);
    if (++reads === 2) joined.resolve();
    return pending;
  });
  const host = await fixture(t, {
    async beforeReply(reply) { callerFinished.resolve(reply.status); },
    github: {
      readGhToken: async () => ({ ok: true, token: 'fixture-gh-token' }),
      outbound: { ...emptyInstallations, async outboundFetch(_input, init, gate) {
        gate?.();
        requests++;
        const signal = init?.signal!;
        dispatched.resolve(signal);
        await release.promise;
        signal.throwIfAborted();
        return Response.json({ title: 'Fixture item', state: 'open' });
      } },
    },
  });
  const abort = new AbortController();
  const channel = 'git-context:github-item:resolve';
  const args = ['fixture/demo', 1];
  const first = assert.rejects(host.invoke(channel, args, ownerA, abort.signal), { name: 'AbortError' });
  const signal = await dispatched.promise;
  const second = host.invoke(channel, args);
  await joined.promise;
  abort.abort();
  try {
    await first;
    assert.equal(await callerFinished.promise, 499);
    assert.equal(signal.aborted, false);
  } finally {
    release.resolve();
    const response = await second;
    assert.equal(response.result.title, 'Fixture item');
    assert.equal(requests, 1);
  }
});

function trackSharedReadWork(t: TestContext) {
  const pending = new Set<Promise<void>>();
  const wait = SharedRead.prototype.wait;
  t.mock.method(SharedRead.prototype, 'wait', function <T>(this: SharedRead, task: Promise<T>, signal?: AbortSignal) {
    const settled = task.then(() => {}, () => {});
    pending.add(settled);
    void settled.then(() => pending.delete(settled));
    return wait.call(this, task, signal);
  });
  return async () => {
    while (pending.size) await Promise.all(pending);
  };
}

test('closing the only MR waiter aborts the request before a same-origin redirect', deadline, async t => {
  const dispatched = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<number>();
  const paths: string[] = [];
  const drain = trackSharedReadWork(t);
  t.after(() => release.resolve());
  const host = await fixture(t, {
    async beforeReply(response) { reply.resolve(response.status); },
    github: {
      readGitlabToken: () => 'fixture-gitlab-token',
      outbound: { ...emptyInstallations, async outboundFetch(input, init, gate) {
        gate?.();
        const pathname = new URL(String(input)).pathname;
        paths.push(pathname);
        if (pathname === '/api/graphql') return Response.json({ data: {} });
        if (pathname.includes('group%2Fproject')) {
          const signal = init!.signal!;
          dispatched.resolve(signal);
          await release.promise;
          return new Response(null, { status: 301, headers: { Location: '/api/v4/projects/42/merge_requests/2' } });
        }
        return Response.json({ iid: 2, title: 'Fixture MR', state: 'opened', source_branch: 'topic' });
      } },
    },
  });
  const query = { provider: 'gitlab', host: 'git.fixture.invalid', owner: 'group', repo: 'project', prNumber: 2 };
  const abort = new AbortController();
  const closed = assert.rejects(host.invoke('git-context:mr-status', [[query]], ownerA, abort.signal), { name: 'AbortError' });
  const signal = await dispatched.promise;
  abort.abort();
  try {
    await closed;
    assert.equal(await reply.promise, 499);
    assert.equal(signal.aborted, true);
  } finally {
    release.resolve();
    await drain();
  }
  const redirectPath = '/api/v4/projects/42/merge_requests/2';
  assert.equal(paths.includes(redirectPath), false);
  const retry = await host.invoke('git-context:mr-status', [[query]]);
  assert.equal(retry.result[0].title, 'Fixture MR');
  assert.equal(paths.filter(pathname => pathname === redirectPath).length, 1);
});

for (const boundary of ['late upstream reply', 'before journal write'] as const) {
  test(`closing the only PR observer leaves no journal row: ${boundary}`, deadline, async t => {
    const reachedBoundary = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<number>();
    let requests = 0;
    const drain = trackSharedReadWork(t);
    t.after(() => release.resolve());
    if (boundary === 'before journal write') {
      const observe = GithubReadService.prototype['observe'];
      const prototype = GithubReadService.prototype as unknown as { observe: typeof observe };
      t.mock.method(prototype, 'observe', function (this: GithubReadService, ...args: Parameters<typeof observe>) {
        const [context, pr, status, key, refresh, signal] = args;
        let checks = 0;
        return observe.call(this, {
          ...context,
          async assertCurrent() {
            await context.assertCurrent();
            if (++checks === 2) {
              reachedBoundary.resolve(signal);
              await release.promise;
            }
          },
        }, pr, status, key, refresh, signal);
      });
    }
    const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    const host = await fixture(t, {
      async beforeReply(response) { reply.resolve(response.status); },
      github: {
        readGhToken: async () => ({ ok: true, token: 'fixture-gh' }),
        outbound: { ...emptyInstallations, async outboundFetch(_url, init, gate) {
          gate?.();
          requests++;
          const { query } = JSON.parse(String(init?.body));
          if (!query.includes('threads:reviewThreads')) {
            return Response.json({ data: { repository: { pullRequest: {
              state: 'OPEN', title: 'Fixture', headRefName: 'topic', headRefOid: 'fixture-head',
            } } } });
          }
          const signal = init!.signal!;
          if (boundary === 'late upstream reply' && requests === 2) {
            reachedBoundary.resolve(signal);
            await release.promise;
          }
          return Response.json({ data: { repository: {
            pullRequest: { threads: empty, comments: empty, reviews: empty },
            object: { statusCheckRollup: { contexts: empty } },
          } } });
        } },
      },
    });
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE github_observations (key TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
    setCurrentDbClient(db, ownerA.dataOwnerId);
    t.after(() => { clearCurrentDbClient(db); sqlite.close(); });
    const count = sqlite.prepare('SELECT count(*) FROM github_observations').pluck();
    const args = [{ method: 'get_pr_changes', args: { pr: { repo: 'fixture/demo', number: 1 } } }];
    const abort = new AbortController();
    const closed = assert.rejects(host.invoke('git-context:github-read', args, ownerA, abort.signal), { name: 'AbortError' });
    const signal = await reachedBoundary.promise;
    abort.abort();
    try {
      await closed;
      assert.equal(await reply.promise, 499);
      assert.equal(signal.aborted, true);
    } finally {
      release.resolve();
      await drain();
    }
    assert.equal(count.get(), 0, 'cancelled observation wrote a journal row after the caller left');
    assert.equal(requests, 2);
    const retry = await host.invoke('git-context:github-read', args);
    assert.equal(retry.result.baseline, true);
    assert.equal(count.get(), 1);
  });
}

test('rotating GitHub App authorization does not discard a GitLab-only reply', deadline, async t => {
  const handled = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let awaitReply = true;
  let grant: string | null = JSON.stringify(fixtureGrant());
  const host = await fixture(t, {
    upstream: (req, res) => {
      if (req.method === 'DELETE') res.writeHead(204).end();
      else res.end(JSON.stringify({ available: false }));
    },
    async beforeReply() {
      if (!awaitReply) return;
      awaitReply = false;
      handled.resolve();
      await release.promise;
    },
    github: {
      credentials: async () => ({ read: () => grant, write: () => assert.fail('unexpected write'), remove() { grant = null; } }),
      readGhToken: async () => assert.fail('GitLab-only reads do not use GitHub credentials'),
      readGitlabToken: () => 'fixture-glab-token',
      outbound: { ...emptyInstallations, async outboundFetch(input, _init, gate) {
        gate?.();
        assert.equal(new URL(String(input)).origin, 'https://git.fixture.invalid');
        return Response.json(new URL(String(input)).pathname === '/api/graphql' ? { data: {} }
          : { iid: 2, title: 'Fixture MR', state: 'opened', source_branch: 'topic' });
      } },
    },
  });
  const query = { provider: 'gitlab', host: 'git.fixture.invalid', owner: 'group/sub', repo: 'project', prNumber: 2 };
  const pending = host.invoke('git-context:mr-status', [[query]]);
  await Promise.race([handled.promise, pending.then(() => assert.fail('reply delivered before latch'))]);
  try {
    assert.equal((await host.invoke('git-context:github-app:disconnect')).status, 200);
    assert.equal(grant, null);
  } finally {
    release.resolve();
  }
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(response.result[0].title, 'Fixture MR');
});

test('GitHub PR details use an unexpired owner App grant during hold', deadline, async t => {
  const paths: string[] = [];
  const stored = JSON.stringify(fixtureGrant());
  const host = await fixture(t, { github: {
    webhookBaseUrl: () => 'https://fixture.invalid',
    credentials: async () => ({
      read: key => key.startsWith(ownerStoragePrefix(ownerA.dataOwnerId)) ? stored : null,
      write: () => assert.fail('held PR details wrote a credential'),
      remove: () => assert.fail('held PR details removed a credential'),
    }),
    outbound: {
      ...emptyInstallations,
      async outboundFetch(input, init, check) {
        check?.();
        const url = new URL(String(input));
        paths.push(url.pathname);
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-access');
        const { query } = JSON.parse(String(init?.body));
        const repository = query.includes('object(expression:')
          ? { object: { statusCheckRollup: { contexts: {
            nodes: [{ id: 'fixture-check' }], pageInfo: { hasNextPage: false, endCursor: null },
          } } } }
          : { pullRequest: { state: 'OPEN', title: 'Fixture PR', headRefName: 'feature', headRefOid: 'fixture-head' } };
        return Response.json({ data: { repository } });
      },
    },
  } });
  host.enterHold();
  const details = await host.invoke('git-context:github-read', [{
    method: 'get_pr_details', args: { pr: { repo: 'fixture/demo', number: 1 }, kind: 'checks', view: 'panel' },
  }]);
  assert.equal(details.status, 200);
  assert.equal(details.result.ok, true);
  assert.deepEqual(details.result.items, [{ id: 'fixture-check', head_sha: 'fixture-head' }]);
  assert.deepEqual(paths, ['/graphql', '/graphql']);
  await assert.rejects(fs.stat(path.join(host.profile, 'safe-storage', 'github-app-locks')), { code: 'ENOENT' });
});

test('GitHub read refuses association writes and rejects malformed PR identities before dispatch', deadline, async t => {
  let requests = 0;
  const host = await fixture(t, { github: { outbound: {
    ...emptyInstallations,
    async outboundFetch() { requests++; return Response.json({}); },
  } } });
  const write = await host.invoke('git-context:github-read', [{ method: 'manage_session_prs', args: { action: 'add' } }]);
  assert.equal(write.status, 400);
  const invalid = await host.invoke('git-context:pr-status', [[{ owner: '..', repo: 'demo', prNumber: 1 }]]);
  assert.equal(invalid.status, 400);
  assert.equal(requests, 0);
});

test('a PR result waits for the final owner check at HTTP delivery', deadline, async t => {
  const handled = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const host = await fixture(t, {
    async beforeReply() { handled.resolve(); await reply.promise; },
    github: {
      readGhToken: async () => ({ ok: true, token: 'fixture-gh-token' }),
      outbound: {
        ...emptyInstallations,
        async outboundFetch(_url, _init, check) {
          check?.();
          return Response.json({ title: 'Old account item', state: 'closed' });
        },
      },
    },
  });
  const pending = host.invoke('git-context:github-item:resolve', ['fixture/demo', 1]);
  await Promise.race([handled.promise, pending.then(() => assert.fail('reply delivered before latch'))]);
  host.setOwner(ownerB);
  reply.resolve();
  assert.deepEqual(await pending, {
    status: 409, ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' },
  });
});

test('a PR result cannot be delivered after the configured endpoint changes', deadline, async t => {
  const handled = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let endpoint = 'https://first.fixture.invalid';
  const host = await fixture(t, {
    async beforeReply() { handled.resolve(); await reply.promise; },
    github: {
      webhookBaseUrl: () => endpoint,
      readGhToken: async () => ({ ok: true, token: 'fixture-gh-token' }),
      outbound: {
        ...emptyInstallations,
        async outboundFetch(_url, _init, check) {
          check?.();
          return Response.json({ title: 'Previous endpoint item', state: 'closed' });
        },
      },
    },
  });
  const pending = host.invoke('git-context:github-item:resolve', ['fixture/demo', 1]);
  await Promise.race([handled.promise, pending.then(() => assert.fail('reply delivered before latch'))]);
  endpoint = 'https://second.fixture.invalid';
  reply.resolve();
  assert.equal((await pending).status, 409);
});

test('App reads fence independent credential replacements at dispatch and HTTP delivery', deadline, async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-github-revision-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const fixtureCodec = () => createPreparedLinuxCredentialStore({
    userDataDir: profile, keyPromise: Promise.resolve(Buffer.alloc(16, 1)),
  });
  const [reader, writer] = await Promise.all([fixtureCodec(), fixtureCodec()]);
  const endpoint = 'https://fixture.invalid';
  const key = ownerStoragePrefix(ownerA.dataOwnerId) + providerOAuthStorageKey(
    'cindy-github-app-' + createHash('sha256').update(endpoint).digest('hex'),
  );
  const grant = fixtureGrant();
  writer.write(key, JSON.stringify(grant));
  const delivered: string[] = [];
  let beforeDispatch = () => {};
  let beforeReply = () => {};
  const host = await fixture(t, { profile, beforeReply: async () => beforeReply(), github: {
    webhookBaseUrl: () => endpoint, credentials: async () => reader, outbound: {
      ...emptyInstallations,
      async outboundFetch(_url, init, gate) {
        beforeDispatch();
        gate?.();
        delivered.push(new Headers(init?.headers).get('authorization')!);
        return Response.json({ title: 'Fixture item', state: 'open' });
      },
    },
  } });
  host.enterHold();
  const read = (number: number) => host.invoke('git-context:github-item:resolve', ['fixture/demo', number]);
  beforeDispatch = () => writer.write(key, JSON.stringify({ ...grant, accessToken: 'fixture-rotated' }));
  assert.equal((await read(1)).status, 409);
  assert.deepEqual(delivered, []);
  beforeDispatch = () => {};
  beforeReply = () => writer.remove(key);
  assert.equal((await read(2)).status, 409);
  assert.deepEqual(delivered, ['Bearer fixture-rotated']);
  beforeReply = () => {};
  assert.equal((await read(2)).result.reason, 'not-connected');
  writer.write(key, JSON.stringify({ ...grant, accessToken: 'fixture-new-account', userId: '2' }));
  beforeReply = () => { host.releaseHold(); host.enterHold(); };
  assert.equal((await read(2)).result.ok, true);
  assert.deepEqual(delivered, ['Bearer fixture-rotated', 'Bearer fixture-new-account']);
});

test('held PR observations resync across a complete hold cycle', deadline, async t => {
  const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
  const host = await fixture(t, { github: {
    readGhToken: async () => ({ ok: true, token: 'fixture-gh' }),
    outbound: {
      ...emptyInstallations,
      async outboundFetch(_url, init, gate) {
        gate?.();
        const query = JSON.parse(String(init?.body)).query;
        const repository = query.includes('threads:reviewThreads')
          ? { pullRequest: { threads: empty, comments: empty, reviews: empty }, object: { statusCheckRollup: { contexts: empty } } }
          : { pullRequest: { state: 'OPEN', title: 'Fixture', headRefName: 'topic', headRefOid: 'fixture-head' } };
        return Response.json({ data: { repository } });
      },
    },
  } });
  const read = (after?: string) => host.invoke('git-context:github-read', [{ method: 'get_pr_changes',
    args: { pr: { repo: 'fixture/demo', number: 1 }, freshness: 'refresh', ...(after ? { after } : {}) } }]);
  host.enterHold();
  const baseline = await read();
  assert.equal(baseline.result.baseline, true);
  const cursor = baseline.result.next_cursor;
  assert.equal((await read(cursor)).result.ok, true);
  host.releaseHold();
  host.enterHold();
  assert.equal((await read(cursor)).result.errorCode, 'RESYNC_REQUIRED');
});

async function profileFingerprint(root: string): Promise<string[]> {
  const result: string[] = [];
  for (const relative of (await fs.readdir(root, { recursive: true })).sort()) {
    const file = path.join(root, relative);
    const stat = await fs.lstat(file, { bigint: true });
    result.push(stat.isFile() ? relative + ':' + createHash('sha256').update(await fs.readFile(file)).digest('hex') : relative);
  }
  return result;
}

test('held MR reads preserve the plugin registry and reject a retired connection or plugin', deadline, async t => {
  const cleanup = lifoCleanup(t);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-held-gitlab-'));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: LOCAL_DATA_OWNER_ID,
    onUninstallSourceState: async () => true });
  cleanup.after(() => manager.disposeNotificationIndex());
  const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
  const JSZip = require('jszip');
  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'cindy-gitlab', name: 'Fixture GitLab',
    kind: 'chip', version: '1.0.0', entry: 'main.js', settingsHtml: 'settings.html',
    network: { hosts: [], connections: [{ key: 'gitlab_conn', label: 'Fixture', inject: { header: 'PRIVATE-TOKEN', format: '{value}' } }] },
  }));
  zip.file('main.js', 'export {};');
  zip.file('settings.html', '<main>Fixture</main>');
  const archive = path.join(profile, 'fixture.cindy');
  await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
  const installed = await manager.install(archive, { namespace: null });
  assert.ok('ghost' in installed);
  const { ghost } = installed;
  const instance = installedGhostStoragePart(ghost);
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(Buffer.alloc(16, 2)) });
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: LOCAL_DATA_OWNER_ID, manager, credentials,
    assets: { bridgeSource: Buffer.alloc(0) as Buffer & string, executablePath: undefined, nodeWorker: '', libraryWorker: '', close: async () => {} },
    log: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} },
    isProfileHeld: () => true,
    getLoginEmail: () => null, getSession: () => undefined,
    invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: () => {},
  });
  cleanup.after(() => runtime.close());
  const address = 'git.fixture.invalid';
  const save = (token: string) => {
    assert.equal(runtime.authorization.connections.upsert(instance, 'gitlab_conn', { host: address, token, max: 5 }).ok, true);
  };
  save('fixture-original');
  runtime.pauseForDesktop('Fixture profile held by Desktop');
  let beforeReply = async () => {};
  const tokens: string[] = [];
  const host = await fixture(t, { profile, initialOwner: { dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 1 },
    beforeReply: () => beforeReply(), github: {
      captureGitlabCredentialReader: runtime.captureGitlabCredentialReader,
      outbound: { ...emptyInstallations, async outboundFetch(url, init, gate) {
        gate?.();
        tokens.push(new Headers(init?.headers).get('PRIVATE-TOKEN')!);
        const pathname = new URL(String(url)).pathname;
        return Response.json(pathname === '/api/graphql' ? { data: {} }
          : { iid: Number(pathname.split('/').at(-1)), title: 'Fixture MR', state: 'opened', source_branch: 'topic' });
      } },
    } });
  host.enterHold();
  const read = (count = 1) => host.invoke('git-context:mr-status', [Array.from({ length: count }, (_, index) => ({
    provider: 'gitlab', host: address, owner: 'group/sub', repo: 'project', prNumber: 2 + index,
  })), { refresh: true }]);
  const registry = path.join(manager.approvalStateRoot(), 'plugin-instances.v2.json');
  const healthy = await fs.readFile(registry);
  for (const contents of [healthy, null, Buffer.from('{ truncated')]) {
    if (contents) await fs.writeFile(registry, contents);
    else await fs.rm(registry);
    const before = await profileFingerprint(profile);
    assert.equal((await read()).result[0].ok, true);
    assert.deepEqual(await profileFingerprint(profile), before);
  }
  await fs.writeFile(registry, healthy);
  host.releaseHold();
  beforeReply = async () => host.enterHold();
  assert.equal((await read()).status, 200);
  beforeReply = async () => {
    assert.equal(runtime.authorization.connections.upsert(instance, 'gitlab_conn', {
      host: 'other.fixture.invalid', token: 'fixture-other', max: 5,
    }).ok, true);
  };
  const unrelated = await read();
  await t.test('an unrelated connection does not invalidate the MR reply', () => {
    assert.equal(unrelated.status, 200);
    assert.equal(unrelated.result[0].ok, true);
  });
  beforeReply = async () => {};
  const scanner = manager as unknown as { scanInstalled(...args: unknown[]): unknown };
  const scanInstalled = scanner.scanInstalled;
  const scan = t.mock.method(scanner, 'scanInstalled', function (...args: unknown[]) {
    return scanInstalled.apply(manager, args);
  });
  for (const count of [1, 4, 10]) {
    scan.mock.resetCalls();
    const calls = tokens.length;
    const reply = await read(count);
    const scans = scan.mock.callCount();
    await t.test(`${count} MRs share one installation scan`, () => {
      assert.equal(reply.status, 200);
      assert.equal(reply.result.filter((row: { ok: boolean }) => row.ok).length, count);
      assert.equal(tokens.length - calls, count * 2);
      assert.equal(scans, 1);
    });
  }
  scan.mock.restore();
  beforeReply = async () => save('fixture-replaced');
  assert.equal((await read()).status, 409);
  beforeReply = async () => {};
  assert.equal((await read()).result[0].ok, true);
  assert.deepEqual(tokens.slice(-2), ['fixture-replaced', 'fixture-replaced']);
  beforeReply = async () => { await fs.writeFile(path.join(ghost.dir, '.disabled'), ''); };
  assert.equal((await read()).status, 409);
});

test('transport auth-change markers normalize to the exempt error code', () => {
  const fromMessage = normalizeHostScopeFailure(new Error('GITHUB_AUTH_CHANGED')) as { code?: string; message?: string };
  assert.equal(fromMessage.code, 'GITHUB_AUTH_CHANGED');
  assert.equal(fromMessage.message, 'GITHUB_AUTH_CHANGED');
  const fromCode = normalizeHostScopeFailure(Object.assign(new Error('other'), { code: 'GITHUB_AUTH_CHANGED' })) as { code?: string };
  assert.equal(fromCode.code, 'GITHUB_AUTH_CHANGED');
  const unrelated = new Error('other failure');
  assert.equal(normalizeHostScopeFailure(unrelated), unrelated);
});

test('setup invalidation fences an in-flight pull request read before issuing requests', async () => {
  const token = Promise.withResolvers<{ ok: true; token: string; source: 'gh-cli' }>();
  let fetches = 0;
  const reader = createHostPullRequestReader({
    deviceId: () => 'fixture-host',
    listGhLogins: async () => ({ activeLogin: 'a', logins: ['a', 'b'], complete: true }),
    readGhTokenForLogin: async () => 'token-b',
    capture: () => ({
      key: 'fixture-scope', held: false, holdGeneration: 0,
      check() {}, checkGithub() {}, checkWrite() {},
      readToken: () => token.promise,
      fetchGithub: async () => { fetches += 1; return Response.json({ data: {} }); },
      fetchGitlab: () => async () => Response.json({}),
    }),
  });
  const pending = reader.statuses({ owner: ownerA, signal: new AbortController().signal }, [
    { owner: 'makecindy', repo: 'cindy', prNumber: 1 },
  ], {});
  reader.invalidateStatuses();
  token.resolve({ ok: true, token: 'token-a', source: 'gh-cli' });
  await assert.rejects(pending, HostIpcOwnerScopeChangedError);
  assert.equal(fetches, 0);
});

test('default gh account switch fences an older GitHub read before recovery', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const seen: string[] = [];
  let activeToken = 'token-a';
  let aFetches = 0;
  const reader = createHostPullRequestReader({
    deviceId: () => 'fixture-host',
    listGhLogins: async () => ({ logins: ['a', 'b'], complete: true, activeLogin: 'a' }),
    readGhTokenForLogin: async login => login === 'a' ? 'token-a' : login === 'b' ? 'token-b' : null,
    capture: () => ({
      key: 'fixture-scope', held: false, holdGeneration: 0,
      check() {}, checkGithub() {}, checkWrite() {},
      readToken: async () => ({ ok: true, token: activeToken, source: 'gh-cli' }),
      fetchGithub: async (input, init) => {
        const url = new URL(String(input));
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        seen.push(`${auth}:${url.pathname}`);
        if (auth === 'Bearer token-a') {
          if (aFetches++ === 0) started.resolve();
          await release.promise;
          return new Response('Not Found', { status: 404 });
        }
        if (auth === 'Bearer token-c') {
          if (url.pathname === '/graphql') return Response.json({ data: { repository: { pullRequest: {
            state: 'OPEN', title: 'Switched PR', headRefName: 'feature', headRefOid: 'head-c',
          } } } });
          return Response.json({ id: 1 });
        }
        if (auth === 'Bearer token-b') {
          if (url.pathname === '/graphql') return new Response('Forbidden', { status: 403 });
          return Response.json({ id: 1 });
        }
        return new Response('Not Found', { status: 404 });
      },
      fetchGitlab: () => async () => Response.json({}),
    }),
  });
  const ctx = () => ({ owner: ownerA, signal: new AbortController().signal });
  const query = { owner: 'makecindy', repo: 'cindy', prNumber: 1 };
  const stale = reader.statuses(ctx(), [query], { refresh: true });
  await started.promise;
  activeToken = 'token-c';
  const switched = await reader.statuses(ctx(), [query], { refresh: true });
  assert.equal(switched[0]?.ok, true);
  assert.equal(switched[0]?.title, 'Switched PR');
  release.resolve();
  await assert.rejects(stale, HostIpcOwnerScopeChangedError);
  const before = seen.length;
  const again = await reader.statuses(ctx(), [query], { refresh: true });
  assert.equal(again[0]?.ok, true);
  assert.equal(again[0]?.title, 'Switched PR');
  assert.ok(seen.slice(before).every(entry => entry.startsWith('Bearer token-c:')));
  assert.ok(!seen.some(entry => entry.startsWith('Bearer token-b:')));
});

test('status reset isolates queued transport work from stale requests', async () => {
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers<void>());
  const allStarted = Promise.withResolvers<void>();
  const queuedTokenRead = Promise.withResolvers<void>();
  let fetches = 0;
  let tokenReads = 0;
  const reader = createHostPullRequestReader({
    deviceId: () => 'fixture-host',
    listGhLogins: async () => null,
    readGhTokenForLogin: async () => null,
    capture: () => ({
      key: 'fixture-scope', held: false, holdGeneration: 0,
      check() {}, checkGithub() {}, checkWrite() {},
      readToken: async () => {
        if (++tokenReads === 7) queuedTokenRead.resolve();
        return { ok: true, token: 'fixture-token', source: 'gh-cli' };
      },
      fetchGithub: async () => {
        const index = fetches++;
        if (index === 5) allStarted.resolve();
        if (index < 6) await gates[index]!.promise;
        return Response.json({ title: `Item ${index}`, state: 'open', pull_request: {} });
      },
      fetchGitlab: () => async () => Response.json({}),
    }),
  });
  const ctx = () => ({ owner: ownerA, signal: new AbortController().signal });
  const active = Array.from({ length: 6 }, (_, index) => reader.resolve(ctx(), 'fixture/demo', index + 1));
  await allStarted.promise;
  const queued = Promise.resolve(reader.resolve(ctx(), 'fixture/demo', 7));
  await queuedTokenRead.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  reader.invalidateStatuses();
  const fresh = Promise.resolve(reader.resolve(ctx(), 'fixture/demo', 7));
  gates[0]!.resolve();
  const result = await fresh;
  assert.equal(result.ok, true);
  await assert.rejects(queued, HostIpcOwnerScopeChangedError);
  for (const gate of gates) gate.resolve();
  const staleResults = await Promise.allSettled(active);
  assert.ok(staleResults.every(entry => entry.status === 'rejected'));
});

test('GitHub credential invalidation keeps an in-flight GitLab-only read alive', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reader = createHostPullRequestReader({
    deviceId: () => 'fixture-host',
    listGhLogins: async () => null,
    readGhTokenForLogin: async () => null,
    readGitlabToken: () => 'fixture-glab-token',
    capture: () => ({
      key: 'fixture-gitlab-scope', held: false, holdGeneration: 0,
      check() {}, checkGithub() {}, checkWrite() {},
      readToken: async () => ({ ok: false, reason: 'gh-not-logged-in' }),
      fetchGithub: async () => assert.fail('unexpected GitHub fetch'),
      fetchGitlab: () => async (url) => {
        started.resolve();
        await release.promise;
        const pathname = new URL(String(url)).pathname;
        return Response.json(pathname === '/api/graphql' ? { data: {} }
          : { iid: 2, title: 'Unrelated MR', state: 'opened', source_branch: 'topic' });
      },
    }),
  });
  const query = { provider: 'gitlab', host: 'git.fixture.invalid', owner: 'group/sub', repo: 'project', prNumber: 2 };
  const pending = reader.statuses({ owner: ownerA, signal: new AbortController().signal }, [query], {});
  await started.promise;
  reader.invalidateStatuses();
  release.resolve();
  const [row] = await pending;
  assert.equal(row?.ok, true);
  assert.equal(row?.title, 'Unrelated MR');
});

test('scope invalidation fences an in-flight GitLab-only read', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reader = createHostPullRequestReader({
    deviceId: () => 'fixture-host',
    listGhLogins: async () => null,
    readGhTokenForLogin: async () => null,
    readGitlabToken: () => 'fixture-glab-token',
    capture: () => ({
      key: 'fixture-gitlab-scope', held: false, holdGeneration: 0,
      check() {}, checkGithub() {}, checkWrite() {},
      readToken: async () => ({ ok: false, reason: 'gh-not-logged-in' }),
      fetchGithub: async () => assert.fail('unexpected GitHub fetch'),
      fetchGitlab: () => async (url) => {
        started.resolve();
        await release.promise;
        const pathname = new URL(String(url)).pathname;
        return Response.json(pathname === '/api/graphql' ? { data: {} }
          : { iid: 2, title: 'Unrelated MR', state: 'opened', source_branch: 'topic' });
      },
    }),
  });
  const query = { provider: 'gitlab', host: 'git.fixture.invalid', owner: 'group/sub', repo: 'project', prNumber: 2 };
  const pending = reader.statuses({ owner: ownerA, signal: new AbortController().signal }, [query], {});
  await started.promise;
  reader.invalidateScope();
  release.resolve();
  await assert.rejects(pending, HostIpcOwnerScopeChangedError);
});

test('GitLab reads fall back to glab when the optional plugin credential source throws', async t => {
  const query = { provider: 'gitlab', host: 'git.fixture.invalid', owner: 'group/sub', repo: 'project', prNumber: 2 };
  const cliToken = 'fixture-cli-token';
  const fail = (): never => { throw new Error('fixture plugin credential read error'); };
  for (const [source, plugin] of Object.entries({
    capture: { captureGitlabCredentialReader: fail },
    read: { captureGitlabCredentialReader: () => fail },
    legacy: { readGitlabToken: fail },
  })) {
    await t.test(source, async () => {
      const hostReads: string[] = [];
      const authHeaders: (string | null)[] = [];
      const reader = createHostPullRequestReader({
        ...plugin,
        deviceId: () => 'fixture-host',
        listGhLogins: async () => null,
        readGhTokenForLogin: async () => null,
        createGlabTokenSource: () => ({
          async readTokenDetailed(host) {
            hostReads.push(host);
            return { ok: true, token: cliToken };
          },
          rejectToken: () => assert.fail('unexpected token rejection'),
          invalidateNegativeCache: () => assert.fail('unexpected invalidation'),
        }),
        capture: () => ({
          key: 'fixture-scope', held: false, holdGeneration: 0,
          check() {}, checkGithub() {}, checkWrite() {},
          readToken: async () => ({ ok: false, reason: 'gh-not-logged-in' }),
          fetchGithub: async () => assert.fail('unexpected GitHub fetch'),
          fetchGitlab: () => async (url, init) => {
            assert.equal(new Headers(init?.headers).get('PRIVATE-TOKEN'), null);
            authHeaders.push(new Headers(init?.headers).get('authorization'));
            const pathname = new URL(String(url)).pathname;
            return Response.json(pathname === '/api/graphql' ? { data: {} }
              : { iid: 2, title: 'MR read via glab', state: 'opened', source_branch: 'fix/cli' });
          },
        }),
      });
      const rows = await reader.statuses({ owner: ownerA, signal: new AbortController().signal }, [query], {});
      const [row] = rows;
      assert.ok(row?.ok);
      assert.equal(row.title, 'MR read via glab');
      assert.deepEqual(hostReads, [query.host]);
      assert.deepEqual(authHeaders, [`Bearer ${cliToken}`, `Bearer ${cliToken}`]);
    });
  }
});

test('GitLab 401 backs off unchanged plugin token and recovers immediately on rotation or refresh', deadline, async t => {
  let activeToken = 'fixture-gitlab-v1';
  let acceptedToken = 'fixture-gitlab-v2';
  let upstreamCalls = 0;
  const host = await fixture(t, {
    github: {
      readGitlabToken: hostName => (hostName === 'git.fixture.invalid' ? activeToken : null),
      outbound: {
        ...emptyInstallations,
        async outboundFetch(url, init, gate) {
          gate?.();
          upstreamCalls++;
          const auth = new Headers(init?.headers).get('PRIVATE-TOKEN');
          if (auth !== acceptedToken) {
            return new Response('Unauthorized', { status: 401 });
          }
          const pathname = new URL(String(url)).pathname;
          return Response.json(pathname === '/api/graphql' ? { data: {} }
            : { iid: 2, title: 'Recovered MR', state: 'opened', source_branch: 'fix/rotated' });
        },
      },
    },
  });
  const query = { provider: 'gitlab', host: 'git.fixture.invalid', owner: 'group/sub', repo: 'project', prNumber: 2 };

  const first = await host.invoke('git-context:mr-status', [[query]]);
  assert.equal(first.status, 200);
  assert.equal(first.result[0].ok, false);
  assert.equal(first.result[0].authExpired, true);
  const callsAfterFirst401 = upstreamCalls;
  assert.ok(callsAfterFirst401 >= 1);

  const backedOff = await host.invoke('git-context:mr-status', [[query]]);
  assert.equal(backedOff.status, 200);
  assert.equal(backedOff.result[0].ok, false);
  assert.equal(backedOff.result[0].authExpired, true);
  assert.equal(upstreamCalls, callsAfterFirst401);

  activeToken = 'fixture-gitlab-v2';
  const rotated = await host.invoke('git-context:mr-status', [[query]]);
  assert.equal(rotated.status, 200);
  assert.equal(rotated.result[0].ok, true);
  assert.equal(rotated.result[0].title, 'Recovered MR');

  acceptedToken = 'fixture-gitlab-v3';
  const expiredAgain = await host.invoke('git-context:mr-status', [[query], { refresh: true }]);
  assert.equal(expiredAgain.status, 200);
  assert.equal(expiredAgain.result[0].ok, false);
  assert.equal(expiredAgain.result[0].authExpired, true);

  acceptedToken = 'fixture-gitlab-v2';
  const refreshedSameToken = await host.invoke('git-context:mr-status', [[query], { refresh: true }]);
  assert.equal(refreshedSameToken.status, 200);
  assert.equal(refreshedSameToken.result[0].ok, true);
  assert.equal(refreshedSameToken.result[0].title, 'Recovered MR');
});

test('GitLab 401 rejection is scoped per owner and does not poison another owner', deadline, async t => {
  let rejectNext = true;
  const host = await fixture(t, {
    initialOwner: ownerA,
    github: {
      readGitlabToken: hostName => (hostName === 'git.fixture.invalid' ? 'fixture-shared-gitlab' : null),
      outbound: {
        ...emptyInstallations,
        async outboundFetch(url, _init, gate) {
          gate?.();
          if (rejectNext) {
            return new Response('Unauthorized', { status: 401 });
          }
          const pathname = new URL(String(url)).pathname;
          return Response.json(pathname === '/api/graphql' ? { data: {} }
            : { iid: 9, title: 'Owner B MR', state: 'opened', source_branch: 'feat/owner-b' });
        },
      },
    },
  });
  const query = { provider: 'gitlab', host: 'git.fixture.invalid', owner: 'group/sub', repo: 'project', prNumber: 9 };

  const ownerAFail = await host.invoke('git-context:mr-status', [[query]], ownerA);
  assert.equal(ownerAFail.status, 200);
  assert.equal(ownerAFail.result[0].ok, false);
  assert.equal(ownerAFail.result[0].authExpired, true);

  rejectNext = false;
  host.setOwner(ownerB);
  const ownerBOk = await host.invoke('git-context:mr-status', [[query]], ownerB);
  assert.equal(ownerBOk.status, 200);
  assert.equal(ownerBOk.result[0].ok, true);
  assert.equal(ownerBOk.result[0].title, 'Owner B MR');

  host.setOwner(ownerA);
  const ownerAStillBackedOff = await host.invoke('git-context:mr-status', [[query]], ownerA);
  assert.equal(ownerAStillBackedOff.status, 200);
  assert.equal(ownerAStillBackedOff.result[0].ok, false);
  assert.equal(ownerAStillBackedOff.result[0].authExpired, true);
});

test('PR status changes emit deduplicated statusChanged pushes and stay silent while held', deadline, async t => {
  let prState: 'OPEN' | 'MERGED' = 'OPEN';
  let enterHoldMidFetch = false;
  const pushed: Array<{ owner: { dataOwnerId: string | null; ownerGeneration: number }; status: unknown }> = [];
  let hostRef!: Awaited<ReturnType<typeof fixture>>;
  const host = await fixture(t, {
    initialOwner: ownerA,
    github: {
      readGhToken: async () => ({ ok: true, token: 'fixture-gh-token' }),
      statusChanged(owner, status) {
        pushed.push({ owner, status });
      },
      outbound: {
        ...emptyInstallations,
        async outboundFetch(_url, _init, gate) {
          gate?.();
          if (enterHoldMidFetch) {
            enterHoldMidFetch = false;
            hostRef.enterHold();
          }
          return Response.json({
            data: {
              repository: {
                pullRequest: {
                  state: prState,
                  title: 'Sync fix',
                  headRefName: 'fix/sync',
                  headRefOid: 'sha-1',
                },
              },
            },
          });
        },
      },
    },
  });
  hostRef = host;
  const query = [{ owner: 'fixture', repo: 'demo', prNumber: 136 }];

  const first = await host.invoke('git-context:pr-status', [query], ownerA);
  assert.equal(first.status, 200);
  assert.equal(first.result[0].status, 'open');
  assert.equal(pushed.length, 1);
  assert.deepEqual(pushed[0].owner, ownerA);
  assert.equal((pushed[0].status as { status: string }).status, 'open');

  const second = await host.invoke('git-context:pr-status', [query, { refresh: true }], ownerA);
  assert.equal(second.status, 200);
  assert.equal(pushed.length, 1);

  prState = 'MERGED';
  enterHoldMidFetch = true;
  const whileHeld = await host.invoke('git-context:pr-status', [query, { refresh: true }], ownerA);
  assert.equal(whileHeld.status, 200);
  assert.equal(whileHeld.result[0].status, 'merged');
  assert.equal(pushed.length, 1);

  host.releaseHold();
  const afterHold = await host.invoke('git-context:pr-status', [query], ownerA);
  assert.equal(afterHold.status, 200);
  assert.equal(afterHold.result[0].status, 'merged');
  assert.equal(pushed.length, 2);
  assert.equal((pushed[1].status as { status: string }).status, 'merged');
});

test('readLocalToken allows anonymous and gh-only reads without account sign-in, enforces owner/abort/hold fences, never reads App or plugin credentials, and keeps other GitHub endpoints signed-in only', async t => {
  let activeOwner: { dataOwnerId: string | null; ownerGeneration: number } = { dataOwnerId: null, ownerGeneration: 1 };
  let held = false;
  let holdGen = 0;
  let credentialCalls = 0;
  let readGhImpl: () => Promise<{ ok: true; token: string } | { ok: false; reason: 'gh-missing' }> =
    async () => ({ ok: false, reason: 'gh-missing' });

  const host = await fixture(t, {
    github: {
      owner: () => activeOwner,
      held: () => held,
      profileHoldGeneration: () => holdGen,
      assertWritable: () => {
        if (held) throw new Error('Profile held');
      },
      credentials: async () => {
        credentialCalls++;
        throw new Error('App and plugin credentials must not be read without cloud sign-in');
      },
      readGhToken: () => readGhImpl(),
    },
  });

  for (const stamp of [
    { dataOwnerId: null, ownerGeneration: 1 },
    { dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 2 },
  ]) {
    activeOwner = stamp;
    readGhImpl = async () => ({ ok: false, reason: 'gh-missing' });
    assert.equal(await host.github.readLocalToken({ owner: stamp, signal: new AbortController().signal }), null);

    readGhImpl = async () => ({ ok: true, token: 'gho_local_cli_fake_token' });
    assert.equal(
      await host.github.readLocalToken({ owner: stamp, signal: new AbortController().signal }),
      'gho_local_cli_fake_token',
    );
    assert.equal(credentialCalls, 0);

    const ghStarted = Promise.withResolvers<void>();
    const ghGate = Promise.withResolvers<void>();
    readGhImpl = async () => {
      ghStarted.resolve();
      await ghGate.promise;
      return { ok: true, token: 'gho_stale_owner_token' };
    };
    const pendingSwitch = host.github.readLocalToken({ owner: stamp, signal: new AbortController().signal });
    await ghStarted.promise;
    activeOwner = { dataOwnerId: 'other-account', ownerGeneration: stamp.ownerGeneration + 1 };
    ghGate.resolve();
    await assert.rejects(pendingSwitch, HostIpcOwnerScopeChangedError);

    activeOwner = stamp;
    const abortCtrl = new AbortController();
    const abortStarted = Promise.withResolvers<void>();
    const abortGate = Promise.withResolvers<void>();
    readGhImpl = async () => {
      abortStarted.resolve();
      await abortGate.promise;
      return { ok: true, token: 'gho_aborted_token' };
    };
    const pendingAbort = host.github.readLocalToken({ owner: stamp, signal: abortCtrl.signal });
    await abortStarted.promise;
    abortCtrl.abort(new Error('cancelled'));
    abortGate.resolve();
    await assert.rejects(pendingAbort, /cancelled/);

    const holdStarted = Promise.withResolvers<void>();
    const holdGate = Promise.withResolvers<void>();
    readGhImpl = async () => {
      holdStarted.resolve();
      await holdGate.promise;
      return { ok: true, token: 'gho_held_token' };
    };
    const pendingHold = host.github.readLocalToken({ owner: stamp, signal: new AbortController().signal });
    await holdStarted.promise;
    held = true;
    holdGen++;
    holdGate.resolve();
    await assert.rejects(pendingHold, /Profile held/);
    held = false;
  }

  activeOwner = { dataOwnerId: null, ownerGeneration: 9 };
  const anonCtx = { owner: activeOwner, signal: new AbortController().signal };
  await assert.rejects(async () => host.github.connection(anonCtx), /Sign in to Cindy to use GitHub/);
  await assert.rejects(async () => host.github.appStatus(anonCtx), /Sign in to Cindy to use GitHub/);
  await assert.rejects(async () => host.github.starCheck(anonCtx), /Sign in to Cindy to use GitHub/);
  assert.equal(credentialCalls, 0);
});
