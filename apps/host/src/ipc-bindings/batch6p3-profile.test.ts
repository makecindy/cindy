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
  let projectionWrites = 0;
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
    if (method === 'PATCH' && url === '/api/me/profile') {
      const patch = JSON.parse(body.toString());
      res.end(JSON.stringify({ membership: {
        id: 'profile-a', kind: 'personal', role: 'owner', email: null,
        orgId: null, orgName: null, displayName: patch.displayName ?? profile.name,
        avatarUrl: 'avatarUrl' in patch ? patch.avatarUrl : profile.avatar,
      } }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  const upstream = await listen(t, gateway);
  const gate = () => {
    if (held) throwIpcError('PRECONDITION_FAILED', 'Fixture profile is held');
  };
  const ctx = testAssemblyContext({
    assertWritable: gate,
    profile: {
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
        return fetch(url, init);
      },
      applyMembership(value: { displayName: string; avatarUrl?: string | null }) {
        projectionWrites++;
        profile = { ...profile, name: value.displayName, avatar: value.avatarUrl ?? null };
      },
      invalidateAccount() { authEpoch++; },
    },
  });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, ctx).profile;
  const route = createHostIpcRoute({
    instanceId,
    entries: [...HOST_IPC_FAMILIES.profile, findHostIpcEntry('profile:get-state')!],
    bindings: { ...bindings, 'profile:get-state': ownerLocationIpcBindings({
      ownerLocations: { profileDir: ctx.profileDir, homeDir: ctx.profileDir, appDataDir: ctx.profileDir,
        getAccountUser: () => profile },
    })['profile:get-state'] },
    readOwnerStamp: () => owner,
    assertWritable: gate,
    captureReplyScope: createHostReplyScopes(ctx),
  });
  const host = createHostServer({
    instanceId, token, probe: () => ({}), webAuth: createWebAuth(), events: createEventHub(),
    readSessionOwnerStamp: () => owner,
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const result = await route.handle(request);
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
    get: () => proxy.invoke(findHostIpcEntry('profile:get-state')!, []),
    post, url, calls, puts, status: () => status, writes: () => projectionWrites,
    hold() { held = true; holdGeneration++; },
    unhold() { held = false; holdGeneration++; },
    switchAwayAndBack() {
      owner = { ...owner, ownerGeneration: owner.ownerGeneration + 2 };
    },
    revoke() { authEpoch++; },
    pauseBeforePut: () => beforePut = pause(),
    pauseDuringPut: () => duringPut = pause(),
    pauseAfterRoute: () => afterRoute = pause(),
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
