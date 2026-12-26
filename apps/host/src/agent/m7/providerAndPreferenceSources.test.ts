import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, AdmissionError } from '@cindy/maker-core/handover-gate';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { hostOutbound } from '../../outbound.mjs';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import type { HostIpcBinding } from '../../ipc-bindings/index.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { bindProviderAndPreferenceSources } from './providerAndPreferenceSources.js';

const HF = 'https://huggingface.co';
const SHA = 'a'.repeat(40);
const lfs = (size: number, digit: string) => ({ size, sha256: digit.repeat(64) });
const REPOSITORY = {
  sha: SHA,
  siblings: [
    { rfilename: 'model-q4.gguf', lfs: lfs(400, 'b') },
    { rfilename: 'model-q8-00001-of-00002.gguf', lfs: lfs(700, 'c') },
    { rfilename: 'model-q8-00002-of-00002.gguf', lfs: lfs(300, 'd') },
    { rfilename: 'README.md', lfs: lfs(10, 'e') },
    { rfilename: 'tiny.gguf' },
  ],
};

function tree(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const stat = fs.lstatSync(path.join(root, name), { bigint: true });
    return [name, String(stat.mtimeNs), String(stat.ino)];
  });
}

function routeFor(entry: HostIpcEntry, binding: HostIpcBinding) {
  const route = createHostIpcRoute({
    instanceId: 'host-a', entries: [entry], bindings: { [entry.channel]: binding },
    readOwnerStamp: () => getActiveDataOwnerPushStamp(), isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  return async (args: unknown[], perturb: (request: { abort(): void; revokeDocument(): void }) => void) => {
    const controller = new AbortController();
    let authorized = true;
    const response = await route.handle({
      channel: entry.channel, caller: 'local-api:host-a', signal: controller.signal,
      headers: { 'x-cindy-host-instance': 'host-a', 'x-cindy-ipc-contract': hostIpcFingerprint(entry), [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc-1' },
      body: { args, owner: getActiveDataOwnerPushStamp() },
      assertCallerAuthorized: () => { if (!authorized) throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); },
    });
    assert.equal(response.status, 200);
    assert.equal(typeof response.prepareReply, 'function');
    const finalize = await response.prepareReply();
    perturb({ abort: () => controller.abort(), revokeDocument: () => { authorized = false; } });
    return finalize();
  };
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'llama-files-source-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  fs.mkdirSync(path.join(root, 'app-data'));
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const hits: string[] = [];
  let stall: Promise<void> | undefined;
  const server = http.createServer(async (request, response) => {
    hits.push(request.url ?? '');
    if (stall) await stall;
    const url = new URL(request.url ?? '/', 'http://fixture.invalid');
    if (url.pathname === '/api/models/legacy/repo') {
      response.writeHead(307, { location: '/api/models/fixture/repo?blobs=true' }).end();
    } else if (url.pathname === '/api/models/broken/repo') {
      response.writeHead(200, { 'content-length': '100', connection: 'close' }).end('{');
    } else if (url.pathname === '/api/models/private/repo') {
      response.writeHead(403).end();
    } else if (url.pathname === '/api/models/escape/repo') {
      response.writeHead(302, { location: 'https://elsewhere.invalid/api/models/fixture/repo' }).end();
    } else if (url.pathname === '/api/models/fixture/repo' && url.searchParams.get('blobs') === 'true') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(REPOSITORY));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  let hold: string | null = null;
  let holdGeneration = 0;
  let holdReads = 0;
  let onHoldRead: ((read: number) => void) | undefined;
  let beforeTransport: (() => Promise<void>) | undefined;
  const occupancy = await acquireHostAdmission(profile, {
    assertWritable() { if (hold) throw new AdmissionError('WRITER_STILL_RUNNING'); },
    verifyRetirement: async () => {}, fenceDatabases: async () => {},
  }, true);
  t.after(() => occupancy.release());
  const lease = occupancy.admission!;
  const dispatched: string[] = [];
  const source = bindProviderAndPreferenceSources(() => ({
    sessionControl: { profile: lease.profile, current: () => lease },
    holdGeneration: () => { onHoldRead?.(++holdReads); return holdGeneration; },
    readOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
    outbound: async (url, init, beforeDispatch) => {
      const target = String(url);
      dispatched.push(target);
      assert.ok(target.startsWith(HF + '/'), `unexpected outbound ${target}`);
      await beforeTransport?.();
      if (target.includes('/api/models/slow/repo?')) throw new DOMException('expired', 'TimeoutError');
      return hostOutbound.outboundFetch(origin + target.slice(HF.length), init, beforeDispatch);
    },
  }));
  const replies: Array<() => boolean> = [];
  const files = (repo: unknown, signal = new AbortController().signal) => source['maker:llamacpp:files']([repo], {
    owner: getActiveDataOwnerPushStamp(), signal, registerReplyCheck: check => { replies.push(check); },
  });
  return {
    source, profile, files, replies, hits, dispatched,
    snapshot: () => tree(profile),
    stallServer() { const gate = Promise.withResolvers<void>(); stall = gate.promise; return () => { stall = undefined; gate.resolve(); }; },
    delayTransport() {
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      beforeTransport = () => { beforeTransport = undefined; entered.resolve(); return gate.promise; };
      return { entered: entered.promise, release: () => gate.resolve() };
    },
    observeHoldReads(hook: (read: number) => void) { holdReads = 0; onHoldRead = hook; return () => { onHoldRead = undefined; return holdReads; }; },
    advanceHold() { holdGeneration++; },
    setHold(value: string | null) { hold = value; },
    switchAccount() {
      configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-b' });
      return () => configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
    },
  };
}

const EXPECTED = [
  { name: 'model-q4.gguf', size: 400 },
  { name: 'model-q8-00001-of-00002.gguf', size: 1000 },
];

for (const [repo, message] of [['broken/repo', /DOWNLOAD_NETWORK/], ['slow/repo', /DOWNLOAD_TIMEOUT/]] as const) {
  test('file lookup preserves metadata failure for ' + repo, async t => {
    const f = await fixture(t);
    await assert.rejects(f.files(repo), { code: 'PRECONDITION_FAILED', message });
  });
}

test('lists Hugging Face GGUF files through the Host outbound transport, following same-origin redirects without touching disk', async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  assert.deepEqual(await f.files('fixture/repo'), EXPECTED);
  assert.deepEqual(await f.files('legacy/repo'), EXPECTED);
  assert.deepEqual(f.dispatched, [
    `${HF}/api/models/fixture/repo?blobs=true`,
    `${HF}/api/models/legacy/repo?blobs=true`,
    `${HF}/api/models/fixture/repo?blobs=true`,
  ]);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.replies.length, 2);
  assert.ok(f.replies.every(reply => reply()));
});

test('maps invalid, missing and off-origin repositories to the Desktop error codes', async t => {
  const f = await fixture(t);
  await assert.rejects(f.files('../etc'), { code: 'INVALID_PARAMS', message: /INVALID_MODEL/ });
  assert.equal(f.hits.length, 0);
  await assert.rejects(f.files('private/repo'), { code: 'PRECONDITION_FAILED', message: /DOWNLOAD_FORBIDDEN/ });
  await assert.rejects(f.files('absent/repo'), { code: 'PRECONDITION_FAILED', message: /MODEL_NOT_FOUND/ });
  await assert.rejects(f.files('escape/repo'), { code: 'PRECONDITION_FAILED', message: /LLAMACPP_OPERATION_FAILED/ });
  assert.ok(f.dispatched.every(url => url.startsWith(HF + '/')));
});

test('refuses before any network request when the lease is gone, the owner changed (Host OWNER_CHANGED admission code) or the caller already left', async t => {
  const f = await fixture(t);
  f.setHold('Desktop is using this profile');
  await assert.rejects(f.files('fixture/repo'), { code: 'PRECONDITION_FAILED', message: /admission changed/ });
  f.setHold(null);
  const stamp = getActiveDataOwnerPushStamp();
  const restore = f.switchAccount();
  t.after(restore);
  const stale = bindProviderAndPreferenceSources(() => ({
    sessionControl: undefined, holdGeneration: () => 0, outbound: fetch,
    readOwner: () => getActiveDataOwnerPushStamp(),
  }));
  await assert.rejects(stale['maker:llamacpp:files'](['fixture/repo'], { owner: stamp, signal: new AbortController().signal }),
    { code: 'OWNER_CHANGED', message: /Active account changed/ });
  restore();
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(f.files('fixture/repo', aborted.signal), { code: 'PRECONDITION_FAILED', message: /OPERATION_CANCELLED/ });
  assert.deepEqual(f.hits, []);
  assert.equal(f.replies.length, 0);
});

test('a profile hold advancing at any check refuses the listing, and before dispatch nothing reaches the network', async t => {
  const f = await fixture(t);
  const stop = f.observeHoldReads(() => {});
  await f.files('fixture/repo');
  const total = stop();
  assert.ok(total >= 3, `expected several hold checks, saw ${total}`);
  for (let at = 2; at <= total; at++) {
    const hitsBefore = f.hits.length;
    const done = f.observeHoldReads(read => { if (read === at) f.advanceHold(); });
    await assert.rejects(f.files('fixture/repo'), /Profile ownership changed/, `hold advance at check ${at}`);
    done();
    if (at <= 3) assert.equal(f.hits.length, hitsBefore, `no request after an early hold advance at check ${at}`);
  }
});

test('authority lost while the outbound port is still resolving its route stops the request before it reaches the network', async t => {
  const f = await fixture(t);
  for (const [label, revoke] of [
    ['hold advance', () => { f.advanceHold(); return () => {}; }],
    ['lease loss', () => { f.setHold('Desktop is using this profile'); return () => f.setHold(null); }],
    ['account switch', () => f.switchAccount()],
  ] as const) {
    const hitsBefore = f.hits.length;
    const transport = f.delayTransport();
    const pending = f.files('fixture/repo');
    await transport.entered;
    const restore = revoke();
    transport.release();
    await assert.rejects(pending, label === 'account switch' ? { code: 'OWNER_CHANGED' } : /Profile ownership changed|admission changed/, label);
    restore();
    assert.equal(f.hits.length, hitsBefore, `${label}: nothing reaches the network`);
  }
});

test('a completed listing survives a hold-only advance, is withheld after an account switch or lease loss, and is never replayed', async t => {
  const f = await fixture(t);
  await f.files('fixture/repo');
  f.advanceHold();
  assert.equal(f.replies.at(-1)!(), true);
  f.setHold('Desktop is using this profile');
  assert.equal(f.replies.at(-1)!(), false);
  f.setHold(null);
  const restore = f.switchAccount();
  t.after(restore);
  assert.equal(f.replies.at(-1)!(), false);
  const hitsBefore = f.hits.length;
  assert.deepEqual(await f.files('fixture/repo'), EXPECTED);
  assert.equal(f.hits.length, hitsBefore + 1);
  assert.equal(f.replies.at(-1)!(), true);
});

test('the caller leaving while the request is in flight cancels it and an account switch mid-flight refuses it', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  let release = f.stallServer();
  const pending = f.files('fixture/repo', controller.signal);
  while (f.hits.length === 0) await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED', message: /OPERATION_CANCELLED/ });
  release();
  release = f.stallServer();
  const switching = f.files('fixture/repo');
  while (f.hits.length === 1) await new Promise(resolve => setImmediate(resolve));
  const restore = f.switchAccount();
  t.after(restore);
  release();
  await assert.rejects(switching, { code: 'OWNER_CHANGED' });
});

test('the Host route withholds a finished maker:llamacpp:files reply when the request is aborted or the caller document is revoked before the final reply', async t => {
  const f = await fixture(t);
  const send = routeFor({ channel: 'maker:llamacpp:files', contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' } } as const satisfies HostIpcEntry, f.source['maker:llamacpp:files']);
  const delivered = await send(['fixture/repo'], () => {});
  assert.equal(delivered.status, 200);
  assert.deepEqual((delivered.body as { result: unknown }).result, EXPECTED);
  const afterHold = await send(['fixture/repo'], () => f.advanceHold());
  assert.equal(afterHold.status, 200);
  for (const [label, perturb] of [
    ['abort', (request: { abort(): void }) => request.abort()],
    ['revoked document', (request: { revokeDocument(): void }) => request.revokeDocument()],
    ['lease loss', () => f.setHold('Desktop is using this profile')],
  ] as const) {
    const withheld = await send(['fixture/repo'], perturb as (request: { abort(): void; revokeDocument(): void }) => void);
    f.setHold(null);
    assert.notEqual(withheld.status, 200, label);
    assert.equal(withheld.body.ok, false, label);
  }
  const switched = await send(['fixture/repo'], () => { t.after(f.switchAccount()); });
  assert.equal(switched.status, 409);
  assert.deepEqual(switched.body, { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } });
});
