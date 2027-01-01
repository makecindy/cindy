import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, hostIpcPath, findHostIpcEntry, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import * as schema from '../../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../../events.mjs';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostIpcRoute } from '../../../ipc-route.mjs';
import { createHostServer } from '../../../server.mjs';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { admitHostProfile } from '../../handover-admission.js';

import type { InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { createHostPluginContribRuntime } from '../pluginContribRuntime.js';
import { pluginAuthorFamily } from '../../../assembly/plugin-author.js';
import type { HostIpcBinding } from '../../../ipc-bindings/index.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createContributionOwnerCore } from './contributionOwnerCore.js';
import { httpDouble } from './contributionBackend.fixture.js';
import { createPluginTransferRoutes } from './transfers.js';

const publish = 'plugin.publisherStatus', submit = 'plugin.contributionStatus';
const publisher = 'plugin-publisher:status', contribution = 'plugin-contributions:status';
const start = 'transfer-test:start', cancel = 'transfer-test:cancel';
const entries: HostIpcEntry[] = [publisher, contribution].map(channel =>
  ({ ...findHostIpcEntry(channel)!, documentScope: 'connection' }));
for (const channel of [start, cancel]) entries.push({
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection',
  access: 'write', contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
});
type Routes = ReturnType<typeof createPluginTransferRoutes>;
type Handle = ReturnType<ReturnType<Routes['capture']>['host']>;
const progress = (transferId: string) => ({ progress: { transferId, uploadId: null, stage: 'confirming' } });

async function fixture(t: TestContext, personal = false, backend?: Awaited<ReturnType<typeof httpDouble>>) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'transfers-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
      assert.ok(sample.first.some((ms: number) => ms > 0));
      t.diagnostic('fs seed=' + sample.seed + ' delays-ms=' + sample.first.slice(0, 8).join(','));
    }
  });
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  configureUserDataDir(profile);
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const state = { owner: { dataOwnerId: 'A', ownerGeneration: 1 }, boundary: false, hold: 0, held: false, available: true, pending: false, key: 'org',
    beforeCancel: async () => {}, beforeReply: () => {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.equal(process.env.CINDY_HOST_APP_DATA_DIR, root); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  cleanup.push(occupancy.release);
  const active = occupancy.admission;
  assert.ok(active);
  const lease = active;
  const db = new Database(path.join(profile, 'original.sqlite'));
  cleanup.push(() => db.close());
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const replace = () => setCurrentDbClient(client, 'A');
  replace();
  const swapDatabase = () => {
    const other = new Database(path.join(profile, 'successor.sqlite'));
    cleanup.push(() => other.close());

    setCurrentDbClient(createDbClientForHandle({ db: other, drizzle: drizzle(other, { schema }) }), 'A');
  };
  cleanup.push(() => clearCurrentDbClient());
  const readOwnerStamp = () => state.owner;
  const controllers = createHostConfirmations({ current: () => !state.boundary });
  cleanup.push(controllers.close);
  const authority = { readOwnerStamp, isOwnerBoundaryPending: () => state.boundary, profileHoldGeneration: () => state.hold,
    assertWritable: () => lease.assertCurrent() };

  const calls: string[] = [];
  const pushed: string[] = [];
  const handles = new Map<string, Handle>();
  const pending = Promise.withResolvers<boolean>();
  const user = {
    id: 'A', name: 'A', avatar: null, email: null, defaultModel: 'fixture', defaultEffort: 'medium',
    membershipKind: personal ? 'personal' as const : 'org' as const, membershipRole: 'member' as const,
    orgId: personal ? null : 'org', orgName: null, orgSlug: null, orgLogoUrl: null, passportId: 'passport',
  };
  const session = () => ({ mode: 'cloud' as const, dataOwnerId: state.owner.dataOwnerId, generation: state.owner.ownerGeneration });
  const ownerScopeKey = () => state.key;
  const ghost = {
    dir: path.join(root, 'installed'), enabled: true, namespace: 'local', namespaceState: 'confirmed',
    publishingSource: { kind: 'local' },
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    manifest: { id: 'hello', schemaVersion: 2, kind: 'chip', name: 'Hello', version: '1.0.0', entry: 'main.js' },
  } as InstalledGhost;
  fs.mkdirSync(ghost.dir);
  fs.writeFileSync(path.join(ghost.dir, 'main.js'), 'export default 1;');
  const endpoint = () => backend?.origin ?? 'http://127.0.0.1:59999';
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const prepared = Promise.withResolvers<Response>();
  let afterFetch = async (_path: string) => {};
  const runtime = createHostPluginContribRuntime({
    fetch: async (url, init) => {
      const u = new URL(String(url));
      if (backend) {
        assert.equal(u.origin, backend.origin);
        const response = await fetch(url, init);
        await afterFetch(u.pathname);
        return response;
      }
      if (u.pathname === '/.well-known/openid-configuration') return Response.json({ issuer: endpoint() });
      if (u.pathname.endsWith('/preflight')) return Response.json({
        subject: { authority: endpoint(), membershipId: 'A' }, queriedAt: '2026-12-01T00:00:00.000Z', policyVersion: 2,
        target: { pluginId: null, ghostId: 'hello', version: '1.0.0', expectedRelease: null },
        pendingRelease: null, blockers: [], actions: { canSubmit: true },
      });
      if (!u.pathname.endsWith('/prepare')) assert.fail(u.pathname);
      return prepared.promise;
    },
    putDispatcher: async () => undefined, ownerDataDir: () => profile, tempDir: () => root,
    appVersion: () => '9.9.9', development: () => true, pluginEndpoint: endpoint, authEndpoint: endpoint, locale: () => 'en',
    auth: {
      state: () => ({ isAuthenticated: true, user }), realm: () => 'cn',
      accessToken: () => [part({ alg: 'none' }), part({ iss: endpoint(), sub: 'A', ctx: user.membershipKind }), 'sig'].join('.'),
      refresh: () => pending.promise, invalidateSession: async () => undefined, onChange() {},
    },
    session, boundaryPending: authority.isOwnerBoundaryPending, ownerScopeKey, passive: () => state.held,
    manager: () => ({
      list: () => [ghost], async inspect(file) {
        return { canonicalManifest: ghost.manifest, packageSha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') } as never;
      },
      assertContributionReadAvailable() {}, approvedInstallEvidence: () => null,
    }),
    tokenProvider: () => assert.fail(), marketApi: () => assert.fail(), isReservedSlug: () => false,
    broadcast(channel, payload) {
      assert.equal(channel, 'plugin-publisher:progress');
      const id = (payload as { transferId: string }).transferId;
      return handles.get(id)?.progress({ progress: payload }) ? 1 : 0;
    },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  cleanup.push(async () => { pending.resolve(false); prepared.resolve(new Response(null, { status: 400 })); await runtime.dispose(); });
  const executor = runtime.publisher.getPluginPublisherOrchestrator();
  const cancellations = t.mock.method(executor, 'cancelForOwner');
  const reads = t.mock.method(runtime.publisher, 'readOwnedPublisherTransfer');
  const submissions = t.mock.method(runtime.contributions, 'cancelContribution');
  let current: typeof runtime | null = runtime;
  let finalCheck = () => false;
  const transfers = createPluginTransferRoutes({
    authority, admission: () => lease, captureDocument: controllers.captureDocument, runtime: () => current, session, ownerScopeKey,
    send(registration, _method, _value, check) {
      finalCheck = check;
      pushed.push(registration.document);
      return true;
    },
  });
  cleanup.push(transfers.dispose);
  const writerLife = new AbortController();
  const writer = { runtime, signal: writerLife.signal, ownerDataDir: () => profile, assertDesktopDrained() { assert.ok(state.available); },
    assertInstallationReadable() { assert.equal(state.pending, false); } };
  const ownerPort = createContributionOwnerCore({ transfers, authority, writer: () => writer });
  const author = pluginAuthorFamily.bind({
    pluginAuthor: { transfers }, ownerIngress: { ...authority, isOwnerCurrent: (owner: typeof state.owner) =>
      owner.dataOwnerId === state.owner.dataOwnerId && owner.ownerGeneration === state.owner.ownerGeneration },
  } as unknown as Parameters<typeof pluginAuthorFamily.bind>[0]);
  const bindings: Record<string, HostIpcBinding> = {
    [start]: async ([raw], ctx) => {
      const { kind, id } = raw as { kind: string; id: string };
      const input = { instanceId: installedGhostStoragePart(ghost) };
      if (kind === 'device') return runDeviceLinkInvokeContext({ controllerDeviceId: 'remote', channel: start },
        () => ownerPort.prepare(ctx, input));
      if (kind === 'prepare') return ownerPort.prepare(ctx, input);
      if (kind === 'discard') { await ownerPort.discard(ctx, id); return null; }
      if (kind === 'owned') {
        const result = await ownerPort.submit(ctx, id);
        await state.beforeReply();
        return result;
      }
      const origin = transfers.capture(ctx);
      if (kind === 'desktop') {
        handles.set(id, origin.desktop(publish, id, {
          method: publish, id, isAvailable: () => state.available,
          async status(_signal, check) { check(); calls.push('read ' + id); return progress(id); },
          async cancel(check) {
            await state.beforeCancel();
            check();
            calls.push('cancel ' + id);
            return { cancelled: true };
          },
        }));
        return id;
      }
      if (kind === 'submit') {
        const entry = await runtime.contributions.prepareContribution(installedGhostStoragePart(ghost), 'manual');
        const { localId } = await runtime.contributions.submitContribution(entry.preparedId);
        handles.set(localId, origin.host(submit, localId));
        return localId;
      }
      const { transferId } = executor.start(path.join(root, 'hello.cindy'));
      handles.set(transferId, origin.host(publish, transferId));
      return transferId;
    },
    [cancel]: async ([raw], ctx) => {
      const { id, method } = raw as { id: string; method: typeof publish | typeof submit };
      const result = backend && method === submit ? await ownerPort.cancel(ctx, id) : await transfers.cancel(method, id, ctx);
      await state.beforeReply();
      return result ?? null;
    },
  };
  for (const channel of [publisher, contribution] as const) bindings[channel] = async (args, ctx) => {
    const result = await author[channel](args, ctx);
    await state.beforeReply();
    return result;
  };
  const instanceId = randomUUID(), token = randomUUID();
  const route = createHostIpcRoute({ instanceId, entries, readOwnerStamp, assertWritable: authority.assertWritable, bindings });
  type Connect = Parameters<typeof controllers.connect>;
  const server = createHostServer({ instanceId, token, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp: readOwnerStamp, isOwnerReady: () => !state.boundary,
    connectController(caller: Connect[0], send: Connect[1]) {
      const connection = controllers.connect(caller, send);
      const owner = readOwnerStamp();
      return Object.assign(() => connection(), {
        registerDocument: (id: string, deliver: Connect[1]) => connection.registerDocument(id, owner, deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function open() {
    const owner = readOwnerStamp(), document = randomUUID(), stream = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': stream,
      'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const events = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(status) { if (status.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent: event => t.diagnostic('event ' + event.type),
    });
    cleanup.push(events.stop);
    await ready.promise;
    async function post(key: string, body: object, extra: Record<string, string> = {}) {
      const response = await fetch(url + hostIpcPath(key), { method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': document,
          'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(item => item.channel === key) ?? entries[0]), ...extra }, body: JSON.stringify({ owner, ...body }) });
      return { status: response.status, body: await response.json() };
    }
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = opened.body.result;
    return { document, ticket, stream, stop: events.stop,

      start: (kind = 'host', id = 'legacy') => post(start, { args: [{ kind, id }], documentTicket: ticket }),
      status: (id: string, channel = publisher, documentTicket = ticket) => post(channel, { args: [id], documentTicket }),
      cancel: (id: string, method = publish) => post(cancel, { args: [{ id, method }], documentTicket: ticket }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
    };
  }
  return { profile, runtime, writerLife, ghost, pause: (hook: typeof afterFetch) => { afterFetch = hook; },
    state, open, lease, route, calls, pushed, replace, swapDatabase, transfers,
    replaceRuntime: () => { current = { ...runtime }; },
    counts: () => [reads.mock.callCount(), cancellations.mock.callCount(), submissions.mock.callCount()],
    handle: (id: string) => handles.get(id)!, finalCheck: () => finalCheck(),
    hold: () => { state.held = true; state.hold++; },
  };
}

test('host publisher stays on the initiating runtime and document, never the desktop', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  const first = await a.start();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const id = first.body.result;
  assert.notEqual((await b.status(id)).status, 200);
  assert.notEqual((await b.status(id, publisher, a.ticket)).status, 200);
  assert.notEqual((await b.cancel(id)).status, 200);
  assert.notEqual((await a.status(id, contribution)).status, 200);
  assert.notEqual((await a.cancel(id, submit)).status, 200);
  assert.deepEqual(f.counts(), [0, 0, 0]);
  assert.deepEqual((await a.status(id)).body, { ok: true, result: progress(id) });
  assert.equal(f.handle(id).progress(progress(id)), true);
  assert.throws(() => f.handle(id).progress(progress('other')));
  assert.throws(() => f.handle(id).progress({ ...progress(id), extra: true }));
  assert.deepEqual(f.pushed, [a.document]);
  assert.deepEqual((await a.cancel(id)).body, { ok: true, result: { cancelled: true } });
  assert.deepEqual(f.counts(), [1, 1, 0]);
  assert.deepEqual(f.calls, []);
});

test('prepared contribution uses its real local id for status and cancel', async t => {
  const f = await fixture(t, true);
  const a = await f.open();
  const result = await a.start('submit');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const id = result.body.result;
  const view = await a.status(id, contribution);
  assert.equal(view.body.result?.localId, id, JSON.stringify(view.body));
  assert.equal(f.handle(id).progress(view.body.result), true);
  assert.equal((await a.cancel(id, submit)).status, 200);
  assert.deepEqual(f.counts(), [0, 0, 1]);
  assert.deepEqual(f.calls, []);
});

test('pinned desktop executor cannot replace a retired transfer or receive another id', async t => {
  const f = await fixture(t), a = await f.open();
  const id = (await a.start()).body.result;
  assert.equal((await a.start('desktop')).status, 200);
  assert.notEqual((await a.start('desktop', id)).status, 200);
  assert.notEqual((await a.status('unknown')).status, 200);
  assert.equal((await a.status(id)).status, 200);
  assert.equal((await a.cancel(id)).status, 200);
  assert.equal((await a.status('legacy')).status, 200);
  assert.equal((await a.cancel('legacy')).status, 200);
  assert.equal(f.handle('legacy').progress(progress('legacy')), true);
  f.state.available = false;
  assert.notEqual((await a.cancel('legacy')).status, 200);
  assert.notEqual((await a.status('legacy')).status, 200);
  assert.equal(f.finalCheck(), false);
  f.state.available = true;
  f.handle(id).retire();
  assert.notEqual((await a.start('desktop', id)).status, 200);
  assert.notEqual((await a.cancel(id)).status, 200);
  assert.equal((await a.retire()).status, 200);
  const next = await f.open();
  assert.notEqual((await next.start('desktop')).status, 200);
  assert.notEqual((await next.cancel('legacy')).status, 200);
  assert.deepEqual(f.calls, ['read legacy', 'cancel legacy']);
  assert.deepEqual(f.counts(), [1, 1, 0]);
});

for (const change of ['hold', 'hold-generation', 'release', 'account', 'generation', 'boundary', 'swap', 'db',
  'runtime', 'organization', 'navigation', 'disconnect', 'dispose']) {
  test('loss before dispatch blocks status, progress and cancellation: ' + change, async t => {
    const f = await fixture(t), a = await f.open();
    const id = (await a.start()).body.result;
    const handle = f.handle(id);
    assert.equal(handle.progress(progress(id)), true);
    switch (change) {
      case 'hold': f.hold(); break;
      case 'hold-generation': f.state.hold++; break;
      case 'release': f.lease.release(); break;
      case 'account': f.state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
      case 'generation': f.state.owner = { dataOwnerId: 'A', ownerGeneration: 3 }; break;
      case 'boundary': f.state.boundary = true; break;
      case 'swap': f.swapDatabase(); break;
      case 'db': f.replace(); break;
      case 'runtime': f.replaceRuntime(); break;
      case 'organization': f.state.key = 'next'; break;
      case 'navigation': assert.equal((await a.retire()).status, 200); break;
      case 'dispose': f.transfers.dispose(); break;
      case 'disconnect': {
        const life = f.route.authenticatedDocument(a.stream, a.document, f.state.owner);
        assert.ok(life);
        const closed = new Promise<void>(resolve => life.signal.addEventListener('abort', () => resolve(), { once: true }));
        a.stop();
        await closed;
      }
    }
    assert.equal(f.finalCheck(), false);
    assert.equal(handle.progress(progress(id)), false);
    assert.notEqual((await a.status(id)).status, 200);
    assert.notEqual((await a.cancel(id)).status, 200);
    assert.deepEqual(f.counts(), [0, 0, 0]);
    assert.deepEqual(f.pushed, [a.document]);
  });
}

test('queued desktop cancellation rechecks admission at dispatch', async t => {
  const f = await fixture(t), a = await f.open();
  await a.start('desktop');
  let entered = false;
  f.state.beforeCancel = async () => { entered = true; f.hold(); };
  assert.notEqual((await a.cancel('legacy')).status, 200);
  assert.equal(entered, true);
  assert.deepEqual(f.calls, []);
});

for (const operation of ['status', 'cancel'] as const) {
  for (const change of ['hold', 'release', 'account', 'generation', 'db', 'runtime', 'navigation']) {
    test(operation + ' after commit delivers only across hold: ' + change, async t => {
      const f = await fixture(t), a = await f.open();
      const id = (await a.start()).body.result;
      f.state.beforeReply = async () => {
        switch (change) {
          case 'hold': f.hold(); break;
          case 'release': f.lease.release(); break;
          case 'account': f.state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
          case 'generation': f.state.owner = { dataOwnerId: 'A', ownerGeneration: 3 }; break;
          case 'db': f.replace(); break;
          case 'runtime': f.replaceRuntime(); break;
          case 'navigation': await a.retire(); break;
        }
      };
      const result = await a[operation](id);
      if (change === 'hold') assert.deepEqual(result.body, { ok: true, result: operation === 'status' ? progress(id) : { cancelled: true } });
      else assert.equal(result.body.result, undefined);
      assert.deepEqual(f.counts(), operation === 'status' ? [1, 0, 0] : [0, 1, 0]);
    });
  }
}

async function contributionPair(t: TestContext) {
  const backend = await httpDouble(t);
  backend.switchUser('A');
  const f = await fixture(t, true, backend);
  const a = await f.open(), b = await f.open();
  const removed = new Map<string, Promise<void>>();
  const waiting = new Map<string, () => void>();
  const rm = fs.promises.rm;
  t.mock.method(fs.promises, 'rm', async (...args: Parameters<typeof rm>) => {
    await rm(...args);
    waiting.get(String(args[0]))?.();
  });
  async function prepare(actor = a) {
    const result = await actor.start('prepare');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const id = result.body.result.preparedId as string;
    const gone = Promise.withResolvers<void>();
    waiting.set(f.runtime.prepared.getPreparedContribution(id).directory, gone.resolve);
    removed.set(id, gone.promise);
    return id;
  }
  function barrier(suffix: string) {
    const completed = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    f.pause(async path => {
      if (path.endsWith(suffix)) { completed.resolve(); await resume.promise; }
    });
    return { entered: completed.promise, release: resume.resolve };
  }
  async function finish(id: string) {
    await removed.get(id);
    const view = await a.status(id, contribution);
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.equal(view.body.result.stage, 'complete');
    return view.body.result;
  }
  return { ...f, a, b, backend, prepare, barrier, finish, removed,
    commits: () => backend.hits.filter(hit => hit.path.endsWith('/commit')).length };
}

test('lost start reply reconciles on the same document without another upload or commit', async t => {
  const f = await contributionPair(t);
  const { a, b, runtime, backend } = f;
  f.state.available = false;
  assert.notEqual((await a.start('prepare')).status, 200);
  f.state.available = true;
  assert.notEqual((await a.start('device')).status, 200);
  assert.equal(backend.hits.length, 0);
  const id = await f.prepare(), other = await f.prepare(b);
  for (const action of ['owned', 'discard']) assert.notEqual((await b.start(action, id)).status, 200);
  const dispatch = runtime.contributions.submitContribution;
  const starts = t.mock.method(runtime.contributions, 'submitContribution', async (...args: Parameters<typeof dispatch>) => {
    await dispatch(...args);
    throw Error('Lost start receipt');
  });
  const gate = f.barrier('/prepare');
  assert.notEqual((await a.start('owned', id)).status, 200);
  await gate.entered;
  assert.equal((await a.start('owned', id)).body.result.localId, id);
  assert.notEqual((await b.start('owned', other)).status, 200);
  assert.notEqual((await b.status(id, contribution)).status, 200);
  assert.notEqual((await b.cancel(id, submit)).status, 200);
  assert.notEqual((await a.start('discard', id)).status, 200);
  assert.ok(fs.existsSync(runtime.prepared.getPreparedContribution(id).filePath));
  assert.equal((await b.start('discard', other)).status, 200);
  assert.throws(() => runtime.prepared.getPreparedContribution(other));
  gate.release();
  const view = await f.finish(id);
  assert.equal(view.operation?.receipt?.submissionId, 'submission-1', JSON.stringify(view));
  assert.equal((await a.start('owned', id)).body.result.operation.status, 'succeeded');
  assert.notEqual((await a.cancel(id, submit)).status, 200);
  assert.equal(starts.mock.callCount(), 1);
  assert.equal(backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
});

test('unknown dispatch never starts another transfer for the same plugin', async t => {
  const f = await contributionPair(t);
  const id = await f.prepare(), next = await f.prepare(f.b);
  const starts = t.mock.method(f.runtime.contributions, 'submitContribution', async () => { throw Error('Unknown'); });
  for (const value of [id, id]) assert.notEqual((await f.a.start('owned', value)).status, 200);
  assert.notEqual((await f.b.start('owned', next)).status, 200);
  assert.equal(starts.mock.callCount(), 1);
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
});

test('late operation result after cancellation cannot succeed or clear the pending commit', async t => {
  const f = await contributionPair(t);
  const id = await f.prepare(), gate = f.barrier('/operations/op-1');
  assert.equal((await f.a.start('owned', id)).status, 200);
  await gate.entered;
  assert.equal((await f.a.cancel(id, submit)).status, 200);
  assert.notEqual((await f.a.cancel(id, submit)).status, 200);
  gate.release();
  const view = await f.finish(id);
  assert.equal(view.errorCode, 'MUTATION_CANCELLED');
  assert.equal(view.operation.receipt, null);
  const retry = await f.prepare();
  const directory = path.join(f.profile, 'plugin-contributions');
  const journal = path.join(directory, fs.readdirSync(directory).find(name => name.startsWith('pending-'))!);
  fs.renameSync(journal, journal + '.hidden');
  try { assert.notEqual((await f.a.start('owned', retry)).status, 200); }
  finally { fs.renameSync(journal + '.hidden', journal); }
  assert.equal((await f.a.start('owned', retry)).status, 200);
  assert.equal((await f.finish(retry)).operation.status, 'succeeded');
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
  assert.equal(f.counts()[2], 1);
});

for (const loss of ['account', 'writer', 'navigation', 'hold', 'lease', 'database', 'runtime']) {
  test('revoked while waiting for an upload ticket stops the original executor: ' + loss, async t => {
    const f = await contributionPair(t);
    const id = await f.prepare(), gate = f.barrier('/prepare');
    const entry = f.runtime.prepared.getPreparedContribution(id);
    assert.equal((await f.a.start('owned', id)).status, 200);
    await gate.entered;
    switch (loss) {
      case 'account': f.state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
      case 'writer': f.writerLife.abort(); break;
      case 'navigation': assert.equal((await f.a.retire()).status, 200); break;
      case 'hold': f.hold(); break;
      case 'lease': f.lease.release(); break;
      case 'database': f.swapDatabase(); break;
      case 'runtime': f.replaceRuntime(); break;
    }
    gate.release();
    await f.removed.get(id);
    assert.equal(fs.existsSync(entry.filePath), false);
    assert.notEqual((await f.a.status(id, contribution)).status, 200);
    assert.notEqual((await f.a.cancel(id, submit)).status, 200);
    assert.notEqual((await f.a.start('owned', id)).status, 200);
    assert.equal(f.backend.uploads.length, 0);
    assert.equal(f.commits(), 0);
  });
}

test('preparation and submission guard installation, artifact lifetime and write generation', async t => {
  const f = await contributionPair(t);
  f.state.pending = true;
  assert.notEqual((await f.a.start('prepare')).status, 200);
  f.state.pending = false;
  const source = f.ghost.publishingSource;
  f.ghost.publishingSource = undefined;
  assert.notEqual((await f.a.start('prepare')).status, 200);
  f.ghost.publishingSource = source;
  assert.equal(f.backend.hits.length, 0);
  const id = await f.prepare();
  const entry = f.runtime.prepared.getPreparedContribution(id);
  entry.expiresAt = Date.now() - 1;
  assert.notEqual((await f.a.start('owned', id)).status, 200);
  const next = await f.prepare();
  f.state.hold++;
  assert.notEqual((await f.a.start('owned', next)).status, 200);
  assert.notEqual((await f.a.start('discard', next)).status, 200);
  const third = await f.prepare();
  f.ghost.approval = { state: 'approved', revision: randomUUID() };
  assert.notEqual((await f.a.start('owned', third)).status, 200);
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
});

test('same-account hold after submission preserves the receipt and blocks another write', async t => {
  const f = await contributionPair(t);
  const id = await f.prepare();
  assert.equal((await f.a.start('owned', id)).status, 200);
  assert.equal((await f.finish(id)).operation.status, 'succeeded');
  f.state.beforeReply = f.hold;
  assert.equal((await f.a.start('owned', id)).body.result.operation.status, 'succeeded');
  assert.notEqual((await f.a.start('owned', id)).status, 200);
  assert.equal(f.backend.uploads.length, 1);
  assert.equal(f.commits(), 1);
});

test('a writer retired before the reply cannot return a confirmed submission', async t => {
  const f = await contributionPair(t);
  const id = await f.prepare();
  assert.equal((await f.a.start('owned', id)).status, 200);
  assert.equal((await f.finish(id)).operation.status, 'succeeded');
  f.state.beforeReply = () => f.writerLife.abort();
  assert.notEqual((await f.a.status(id, contribution)).status, 200);
  assert.notEqual((await f.a.start('owned', id)).status, 200);
  assert.equal(f.commits(), 1);
});

test('cancelling while prepare is outstanding rejects the late upload ticket', async t => {
  const f = await contributionPair(t);
  const id = await f.prepare(), gate = f.barrier('/prepare');
  assert.equal((await f.a.start('owned', id)).status, 200);
  await gate.entered;
  assert.equal((await f.a.cancel(id, submit)).status, 200);
  gate.release();
  assert.equal((await f.finish(id)).errorCode, 'MUTATION_CANCELLED');
  assert.equal(f.backend.uploads.length, 0);
  assert.equal(f.commits(), 0);
});

test('an unreadable server start receipt cannot be replaced by a new draft', async t => {
  const f = await contributionPair(t);
  const id = await f.prepare();
  f.backend.replies.set('POST /api/plugin-contributions/prepare', {});
  assert.equal((await f.a.start('owned', id)).status, 200);
  assert.equal((await f.finish(id)).operation, null);
  assert.notEqual((await f.a.start('owned', await f.prepare())).status, 200);
  assert.equal(f.backend.hits.filter(hit => hit.path.endsWith('/prepare')).length, 1);
});
