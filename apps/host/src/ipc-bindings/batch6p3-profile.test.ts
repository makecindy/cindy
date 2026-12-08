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
import { createHostProfile } from './profile.js';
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
  assert.deepEqual(f.calls, ['POST', 'PUT', 'PATCH']);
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
  assert.deepEqual(f.dispatched, ['First', 'Second']);
  assert.deepEqual(await f.update(rename('First')), { ok: true });
  assert.equal(f.remoteName(), 'First');
  assert.deepEqual(await f.get(), { name: 'First', avatarUrl: null });
  assert.deepEqual(f.dispatched, ['First', 'Second', 'First']);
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

async function overlapSave(t: TestContext, firstReply: 'auth' | 'profile', pauseSave: 'commit' | 'reply',
  editElsewhere: (f: Awaited<ReturnType<typeof fixture>>) => void) {
  const f = await fixture(t);
  const save = pauseSave === 'commit' ? f.pausePatchCommit() : f.pausePatchReply('Saved');
  const write = f.update(rename('Saved'));
  void write.catch(() => undefined);
  await save.reached.promise;
  editElsewhere(f);
  const snapshot = f.pauseReadback();
  const refresh = f.refreshProjection();
  void refresh.catch(() => undefined);
  await snapshot.reached.promise;
  if (firstReply === 'auth') {
    snapshot.release.resolve();
    await refresh;
  }
  save.release.resolve();
  assert.deepEqual(await write, { ok: true });
  snapshot.release.resolve();
  await refresh;
  return f;
}

for (const firstReply of ['auth', 'profile'] as const) {
  test(`a confirmed save survives a stale overlapping auth GET when the ${firstReply} reply arrives first`, async t => {
    const email = 'refreshed@example.invalid';
    const f = await overlapSave(t, firstReply, 'commit', f => f.setRemoteName('Original', email));
    assert.deepEqual(await f.get(), { name: 'Saved', avatarUrl: null });
    assert.equal(f.projectedEmail(), email);
    assert.deepEqual(await f.update(rename('Original')), { ok: true });
    assert.equal(f.remoteName(), 'Original');
    assert.deepEqual(f.dispatched, ['Saved', 'Original']);

    f.setRemoteName('Fresh');
    await f.refreshProjection();
    assert.deepEqual(await f.get(), { name: 'Fresh', avatarUrl: null });
    assert.deepEqual(f.calls, ['PATCH', 'GET', 'PATCH', 'GET']);
  });

  test(`an edit from another device after the save commits stays visible when the ${firstReply} reply arrives first`, async t => {
    const f = await overlapSave(t, firstReply, 'reply', f => f.setRemoteName('Other device', 'new@example.invalid'));
    assert.equal(f.projectedEmail(), 'new@example.invalid');
    assert.deepEqual(await f.get(), { name: 'Other device', avatarUrl: null });
    assert.deepEqual(await f.update(rename('Saved')), { ok: true });
    assert.equal(f.remoteName(), 'Saved');
    assert.deepEqual(f.dispatched, ['Saved', 'Saved']);
    assert.deepEqual(f.calls, ['PATCH', 'GET', 'PATCH']);
  });

  test(`a read that cannot be ordered against the save forces the next explicit save when the ${firstReply} reply arrives first`, async t => {
    const f = await overlapSave(t, firstReply, 'commit', f => f.setRemoteName('Other device'));
    assert.equal(f.remoteName(), 'Saved');
    assert.deepEqual(await f.get(), { name: 'Other device', avatarUrl: null });
    assert.deepEqual(await f.update(rename('Other device')), { ok: true });
    assert.equal(f.remoteName(), 'Other device');
    assert.deepEqual(await f.update(rename('Other device')), { ok: true });
    assert.deepEqual(f.dispatched, ['Saved', 'Other device']);
    assert.deepEqual(f.calls, ['PATCH', 'GET', 'PATCH']);
  });

  test(`a read before the save commits keeps the saved name and another device avatar when the ${firstReply} reply arrives first`, async t => {
    const avatar = 'https://avatar.invalid/other-device.png';
    const f = await overlapSave(t, firstReply, 'commit', f => f.setRemoteAvatar(avatar));
    assert.deepEqual(await f.get(), { name: 'Saved', avatarUrl: avatar });
    assert.deepEqual(await f.update(rename('Saved')), { ok: true });
    assert.deepEqual(f.dispatched, ['Saved']);
    assert.deepEqual(f.calls, ['PATCH', 'GET']);
  });
}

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

test('auth refresh after an unknown PATCH enables same-value saves without a PATCH', async t => {
  const f = await fixture(t);
  f.rejectPatchOnce();
  await assert.rejects(f.update(rename('Unknown')), { code: 'RESULT_UNKNOWN' });
  f.setRemoteName('Fresh');
  await f.refreshProjection();
  assert.deepEqual(await f.get(), { name: 'Fresh', avatarUrl: null });
  assert.deepEqual(await f.update(rename('Fresh')), { ok: true });
  assert.deepEqual(f.calls, ['PATCH', 'GET']);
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
