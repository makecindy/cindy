import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import test, { type TestContext } from 'node:test';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { createEventHub } from '../events.mjs';
import { createHostProfile, settleSavedProfile } from './profile.js';
import { ownerLocationIpcBindings } from './owner-location-reads.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createWebAuth } from '../web-auth.mjs';

const instanceId = 'profile-fixture';
const token = 'synthetic-profile-ipc';
const entry = findHostIpcEntry('profile:update')!;
const png = () => getSharp()({ create: { width: 12, height: 12, channels: 3, background: '#276328' } }).png().toBuffer();

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

function latch() {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return { reached, release };
}

async function fixture(t: TestContext, options: { loseReply?: boolean } = {}) {
  let owner = { dataOwnerId: 'profile-a', ownerGeneration: 1, canEnterApp: true };
  let profile = { id: owner.dataOwnerId, name: 'Original', avatar: null as string | null };
  let held = false;
  let holdGeneration = 0;
  let authEpoch = 1;
  const projectedNames: string[] = [];
  let readback: ReturnType<typeof latch> | undefined;
  const applyProfile = (value: typeof profile) => {
    projectedNames.push(value.name);
    profile = value;
  };
  let remoteName = profile.name;
  let remoteEmail: string | null = null;
  let projectedEmail: string | null = null;
  let stalledResponse: { method: string; headers: ReturnType<typeof Promise.withResolvers<void>>;
    closed: ReturnType<typeof Promise.withResolvers<void>> } | undefined;
  let disconnectedPatch: (ReturnType<typeof latch> & { committed: ReturnType<typeof Promise.withResolvers<void>> }) | undefined;
  let remoteAvatar = profile.avatar;
  let incompleteReceipt = false;
  let rejectNextPatch = false;
  let unavailableReadback = false;
  let patchCommit: ReturnType<typeof latch> | undefined;
  let patchReply: (ReturnType<typeof latch> & { name: string }) | undefined;
  let queuedIngress: { name: string; reached: ReturnType<typeof Promise.withResolvers<void>> } | undefined;
  const dispatched: string[] = [];
  const membership = () => ({
    id: 'profile-a', kind: 'personal', role: 'owner', email: remoteEmail, orgId: null, orgName: null,
    displayName: remoteName, avatarUrl: remoteAvatar,
  });
  let status: number | undefined;
  let beforePut: ReturnType<typeof latch> | undefined;
  let duringPut: ReturnType<typeof latch> | undefined;
  let afterRoute: ReturnType<typeof latch> | undefined;
  const calls: string[] = [];
  const puts: Buffer[] = [];
  const gateway = createServer(async (req, res) => {
    const { method, url } = req;
    calls.push(String(method));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    res.setHeader('content-type', 'application/json');
    if (stalledResponse && method === stalledResponse.method) {
      const { headers, closed } = stalledResponse;
      stalledResponse = undefined;
      res.once('close', closed.resolve);
      res.flushHeaders();
      headers.resolve();
      return;
    }
    if (method === 'POST' && url === '/api/oss/presign-put') {
      res.end(JSON.stringify({ putUrl: upstream + '/upload', publicUrl: upstream + '/avatar',
        key: 'fixture', headers: { 'Content-Type': 'image/png' } }));
      return;
    }
    if (method === 'PUT' && url === '/upload') {
      puts.push(body);
      duringPut?.reached.resolve();
      await duringPut?.release.promise;
      res.end('{}');
      return;
    }
    if (method === 'GET' && url === '/api/me') {
      const snapshot = membership();
      const pending = readback;
      if (pending) {
        readback = undefined;
        pending.reached.resolve();
        await pending.release.promise;
      }
      if (unavailableReadback) res.writeHead(503).end('{}');
      else res.end(JSON.stringify({ membership: snapshot }));
      return;
    }
    if (method === 'PATCH' && url === '/api/me/profile') {
      const patch = JSON.parse(body.toString());
      if (rejectNextPatch) {
        rejectNextPatch = false;
        res.writeHead(503).end('{}');
        return;
      }
      const disconnected = disconnectedPatch;
      if (disconnected) {
        disconnectedPatch = undefined;
        res.destroy();
        disconnected.reached.resolve();
        await disconnected.release.promise;
      }
      const pendingCommit = patchCommit;
      if (pendingCommit) {
        patchCommit = undefined;
        pendingCommit.reached.resolve();
        await pendingCommit.release.promise;
      }
      remoteName = patch.displayName ?? remoteName;
      if ('avatarUrl' in patch) remoteAvatar = patch.avatarUrl;
      disconnected?.committed.resolve();
      const receipt = membership();
      if (patchReply?.name === receipt.displayName) {
        patchReply.reached.resolve();
        await patchReply.release.promise;
      }
      res.end(incompleteReceipt ? '{}' : JSON.stringify({ membership: receipt }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  const upstream = await listen(t, gateway);
  const gate = () => {
    if (held) throwIpcError('PRECONDITION_FAILED', 'Fixture profile is held');
  };
  const service = createHostProfile({
    account: () => ({ ...profile, authEpoch, token: 'synthetic-profile-account',
      authBaseUrl: upstream, ossBaseUrl: upstream }),
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => holdGeneration, assertWritable: gate,
    async fetch(url: string, init: RequestInit, beforeDispatch: () => void) {
      if (init.method === 'PUT') {
        beforePut?.reached.resolve();
        await beforePut?.release.promise;
      }
      beforeDispatch();
      if (init.method === 'PATCH') dispatched.push(JSON.parse(String(init.body)).displayName);
      return fetch(url, init);
    },
    applyProfile,
    invalidateAccount() { authEpoch++; },
  });
  const ctx = testAssemblyContext({ assertWritable: gate, profile: service });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, ctx).profile;
  const route = createHostIpcRoute({
    instanceId,
    entries: [...HOST_IPC_FAMILIES.profile, findHostIpcEntry('profile:get-state')!],
    bindings: { ...bindings, 'profile:get-state': ownerLocationIpcBindings({
      ownerLocations: { profileDir: ctx.profileDir, homeDir: ctx.profileDir, appDataDir: ctx.profileDir,
        getAccountUser: service.readAccount },
    })['profile:get-state'] },
    readOwnerStamp: () => owner,
    assertWritable: gate,
    captureReplyScope: createHostReplyScopes(ctx),
  });
  const host = createHostServer({
    instanceId, token, probe: () => ({}), webAuth: createWebAuth(), events: createEventHub(),
    readSessionOwnerStamp: () => owner,
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const pending = route.handle(request);
      if (request.channel === entry.channel && queuedIngress?.name === request.body?.args?.[0]?.name) {
        queuedIngress?.reached.resolve();
      }
      const result = await pending;
      if (request.channel === entry.channel && afterRoute) {
        afterRoute.reached.resolve();
        await afterRoute.release.promise;
      }
      return result;
    } },
  });
  const url = await listen(t, host);
  const proxy = createHostIpcProxy({
    baseUrl: url, token, instanceId, readOwner: () => owner, applyAuthState() {},
    async fetch(input, init) {
      const response = await fetch(input, init);
      if (String(input).endsWith(hostIpcPath(entry.channel))) {
        status = response.status;
        if (options.loseReply) {
          await response.text();
          throw new TypeError('fixture lost a committed response');
        }
      }
      return response;
    },
  });
  const post = (input: unknown, headers: Record<string, string> = {}) => fetch(url + hostIpcPath(entry.channel), {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'content-type': 'application/json', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry), ...headers },
    body: JSON.stringify({ args: [input], owner }),
  });
  const pause = () => {
    const gate = latch();
    t.after(() => gate.release.resolve());
    return gate;
  };
  return {
    update: (input: unknown) => proxy.invoke(entry, [input]),
    updateWithSignal(input: unknown, signal: AbortSignal) {
      return service.bindings['profile:update']([input], { owner, signal, caller: 'local' });
    },
    stallResponse(method: string) {
      return stalledResponse = { method, headers: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>() };
    },
    disconnectPatchBeforeCommit() {
      return disconnectedPatch = { ...pause(), committed: Promise.withResolvers<void>() };
    },
    setRemoteName(name: string, email: string | null = null) { remoteName = name; remoteEmail = email; },
    setRemoteAvatar(url: string | null) { remoteAvatar = url; },
    get: () => proxy.invoke(findHostIpcEntry('profile:get-state')!, []),
    post, url, calls, puts, status: () => status, writes: () => projectedNames.length,
    pauseReadback: () => readback = pause(),
    async refreshProjection() {
      const sequence = service.dispatchProjection();
      const response = await fetch(upstream + '/api/me');
      const { membership } = await response.json();
      service.adoptProjection({ id: membership.id, name: membership.displayName, avatar: membership.avatarUrl }, sequence, profile => {
        projectedEmail = membership.email;
        if (profile) applyProfile({ id: membership.id, ...profile });
      }, 'auth');
    },
    projectedEmail: () => projectedEmail,
    projectedNames,
    hold() { held = true; holdGeneration++; },
    unhold() { held = false; holdGeneration++; },
    switchAwayAndBack() {
      owner = { ...owner, ownerGeneration: owner.ownerGeneration + 2 };
    },
    revoke() { authEpoch++; },
    pauseBeforePut: () => beforePut = pause(),
    pauseDuringPut: () => duringPut = pause(),
    pauseAfterRoute: () => afterRoute = pause(),
    pausePatchCommit: () => patchCommit = pause(),
    pausePatchReply: (name: string) => patchReply = { name, ...pause() },
    expectIngress(name: string) {
      queuedIngress = { name, reached: Promise.withResolvers<void>() };
      return queuedIngress.reached.promise;
    },
    dispatched, remoteName: () => remoteName,
    incompleteReceipt(value: boolean) { incompleteReceipt = value; },
    rejectPatchOnce() { rejectNextPatch = true; },
    unavailableReadback(value: boolean) { unavailableReadback = value; },
  };
}

const setAvatar = (data: Uint8Array) =>
  ({ name: 'Updated', avatar: { type: 'set', data, mimeType: 'image/png' } });

test('keeping the avatar with a blank name succeeds without an upstream request', async t => {
  const f = await fixture(t);
  for (const name of [null, '   ']) {
    assert.deepEqual(await f.update({ name, avatar: { type: 'keep' } }), { ok: true });
  }
  assert.deepEqual(f.calls, []);
  assert.equal(f.writes(), 0);
});

test('profile save validates and uploads original cropped bytes before updating the read projection', async t => {
  const f = await fixture(t);
  const bytes = await png();
  assert.deepEqual(await f.update(setAvatar(bytes)), { ok: true });
  assert.deepEqual(f.calls, ['POST', 'PUT', 'PATCH']);
  assert.deepEqual(f.puts, [bytes]);
  assert.equal(f.writes(), 1);
  const state = await f.get() as { name: string; avatarUrl: string };
  assert.equal(state.name, 'Updated');
  assert.match(state.avatarUrl, /^http:\/\/127\.0\.0\.1:\d+\/avatar$/);
  assert.deepEqual(await f.update({ name: 'Updated', avatar: { type: 'keep' } }), { ok: true });
  assert.deepEqual(f.calls, ['POST', 'PUT', 'PATCH', 'PATCH']);
});

test('profile update body limit applies to native avatar save without accepting invalid or browser bytes', async t => {
  const f = await fixture(t);
  const bytes = await png();
  const browser = await f.post({ ...setAvatar(bytes), avatar: { ...setAvatar(bytes).avatar, data: bytes.toString('base64') } }, { origin: f.url });
  assert.equal(browser.status, 403);
  assert.equal((await browser.json()).error.code, 'audience_denied');
  await assert.rejects(f.update(setAvatar(bytes.subarray(0, 24))), { code: 'INVALID_PARAMS' });
  await assert.rejects(f.update(setAvatar(Buffer.alloc(5 * 1024 * 1024 + 1))), { code: 'INVALID_PARAMS' });
  assert.equal(f.writes(), 0);
  assert.deepEqual(f.calls, []);
  const large = Buffer.concat([bytes, Buffer.alloc(1024 * 1024)]);
  assert.deepEqual(await f.update(setAvatar(large)), { ok: true });
  assert.deepEqual(f.puts, [large]);
});

test('profile hold and release before PUT dispatch rejects with zero uploads or PATCH calls', async t => {
  const f = await fixture(t);
  const gate = f.pauseBeforePut();
  const pending = f.update(setAvatar(await png()));
  const rejected = assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  void rejected.catch(() => undefined);
  await gate.reached.promise;
  f.hold();
  f.unhold();
  gate.release.resolve();
  await rejected;
  assert.equal(f.status(), 409);
  assert.deepEqual(f.calls, ['POST']);
  assert.equal(f.writes(), 0);
});

test('profile hold after PUT starts preserves PATCH and the original owner receipt', async t => {
  const f = await fixture(t);
  const gate = f.pauseDuringPut();
  const pending = f.update(setAvatar(await png()));
  await gate.reached.promise;
  f.hold();
  gate.release.resolve();
  assert.deepEqual(await pending, { ok: true });
  assert.equal(f.status(), 200);
  assert.deepEqual(f.calls, ['POST', 'PUT', 'PATCH']);
  assert.equal(f.writes(), 1);
});

for (const change of ['switchAwayAndBack', 'revoke'] as const) {
  test(`profile ${change} after PUT starts refuses PATCH and returns 409`, async t => {
    const f = await fixture(t);
    const gate = f.pauseDuringPut();
    const pending = f.update(setAvatar(await png()));
    const rejected = assert.rejects(pending, { code: 'OWNER_CHANGED' });
    void rejected.catch(() => undefined);
    await gate.reached.promise;
    f[change]();
    gate.release.resolve();
    await rejected;
    assert.equal(f.status(), 409);
    assert.deepEqual(f.calls, ['POST', 'PUT']);
    assert.equal(f.writes(), 0);
  });
}

test('profile final reply is fenced by authorization, independently of hold', async t => {
  const f = await fixture(t);
  const gate = f.pauseAfterRoute();
  const pending = f.update({ name: 'Updated', avatar: { type: 'keep' } });
  const rejected = assert.rejects(pending, { code: 'OWNER_CHANGED' });
  void rejected.catch(() => undefined);
  await gate.reached.promise;
  f.revoke();
  gate.release.resolve();
  await rejected;
  assert.equal(f.status(), 409);
  assert.equal(f.writes(), 1);
});

test('profile lost receipt reports RESULT_UNKNOWN and reads back without replaying the write', async t => {
  const f = await fixture(t, { loseReply: true });
  await assert.rejects(f.update(setAvatar(await png())), { code: 'RESULT_UNKNOWN' });
  const state = await f.get() as { name: string };
  assert.equal(state.name, 'Updated');
  assert.deepEqual(f.calls, ['POST', 'PUT', 'PATCH']);
});

const rename = (name: string) => ({ name, avatar: { type: 'keep' } });

test('a second save waits for the first receipt to be applied', async t => {
  const f = await fixture(t);
  const gate = f.pausePatchReply('First');
  const first = f.update(rename('First'));
  await gate.reached.promise;
  const reached = f.expectIngress('Second');
  const second = f.update(rename('Second'));
  await reached;
  try {
    assert.deepEqual(f.dispatched, ['First']);
    assert.equal(f.remoteName(), 'First');
  } finally {
    gate.release.resolve();
  }
  assert.deepEqual(await Promise.all([first, second]), [{ ok: true }, { ok: true }]);
  assert.equal(f.remoteName(), 'Second');
  assert.deepEqual(await f.get(), { name: 'Second', avatarUrl: null });
  assert.deepEqual(await f.update(rename('Second')), { ok: true });
  assert.deepEqual(f.dispatched, ['First', 'Second', 'Second']);
  assert.deepEqual(await f.update(rename('First')), { ok: true });
  assert.equal(f.remoteName(), 'First');
  assert.deepEqual(await f.get(), { name: 'First', avatarUrl: null });
  assert.deepEqual(f.dispatched, ['First', 'Second', 'Second', 'First']);
});

for (const transition of ['holdCycle', 'switchAwayAndBack', 'revoke'] as const) {
  test(`a queued save rechecks admission after ${transition}`, async t => {
    const f = await fixture(t);
    const gate = f.pausePatchReply('First');
    const first = f.update(rename('First'));
    const firstResult = transition === 'holdCycle'
      ? first : assert.rejects(first, { code: 'OWNER_CHANGED' });
    void firstResult.catch(() => undefined);
    await gate.reached.promise;
    const reached = f.expectIngress('Second');
    const second = assert.rejects(f.update(rename('Second')), {
      code: transition === 'holdCycle' ? 'PRECONDITION_FAILED' : 'OWNER_CHANGED',
    });
    void second.catch(() => undefined);
    await reached;
    if (transition === 'holdCycle') {
      f.hold();
      f.unhold();
    } else {
      f[transition]();
    }
    gate.release.resolve();
    await Promise.all([firstResult, second]);
    assert.deepEqual(f.dispatched, ['First']);
  });
}

test('a 503 without a write allows another explicit save immediately', async t => {
  const f = await fixture(t);
  f.rejectPatchOnce();
  await assert.rejects(f.update(rename('Never Applied')), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.remoteName(), 'Original');
  f.switchAwayAndBack();
  assert.deepEqual(await f.update(rename('Next')), { ok: true });
  assert.deepEqual(await f.get(), { name: 'Next', avatarUrl: null });
  assert.equal(f.remoteName(), 'Next');
  assert.deepEqual(f.calls, ['PATCH', 'PATCH']);
});

test('a successful authoritative read accepts the old value after a 503', async t => {
  const f = await fixture(t);
  f.rejectPatchOnce();
  await assert.rejects(f.update(rename('Never Applied')), { code: 'RESULT_UNKNOWN' });
  assert.deepEqual(await f.get(), { name: 'Original', avatarUrl: null });
  assert.deepEqual(await f.get(), { name: 'Original', avatarUrl: null });
  assert.deepEqual(await f.update(rename('Next')), { ok: true });
  assert.equal(f.remoteName(), 'Next');
  assert.deepEqual(f.calls, ['PATCH', 'GET', 'PATCH']);
});

test('an explicit save equal to the cached nickname still writes after an unverifiable receipt', async t => {
  const f = await fixture(t);
  f.incompleteReceipt(true);
  await assert.rejects(f.update(rename('Second')), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.remoteName(), 'Second');

  f.unavailableReadback(true);
  assert.deepEqual(await f.get(), { name: 'Original', avatarUrl: null });
  f.incompleteReceipt(false);
  assert.deepEqual(await f.update(rename('Original')), { ok: true });
  assert.equal(f.remoteName(), 'Original');
  assert.deepEqual(await f.get(), { name: 'Original', avatarUrl: null });
  assert.deepEqual(f.calls, ['PATCH', 'GET', 'PATCH']);
  assert.deepEqual(f.dispatched, ['Second', 'Original']);
});

for (const stage of ['POST', 'PUT', 'PATCH'] as const) {
  test(`cancelling a stalled ${stage} body ends the transfer and releases the save queue`, async t => {
    const f = await fixture(t);
    const transfer = f.stallResponse(stage);
    const cancelled = new AbortController();
    const avatar = setAvatar(await png());
    const input = stage === 'PATCH' ? rename('Updated') : {
      ...avatar, avatar: { ...avatar.avatar, data: Buffer.from(avatar.avatar.data).toString('base64') },
    };
    const first = f.updateWithSignal(input, cancelled.signal).catch(error => error);
    await transfer.headers.promise;
    const arrived = f.expectIngress('Next');
    const next = f.update(rename('Next')).catch(error => error);
    await arrived;
    cancelled.abort();
    const watchdog = AbortSignal.timeout(2_000);
    const deadline = new Promise<never>((_, reject) => {
      watchdog.addEventListener('abort', () => reject(watchdog.reason), { once: true });
    });
    const [firstResult, nextResult] = await Promise.race([Promise.all([first, next, transfer.closed.promise]), deadline]);
    if (stage === 'POST') assert.equal(firstResult.name, 'AbortError');
    else assert.match(firstResult.message, /RESULT_UNKNOWN/);
    assert.deepEqual(nextResult, { ok: true });
    assert.deepEqual(f.calls, stage === 'PUT' ? ['POST', 'PUT', 'PATCH']
      : stage === 'POST' ? ['POST', 'PATCH'] : ['PATCH', 'PATCH']);
  });
}

test('readback after a disconnected PATCH reports the current server value', async t => {
  const f = await fixture(t);
  const late = f.disconnectPatchBeforeCommit();
  await assert.rejects(f.update(rename('Second')), { code: 'RESULT_UNKNOWN' });
  await late.reached.promise;
  assert.deepEqual(await f.get(), { name: 'Original', avatarUrl: null });
  assert.equal(f.remoteName(), 'Original');
  late.release.resolve();
  await late.committed.promise;
  assert.deepEqual(await f.update(rename('Third')), { ok: true });
  assert.equal(f.remoteName(), 'Third');
  assert.deepEqual(f.calls, ['PATCH', 'GET', 'PATCH']);
});

for (const firstReply of ['profile', 'auth'] as const) {
  test(`the later-dispatched auth GET wins when the ${firstReply} GET replies first`, async t => {
    const f = await fixture(t);
    f.rejectPatchOnce();
    await assert.rejects(f.update(rename('Unknown')), { code: 'RESULT_UNKNOWN' });

    const old = f.pauseReadback();
    const pending = f.get();
    await old.reached.promise;
    f.setRemoteName('Fresh');
    const fresh = f.pauseReadback();
    const refresh = f.refreshProjection();
    await fresh.reached.promise;
    if (firstReply === 'profile') {
      old.release.resolve();
      assert.deepEqual(await pending, { name: 'Original', avatarUrl: null });
      fresh.release.resolve();
      await refresh;
    } else {
      fresh.release.resolve();
      await refresh;
      old.release.resolve();
      assert.deepEqual(await pending, { name: 'Fresh', avatarUrl: null });
    }
    assert.deepEqual(f.projectedNames, firstReply === 'profile' ? ['Original', 'Fresh'] : ['Fresh']);

    assert.deepEqual(await f.update(rename('Original')), { ok: true });
    assert.deepEqual(f.dispatched, ['Unknown', 'Original']);
    assert.deepEqual(f.calls, ['PATCH', 'GET', 'GET', 'PATCH']);
    assert.equal(f.remoteName(), 'Original');
  });
}

test('a save receipt settles each field against the latest overlapping read', () => {
  const baseline = { name: 'Original', avatar: null };
  const receipt = { name: 'Saved', avatar: 'https://avatar.invalid/other-device.png' };
  const cases = [
    [undefined, receipt, true],
    [baseline, receipt, false],
    [receipt, receipt, true],
    [{ name: 'Other', avatar: null }, { name: 'Other', avatar: receipt.avatar }, false],
    [{ name: 'Other', avatar: receipt.avatar }, { name: 'Other', avatar: receipt.avatar }, true],
    [{ name: 'Saved', avatar: null }, receipt, false],
    [{ name: 'Original', avatar: 'https://avatar.invalid/third.png' },
      { name: 'Saved', avatar: 'https://avatar.invalid/third.png' }, false],
  ] as const;
  for (const [latest, profile, confirmed] of cases) {
    assert.deepEqual(settleSavedProfile({ baseline, receipt }, latest), { profile, confirmed });
  }
  assert.deepEqual(settleSavedProfile({ baseline: receipt, receipt }, baseline), { profile: baseline, confirmed: true });
});

type MatrixStep = 'patch' | 'commit' | 'receipt' | 'dispatch0' | 'arrive0' | 'dispatch1' | 'arrive1';
type MatrixCase = { order: MatrixStep[]; reads: string[] };

function* interleave(chains: MatrixStep[][]): Generator<MatrixStep[]> {
  if (chains.every(chain => chain.length === 0)) {
    yield [];
    return;
  }
  for (const [index, [head, ...rest]] of chains.entries()) {
    if (!head) continue;
    for (const tail of interleave(chains.map((chain, other) => other === index ? rest : chain))) yield [head, ...tail];
  }
}

function matrixCases(): MatrixCase[] {
  const names = ['Original', 'Saved', 'Other'];
  const cases: MatrixCase[] = [];
  for (const gets of [0, 1, 2]) {
    const chains: MatrixStep[][] = [['patch', 'commit', 'receipt']];
    if (gets > 0) chains.push(['dispatch0', 'arrive0']);
    if (gets > 1) chains.push(['dispatch1', 'arrive1']);
    for (const order of interleave(chains)) {
      if (gets > 1 && order.indexOf('dispatch1') < order.indexOf('dispatch0')) continue;
      const reads = gets === 0 ? [[]] : gets === 1 ? names.map(name => [name]) : names.flatMap(a => names.map(b => [a, b]));
      for (const read of reads) cases.push({ order, reads: read });
    }
  }
  return cases;
}

function expectedSettlement({ order, reads }: MatrixCase) {
  const at = (step: MatrixStep) => order.indexOf(step);
  const gets = reads.map((name, k) => ({
    name, email: `get${k}@example.invalid`,
    sent: at(`dispatch${k}` as MatrixStep), seen: at(`arrive${k}` as MatrixStep),
  }));
  const newest = (list: typeof gets) => list.reduce<(typeof gets)[number] | undefined>(
    (best, get) => best && best.sent > get.sent ? best : get, undefined);
  const baseline = newest(gets.filter(get => get.seen < at('patch')))?.name ?? 'Original';
  const afterReceipt = newest(gets.filter(get => get.sent > at('receipt')));
  const overlapping = newest(gets.filter(get => get.sent > at('patch') && get.sent < at('receipt')));
  const email = newest(gets)?.email ?? null;
  if (afterReceipt) return { name: afterReceipt.name, unconfirmed: false, email };
  if (!overlapping) return { name: 'Saved', unconfirmed: false, email };
  const stale = overlapping.name === baseline && baseline !== 'Saved';
  return { name: stale ? 'Saved' : overlapping.name, unconfirmed: stale, email };
}

async function runMatrixCase({ order, reads }: MatrixCase) {
  const owner = { dataOwnerId: 'profile-a', ownerGeneration: 1, canEnterApp: true };
  let profile = { id: owner.dataOwnerId, name: 'Original', avatar: null as string | null };
  let email: string | null = null;
  let remoteName = profile.name;
  const patches: string[] = [];
  let readbacks = 0;
  const gates = {
    sent: Promise.withResolvers<void>(), commit: Promise.withResolvers<void>(),
    committed: Promise.withResolvers<void>(), reply: Promise.withResolvers<void>(),
  };
  let gated = true;
  const service = createHostProfile({
    account: () => ({ ...profile, authEpoch: 1, token: 'synthetic-matrix', authBaseUrl: 'http://matrix.invalid' }),
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 0, assertWritable() {},
    async fetch(_url: string, init: RequestInit, beforeDispatch: () => void) {
      beforeDispatch();
      if (init.method === 'GET') {
        readbacks++;
        return new Response('{}', { status: 503 });
      }
      const { displayName } = JSON.parse(String(init.body));
      patches.push(displayName);
      const pause = gated;
      gated = false;
      if (pause) {
        gates.sent.resolve();
        await gates.commit.promise;
      }
      remoteName = displayName ?? remoteName;
      const receipt = { id: owner.dataOwnerId, kind: 'personal', role: 'owner', email: null, orgId: null, orgName: null,
        displayName: remoteName, avatarUrl: null };
      if (pause) {
        gates.committed.resolve();
        await gates.reply.promise;
      }
      return new Response(JSON.stringify({ membership: receipt }), { headers: { 'content-type': 'application/json' } });
    },
    applyProfile(value) { profile = value; },
    invalidateAccount() {},
  });
  const ctx = { owner, signal: new AbortController().signal, caller: 'local' as const };
  const save = (name: string) => service.bindings['profile:update']([rename(name)], ctx);
  const sequences: number[] = [];
  let write: Promise<unknown> | undefined;
  for (const step of order) {
    if (step === 'patch') {
      write = save('Saved');
      await gates.sent.promise;
    } else if (step === 'commit') {
      gates.commit.resolve();
      await gates.committed.promise;
    } else if (step === 'receipt') {
      gates.reply.resolve();
      assert.deepEqual(await write, { ok: true });
    } else {
      const k = Number(step.at(-1));
      if (step.startsWith('dispatch')) {
        sequences[k] = service.dispatchProjection();
      } else {
        service.adoptProjection({ id: owner.dataOwnerId, name: reads[k]!, avatar: null }, sequences[k]!, adopted => {
          email = `get${k}@example.invalid`;
          if (adopted) profile = { id: owner.dataOwnerId, ...adopted };
        }, 'auth');
      }
    }
  }
  const shown = profile.name;
  await service.readAccount(ctx);
  const unconfirmed = readbacks === 1;
  assert.equal(profile.name, shown);
  assert.deepEqual(await save(shown), { ok: true });
  const saved = { patches: [...patches], remoteName, name: profile.name };
  await service.readAccount(ctx);
  return { name: shown, unconfirmed, email, saved, readbacksAfterSave: readbacks - Number(unconfirmed) };
}

test('every interleaving of a save with up to two auth reads settles to the latest-dispatch rule', async () => {
  const cases = matrixCases();
  assert.equal(cases.length, 1 + 10 * 3 + 105 * 9);
  const key = ({ order, reads }: MatrixCase) => order.join(',') + '|' + reads.join(',');
  const keys = new Set(cases.map(key));
  const reviewed: [MatrixCase, { name: string; unconfirmed: boolean }][] = [
    [{ order: ['patch', 'dispatch0', 'arrive0', 'commit', 'receipt'], reads: ['Original'] }, { name: 'Saved', unconfirmed: true }],
    [{ order: ['patch', 'dispatch0', 'commit', 'receipt', 'arrive0'], reads: ['Original'] }, { name: 'Saved', unconfirmed: true }],
    [{ order: ['patch', 'commit', 'dispatch0', 'arrive0', 'receipt'], reads: ['Other'] }, { name: 'Other', unconfirmed: false }],
    [{ order: ['patch', 'commit', 'dispatch0', 'receipt', 'arrive0'], reads: ['Other'] }, { name: 'Other', unconfirmed: false }],
    [{ order: ['patch', 'dispatch0', 'arrive0', 'commit', 'dispatch1', 'receipt', 'arrive1'], reads: ['Other', 'Saved'] },
      { name: 'Saved', unconfirmed: false }],
    [{ order: ['patch', 'commit', 'dispatch0', 'arrive0', 'receipt'], reads: ['Original'] }, { name: 'Saved', unconfirmed: true }],
  ];
  for (const [probe, outcome] of reviewed) {
    assert.ok(keys.has(key(probe)), key(probe));
    const { name, unconfirmed } = expectedSettlement(probe);
    assert.deepEqual({ name, unconfirmed }, outcome, key(probe));
  }
  for (const scenario of cases) {
    const expected = expectedSettlement(scenario);
    const actual = await runMatrixCase(scenario);
    assert.deepEqual({ name: actual.name, unconfirmed: actual.unconfirmed, email: actual.email }, expected, key(scenario));
    assert.deepEqual(actual.saved, { patches: ['Saved', expected.name], remoteName: expected.name, name: expected.name },
      key(scenario));
    assert.equal(actual.readbacksAfterSave, 0, key(scenario));
  }
});

test('an auth GET dispatched during an unknown PATCH cannot clear its readback requirement', async t => {
  const f = await fixture(t);
  f.incompleteReceipt(true);
  const patchGate = f.pausePatchReply('Committed');
  const write = assert.rejects(f.update(rename('Committed')), { code: 'RESULT_UNKNOWN' });
  await patchGate.reached.promise;
  const authGate = f.pauseReadback();
  const refresh = f.refreshProjection();
  await authGate.reached.promise;
  patchGate.release.resolve();
  await write;
  authGate.release.resolve();
  await refresh;
  f.incompleteReceipt(false);
  assert.deepEqual(await f.update(rename('Committed')), { ok: true });
  assert.deepEqual(f.calls, ['PATCH', 'GET', 'PATCH']);
});

test('auth refresh after an unknown PATCH settles readback while an explicit save still writes', async t => {
  const f = await fixture(t);
  f.rejectPatchOnce();
  await assert.rejects(f.update(rename('Unknown')), { code: 'RESULT_UNKNOWN' });
  f.setRemoteName('Fresh');
  await f.refreshProjection();
  assert.deepEqual(await f.get(), { name: 'Fresh', avatarUrl: null });
  assert.deepEqual(f.calls, ['PATCH', 'GET']);
  assert.deepEqual(await f.update(rename('Fresh')), { ok: true });
  assert.deepEqual(f.dispatched, ['Unknown', 'Fresh']);
  assert.deepEqual(f.calls, ['PATCH', 'GET', 'PATCH']);
});

for (const email of ['account@example.invalid', null]) {
  test(`authoritative readback falls back to ${email ? 'email' : 'Cindy'} when display name is empty`, async t => {
    const f = await fixture(t);
    f.incompleteReceipt(true);
    await assert.rejects(f.update(rename('Second')), { code: 'RESULT_UNKNOWN' });
    f.setRemoteName('', email);
    assert.deepEqual(await f.get(), { name: email ?? 'Cindy', avatarUrl: null });
    assert.deepEqual(f.calls, ['PATCH', 'GET']);
  });
}
