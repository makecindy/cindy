import '../../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, AdmissionError, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type { MyIssuesPlatformRequest } from '../../../../desktop/src/main/github-issue/myIssuesRuntimeCore.js';
import { listSubmittedIssues } from '../../../../desktop/src/main/github-issue/submittedIssueLedger.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import type { HostIpcBinding } from '../../ipc-bindings/index.js';
import { hostOutbound } from '../../outbound.mjs';
import { createHostServerApi } from '../../server-api.ts';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { createMyIssuesSource, type MyIssuesCaller } from './myIssuesSource.js';

const CHANNEL = 'maker:issues:list-mine';
const SNAPSHOT = 'my-issues-snapshot.json';
const ENTRY = { channel: CHANNEL, contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer',
  params: [{ type: 'object', optional: true, properties: { force: { type: 'boolean', optional: true } } }], result: { type: 'json' } } as HostIpcEntry;
const issue = (number: number, created: string) => ({
  number, title: `Issue ${number}`, html_url: `https://github.com/x/y/issues/${number}`, state: 'open', labels: [{ name: 'bug' }],
  created_at: created, updated_at: null, comments: 0,
});

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

async function loopback(t: { after(step: () => unknown): void }) {
  const requests: string[] = [];
  const searches: string[] = [];
  const hooks: {
    onRequest?: (pathname: string) => void;
    platform?: () => Promise<number> | number;
    user?: () => Promise<string> | string;
  } = {};
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    requests.push(url.pathname);
    hooks.onRequest?.(url.pathname);
    const json = (body: unknown, status = 200) => {
      if (response.destroyed) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/github/issues/mine') {
      const status = await (hooks.platform?.() ?? 200);
      if (status !== 200 || request.headers.authorization !== 'Bearer synthetic-access') { json({}, 401); return; }
      json({ issues: [issue(1, '2026-12-01T00:00:00Z')], total: 1 });
    } else if (url.pathname === '/user') json({ login: await (hooks.user?.() ?? 'octo-cat') });
    else if (url.pathname === '/search/issues') {
      searches.push(url.searchParams.get('q')?.split(' ').find(part => part.startsWith('author:')) ?? '');
      json({ items: [issue(2, '2026-12-02T00:00:00Z')], total_count: 1 });
    } else json({}, 404);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  t.after(() => server.closeAllConnections());
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, searches, hooks };
}

async function fixture(context: TestContext, options: { enhancementTimeoutMs?: number } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'my-issues-source-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  fs.mkdirSync(path.join(root, 'app-data'));
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const snapshotA = ownerScopedUserDataPath(SNAPSHOT);
  const net = await loopback(t);
  let held = false;
  let cutover = true;
  let holdGeneration = 0;
  let onOwnerRead: (() => void) | undefined;
  const occupancy = await acquireHostAdmission(profile, {
    assertWritable() { if (!cutover) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
    verifyRetirement: async () => {}, fenceDatabases: async () => {},
  }, true);
  t.after(() => occupancy.release());
  const inner = occupancy.admission!;
  const lease = {
    profile: inner.profile,
    release: inner.release,
    assertDeliveryCurrent: inner.assertCurrent,
    assertCurrent() {
      inner.assertCurrent();
      if (held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
  };
  let successor: typeof lease | null = null;
  const auth = { refresh: 0, invalidate: 0, onRefresh: undefined as (() => void) | undefined };
  const serverApi = createHostServerApi({
    token: () => 'synthetic-access', locale: () => 'en',
    refresh: async () => { auth.refresh++; auth.onRefresh?.(); return true; },
    invalidate: async () => { auth.invalidate++; },
  });
  const ghost: {
    instanceId: string | null;
    calls: string[];
    reply?: (name: string) => Promise<{ ok: true; result: unknown }> | undefined;
  } = { instanceId: null, calls: [] };
  const platformInits: MyIssuesPlatformRequest[] = [];
  const tokens: { gh: string | null } = { gh: 'synthetic-gh-token' };
  const fetches: Array<{ url: string; signal: AbortSignal | undefined; settled: Promise<'resolved' | 'rejected'> }> = [];
  const source = createMyIssuesSource({
    sessionControl: { profile: lease.profile, current: () => successor ?? lease },
    holdGeneration: () => holdGeneration,
    readOwner: () => { onOwnerRead?.(); return isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(); },
    runtime: {
      canUseAccountServices: () => true,
      platformBaseUrl: () => net.base,
      requestPlatform: (apiPath, init) => { platformInits.push(init); return serverApi(apiPath, init); },
      readGhCliToken: async () => tokens.gh,
      ghostDeps: () => ({
        resolveInstanceId: () => ghost.instanceId,
        callGhostTool: async request => {
          ghost.calls.push(String(request.args.name));
          return ghost.reply?.(String(request.args.name)) ?? { ok: false, errorCode: 'AUTH_NOT_READY', message: 'absent' };
        },
      }),
      ghostSecretSaved: () => false,
      fetch: (input, init) => {
        const url = String(input instanceof Request ? input.url : input).replace('https://api.github.com', net.base);
        const sent = hostOutbound.outboundFetch(url, init);
        fetches.push({ url: new URL(url).pathname, signal: init?.signal ?? undefined, settled: sent.then(() => 'resolved' as const, () => 'rejected' as const) });
        return sent;
      },
      readLedger: listSubmittedIssues,
    },
    ...(options.enhancementTimeoutMs === undefined ? {} : { enhancementTimeoutMs: options.enhancementTimeoutMs }),
  });
  const replies: Array<() => boolean> = [];
  const call = (ctx: Partial<MyIssuesCaller> = {}, args: unknown[] = [{}]) => source[CHANNEL](args, {
    owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal, callerDocument: 'doc-1',
    registerReplyCheck: check => { replies.push(check); }, ...ctx,
  });
  const identity = (file = snapshotA) => {
    if (!fs.existsSync(file)) return null;
    const stat = fs.statSync(file, { bigint: true });
    return [String(stat.ino), String(stat.mtimeNs), fs.readFileSync(file, 'utf8')].join('|');
  };
  return {
    source, net, replies, call, snapshotA, identity, auth, fetches, ghost, platformInits, tokens,
    leftovers: () => fs.existsSync(path.dirname(snapshotA)) ? fs.readdirSync(path.dirname(snapshotA)).filter(name => name.endsWith('.tmp')) : [],
    onOwnerRead(hook: (() => void) | undefined) { onOwnerRead = hook; },
    advanceHold() { holdGeneration++; },
    setHeld(value: boolean) { held = value; },
    switchAccount() {
      configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-b' });
      return () => configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
    },
    loseLease(kind: 'release' | 'ledger' | 'cutover' | 'successor') {
      if (kind === 'release') inner.release();
      else if (kind === 'ledger') {
        const ledger = path.join(fs.realpathSync.native(profile), WRITER_ADMISSION_LEDGER_FILE);
        const before = fs.statSync(ledger, { bigint: true }).ino;
        fs.copyFileSync(ledger, ledger + '.swap');
        try {
          fs.renameSync(ledger + '.swap', ledger);
        } catch (error) {
          if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
          fs.rmSync(ledger + '.swap');
          assert.equal(fs.statSync(ledger, { bigint: true }).ino, before);
          return false;
        }
      } else if (kind === 'cutover') cutover = false;
      else successor = { ...lease };
      return true;
    },
  };
}

function routeFor(binding: HostIpcBinding) {
  const route = createHostIpcRoute({
    instanceId: 'host-a', entries: [ENTRY], bindings: { [CHANNEL]: binding },
    readOwnerStamp: () => getActiveDataOwnerPushStamp(), isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  return async (perturb: (request: { abort(): void; revokeDocument(): void }) => unknown, args: unknown[] = [{}]) => {
    const controller = new AbortController();
    let authorized = true;
    const response = await route.handle({
      channel: CHANNEL, caller: 'local-api:host-a', signal: controller.signal,
      headers: { 'x-cindy-host-instance': 'host-a', 'x-cindy-ipc-contract': hostIpcFingerprint(ENTRY), [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc-1' },
      body: { args, owner: getActiveDataOwnerPushStamp() },
      assertCallerAuthorized: () => { if (!authorized) throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const finalize = await response.prepareReply();
    await perturb({ abort: () => controller.abort(), revokeDocument: () => { authorized = false; } });
    return finalize();
  };
}

type Listed = { success: boolean; items: Array<{ number: number; sources: string[] }>; githubEnhancement: unknown };

test('the first read fetches over loopback, commits the snapshot, and still delivers when a same-account hold lands after the rename', async t => {
  const f = await fixture(t);
  let triggered = false;
  f.onOwnerRead(() => {
    if (!triggered && fs.existsSync(f.snapshotA)) { triggered = true; f.advanceHold(); f.setHeld(true); }
  });
  const listed = await f.call() as Listed;
  f.onOwnerRead(undefined);
  assert.equal(triggered, true);
  assert.equal(listed.success, true);
  assert.deepEqual(listed.items.map(item => [item.number, item.sources]), [[2, ['github-account']], [1, ['cindy-tool']]]);
  assert.deepEqual(listed.githubEnhancement, { login: 'octo-cat', source: 'gh-cli' });
  assert.deepEqual([...f.net.requests].sort(), ['/api/github/issues/mine', '/search/issues', '/user']);
  const saved = JSON.parse(fs.readFileSync(f.snapshotA, 'utf8')) as { snapshot: { items: unknown[]; githubEnhancement: unknown } };
  assert.equal(saved.snapshot.items.length, 2);
  assert.deepEqual(saved.snapshot.githubEnhancement, { login: 'octo-cat', source: 'gh-cli' });
  assert.deepEqual(f.leftovers(), []);
  assert.deepEqual(f.replies.map(check => check()), [true]);
});

test('a cache hit sends nothing, writes nothing, and the real route delivers it while a same-account hold is active', async t => {
  const f = await fixture(t);
  await f.call();
  const requests = f.net.requests.length;
  const before = f.identity();
  const send = routeFor(f.source[CHANNEL] as HostIpcBinding);
  const delivered = await send(() => { f.setHeld(true); });
  f.setHeld(false);
  assert.equal(delivered.status, 200);
  assert.equal((delivered.body as { result: Listed }).result.items.length, 2);
  assert.equal(f.net.requests.length, requests);
  assert.equal(f.identity(), before);
});

test('held, lease loss, account switch, document revoke or abort before any request leave zero requests and zero writes', async t => {
  const f = await fixture(t);
  const revoked = () => { throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); };
  const aborted = new AbortController();
  aborted.abort();
  const cases: Array<[string, () => Promise<unknown>, (() => void)?]> = [
    ['held', () => { f.setHeld(true); return f.call(); }, () => f.setHeld(false)],
    ['document', () => f.call({ assertCallerAuthorized: revoked })],
    ['abort', () => f.call({ signal: aborted.signal })],
    ['stale owner', () => f.call({ owner: { ...getActiveDataOwnerPushStamp(), ownerGeneration: -1 } })],
    ['no document', () => f.call({ callerDocument: undefined })],
    ['device tunnel', () => runDeviceLinkInvokeContext({ controllerDeviceId: 'mini', channel: CHANNEL }, () => f.call())],
  ];
  for (const [label, run, undo] of cases) {
    await assert.rejects(run(), label);
    undo?.();
  }
  let reads = 0;
  let restore: (() => void) | undefined;
  for (const perturb of [() => f.setHeld(true), () => f.advanceHold(), () => { restore = f.switchAccount(); }]) {
    reads = 0;
    f.onOwnerRead(() => { if (++reads === 2) perturb(); });
    await assert.rejects(f.call());
    f.onOwnerRead(undefined);
    restore?.();
    restore = undefined;
    f.setHeld(false);
  }
  await t.test('lease lost before the request', async t => {
    const g = await fixture(t);
    g.loseLease('release');
    await assert.rejects(g.call(), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
    assert.deepEqual(g.net.requests, []);
    assert.equal(g.identity(), null);
  });
  assert.deepEqual(f.net.requests, []);
  assert.equal(f.identity(), null);
});

test('a hold arriving mid-load stops further requests, writes no snapshot and drops the cached result', async t => {
  const f = await fixture(t);
  f.net.hooks.onRequest = () => { f.setHeld(true); };
  await assert.rejects(f.call(), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  f.net.hooks.onRequest = undefined;
  const midLoad = f.net.requests.length;
  assert.ok(midLoad >= 1 && midLoad < 3, `requests ${midLoad}`);
  assert.equal(f.identity(), null);
  assert.deepEqual(f.leftovers(), []);
  f.setHeld(false);
  const listed = await f.call() as Listed;
  assert.equal(listed.success, true);
  assert.ok(f.net.requests.length > midLoad);
  assert.notEqual(f.identity(), null);
});

test('a hold landing between staging and rename writes no snapshot', async t => {
  const f = await fixture(t);
  let staged = false;
  f.onOwnerRead(() => {
    const dir = path.dirname(f.snapshotA);
    if (!staged && fs.existsSync(dir) && fs.readdirSync(dir).some(name => name.endsWith('.tmp'))) { staged = true; f.setHeld(true); }
  });
  await assert.rejects(f.call(), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  f.onOwnerRead(undefined);
  assert.equal(staged, true);
  assert.equal(f.identity(), null);
  assert.deepEqual(f.leftovers(), []);
});

test('the real route withholds a committed list after abort, document revoke or account switch', async t => {
  const f = await fixture(t);
  const send = routeFor(f.source[CHANNEL] as HostIpcBinding);
  for (const [label, perturb] of [
    ['abort', (request: { abort(): void }) => request.abort()],
    ['document', (request: { revokeDocument(): void }) => request.revokeDocument()],
  ] as const) {
    const withheld = await send(perturb as (request: { abort(): void; revokeDocument(): void }) => void);
    assert.notEqual(withheld.status, 200, label);
    assert.equal(withheld.body.ok, false, label);
  }
  let restore: (() => void) | undefined;
  const switched = await send(() => { restore = f.switchAccount(); });
  restore?.();
  assert.equal(switched.status, 409);
  assert.deepEqual(switched.body, { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } });
});

test('a committed list is withheld once the admission is released, replaced, its ledger swapped or its cutover lost', async t => {
  for (const kind of ['release', 'ledger', 'cutover', 'successor'] as const) {
    await t.test(kind, async t => {
      const f = await fixture(t);
      const send = routeFor(f.source[CHANNEL] as HostIpcBinding);
      let lost = true;
      const withheld = await send(() => { f.setHeld(true); lost = f.loseLease(kind); });
      if (!lost) return t.skip('Windows refuses to replace the ledger while the admission holds it open');
      assert.notEqual(withheld.status, 200, kind);
      assert.equal(withheld.body.ok, false, kind);
      assert.notEqual(f.identity(), null, kind);
    });
  }
});

async function finishedEnhancement(f: Awaited<ReturnType<typeof fixture>>, run: () => Promise<unknown>) {
  const held: Array<Deferred<string>> = [];
  const seen = deferred();
  f.net.hooks.user = () => { const reply = deferred<string>(); held.push(reply); seen.resolve(); return reply.promise; };
  const listed = await run() as Listed;
  await seen.promise;
  const userFetch = f.fetches.find(entry => entry.url === '/user')!;
  return { listed, held, userFetch };
}

test('a request that finished on the enhancement deadline closes its gate, aborts its in-flight fetch and sends nothing later', async t => {
  const f = await fixture(t, { enhancementTimeoutMs: 150 });
  const { listed, held, userFetch } = await finishedEnhancement(f, () => f.call({}, [{ force: true }]));
  assert.equal(listed.success, true);
  assert.equal(listed.githubEnhancement, null);
  assert.equal(userFetch.signal?.aborted, true);
  held[0]!.resolve('octo-cat');
  assert.equal(await userFetch.settled, 'rejected');
  assert.deepEqual(f.net.searches, []);
  assert.equal(f.fetches.filter(entry => entry.url === '/search/issues').length, 0);
  assert.equal(f.identity(), null);
});

test('a late chain from a finished request never borrows the admission of the next account', async t => {
  const f = await fixture(t, { enhancementTimeoutMs: 150 });
  let authorizedA = true;
  const { listed, held, userFetch } = await finishedEnhancement(f, () => f.call({
    assertCallerAuthorized: () => { if (!authorizedA) throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); },
  }, [{ force: true }]));
  assert.equal(listed.success, true);
  authorizedA = false;
  const restore = f.switchAccount();
  t.after(restore);
  const secondSeen = deferred();
  const replies = held;
  f.net.hooks.user = () => { const reply = deferred<string>(); replies.push(reply); secondSeen.resolve(); return reply.promise; };
  const pendingB = f.call({}, [{ force: true }]);
  await secondSeen.promise;
  replies[0]!.resolve('actor-a');
  const lateA = await userFetch.settled;
  replies[1]!.resolve('actor-b');
  const listedB = await pendingB as Listed;
  assert.deepEqual(f.net.searches, ['author:actor-b']);
  assert.equal(lateA, 'rejected');
  assert.equal(listedB.success, true);
  assert.deepEqual(listedB.githubEnhancement, { login: 'actor-b', source: 'gh-cli' });
});

test('a plugin identity answering after its request finished cannot start a plugin search', async t => {
  const f = await fixture(t, { enhancementTimeoutMs: 150 });
  f.ghost.instanceId = '_root__cindy-github';
  const identity = deferred<{ ok: true; result: unknown }>();
  f.ghost.reply = name => name === 'get_current_user' ? identity.promise : Promise.resolve({ ok: true, result: { data: { items: [], total_count: 0 } } });
  const listed = await f.call({}, [{ force: true }]) as Listed;
  assert.equal(listed.success, true);
  assert.deepEqual(f.ghost.calls, ['get_current_user']);
  identity.resolve({ ok: true, result: { data: { login: 'octo-cat' } } });
  await new Promise(setImmediate);
  assert.deepEqual(f.ghost.calls, ['get_current_user']);
  assert.deepEqual(f.net.searches, []);
});

test('aborting the caller cancels a platform request that is already on the wire', async t => {
  const f = await fixture(t);
  const platformSeen = deferred();
  const reply = deferred<number>();
  t.after(() => reply.resolve(200));
  f.net.hooks.platform = () => { platformSeen.resolve(); return reply.promise; };
  const controller = new AbortController();
  const pending = f.call({ signal: controller.signal }, [{ force: true }]);
  await platformSeen.promise;
  controller.abort();
  await assert.rejects(pending, (error: Error) => error.name === 'AbortError');
  assert.equal(f.platformInits.length, 1);
  assert.equal(f.platformInits[0]!.signal?.aborted, true);
  assert.equal(f.auth.refresh, 0);
  assert.equal(f.identity(), null);
});

test('losing the admission around a platform 401 stops refresh, retry and session invalidation', async t => {
  const platform = (f: Awaited<ReturnType<typeof fixture>>) => f.net.requests.filter(entry => entry === '/api/github/issues/mine').length;
  const cases: Array<[string, (f: Awaited<ReturnType<typeof fixture>>, request: { abort(): void; revoke(): void }) => void, number]> = [
    ['held before the 401', f => { f.advanceHold(); f.setHeld(true); }, 0],
    ['document revoked before the 401', (_f, request) => request.revoke(), 0],
    ['aborted before the 401', (_f, request) => request.abort(), 0],
    ['lease released before the 401', f => f.loseLease('release'), 0],
  ];
  for (const [label, perturb, refreshes] of cases) {
    await t.test(label, async t => {
      const f = await fixture(t);
      const controller = new AbortController();
      let authorized = true;
      f.net.hooks.platform = () => { perturb(f, { abort: () => controller.abort(), revoke: () => { authorized = false; } }); return 401; };
      await assert.rejects(f.call({
        signal: controller.signal,
        assertCallerAuthorized: () => { if (!authorized) throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); },
      }, [{ force: true }]));
      assert.equal(platform(f), 1, label);
      assert.equal(f.auth.refresh, refreshes, label);
      assert.equal(f.auth.invalidate, 0, label);
      assert.equal(f.identity(), null, label);
    });
  }
  await t.test('held during the refresh', async t => {
    const f = await fixture(t);
    f.tokens.gh = null;
    f.net.hooks.platform = () => 401;
    f.auth.onRefresh = () => { f.advanceHold(); f.setHeld(true); };
    await assert.rejects(f.call({}, [{ force: true }]));
    assert.equal(platform(f), 1);
    assert.equal(f.auth.refresh, 1);
    assert.equal(f.auth.invalidate, 0);
    assert.equal(f.identity(), null);
    assert.deepEqual(f.fetches, []);
  });
  await t.test('an admitted request still refreshes and retries once', async t => {
    const f = await fixture(t);
    let first = true;
    f.net.hooks.platform = () => { const status = first ? 401 : 200; first = false; return status; };
    const listed = await f.call({}, [{ force: true }]) as Listed;
    assert.equal(listed.success, true);
    assert.equal(platform(f), 2);
    assert.equal(f.auth.refresh, 1);
    assert.equal(f.auth.invalidate, 0);
  });
});

test('a queued request is judged by the admission it was enqueued with', async t => {
  const cases: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>]> = [
    ['held when enqueued', async f => {
      f.setHeld(true);
      const queued = f.call({}, [{ force: true }]);
      f.setHeld(false);
      return queued;
    }],
    ['lease replaced after enqueue', async f => {
      const queued = f.call({}, [{ force: true }]);
      f.loseLease('successor');
      return queued;
    }],
    ['hold rose and fell after enqueue', async f => {
      const queued = f.call({}, [{ force: true }]);
      f.advanceHold();
      f.setHeld(true);
      f.setHeld(false);
      return queued;
    }],
  ];
  for (const [label, enqueue] of cases) {
    await t.test(label, async t => {
      const f = await fixture(t);
      const firstPlatform = deferred<number>();
      const platformSeen = deferred();
      f.net.hooks.platform = () => { platformSeen.resolve(); return firstPlatform.promise; };
      const first = f.call({}, [{ force: true }]);
      await platformSeen.promise;
      const queued = enqueue(f);
      const second = queued.then(() => 'delivered', (error: { code?: string }) => error.code);
      firstPlatform.resolve(200);
      await first.catch(() => undefined);
      assert.equal(await second, 'PRECONDITION_FAILED', label);
      assert.equal(f.net.requests.filter(entry => entry === '/api/github/issues/mine').length, 1, label);
    });
  }
  await t.test('held when enqueued leaves the first request and the disk untouched', async t => {
    const f = await fixture(t);
    const firstPlatform = deferred<number>();
    const platformSeen = deferred();
    f.net.hooks.platform = () => { platformSeen.resolve(); return firstPlatform.promise; };
    const first = f.call({}, [{ force: true }]);
    await platformSeen.promise;
    f.setHeld(true);
    const second = f.call({}, [{ force: true }]).then(() => 'delivered', (error: { code?: string }) => error.code);
    f.setHeld(false);
    assert.equal(await second, 'PRECONDITION_FAILED');
    firstPlatform.resolve(200);
    assert.equal((await first as Listed).success, true);
    assert.equal(f.net.requests.filter(entry => entry === '/api/github/issues/mine').length, 1);
    assert.deepEqual(f.net.searches, ['author:octo-cat']);
    const committed = f.identity();
    assert.notEqual(committed, null);
    assert.equal(JSON.parse(fs.readFileSync(f.snapshotA, 'utf8')).snapshot.items.length, 2);
  });
});

test('a queued request never reads or repairs the ledger of the account that took over', async t => {
  for (const variant of ['missing', 'truncated'] as const) {
    await t.test(variant, async t => {
      const f = await fixture(t);
      const firstPlatform = deferred<number>();
      const platformSeen = deferred();
      f.net.hooks.platform = () => { platformSeen.resolve(); return firstPlatform.promise; };
      const first = f.call({}, [{ force: true }]);
      await platformSeen.promise;
      const queued = f.call({}, [{ force: true }]).then(() => 'delivered', (error: { code?: string }) => error.code);
      const restore = f.switchAccount();
      t.after(restore);
      const ledgerB = ownerScopedUserDataPath('submitted-issues.json');
      const truncated = '{"issues":[';
      if (variant === 'truncated') {
        fs.mkdirSync(path.dirname(ledgerB), { recursive: true });
        fs.writeFileSync(ledgerB, truncated);
      }
      const before = variant === 'truncated' ? String(fs.statSync(ledgerB, { bigint: true }).mtimeNs) : null;
      firstPlatform.resolve(200);
      await assert.rejects(first);
      assert.notEqual(await queued, 'delivered');
      if (variant === 'missing') assert.equal(fs.existsSync(ledgerB), false);
      else {
        assert.equal(fs.readFileSync(ledgerB, 'utf8'), truncated);
        assert.equal(String(fs.statSync(ledgerB, { bigint: true }).mtimeNs), before);
      }
      assert.equal(f.net.requests.filter(entry => entry === '/api/github/issues/mine').length, 1);
    });
  }
});
