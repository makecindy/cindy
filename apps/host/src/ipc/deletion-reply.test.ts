import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { serializeAuthSessionRecord, type AuthMembership, type AuthRegion } from '@cindy/auth-client';
import { hostIpcFingerprint, hostIpcPath, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, onAppSessionCommitted, setAppSessionCommitBoundaryHook } from '../../../desktop/src/main/appSessionState.js';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../desktop/src/main/authAccountVaultCore.js';
import { AUTH_SESSION_KEY, LEGACY_REFRESH_TOKEN_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.js';
import { DOCUMENT_LIFETIME_CONTROL, DOCUMENT_LIFETIME_MS } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createAccountDeletionCommit } from '../agent/wave4/accountDeletionCommit.js';
import type { DocumentRegistration } from '../assembly/request-document.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { addHostIpcReplyCheck } from '../ipc-reply-checks.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createAccountLeaveGuard } from '../../../desktop/src/main/device-link/accountLeaveCore.js';
import { createHostServer } from '../server.mjs';
import { createDeletionReplyOwner, getHostDocumentLifetime } from './document-lifetime.ts';

type DeletionTransport = { connected(): boolean; next(): boolean; excludeSelf(): void };
type RouteHandleRequest = {
  readonly channel: string; readonly caller: string | null; readonly headers: IncomingMessage['headers'];
  readonly body: unknown; readonly signal: AbortSignal; readonly trustedNativeClient?: boolean;
  readonly documentStream?: unknown; readonly deletionTransport?: DeletionTransport;
  readonly assertCallerAuthorized?: () => void; readonly platformClient?: unknown;
  readonly onReplyFinished?: (release: () => void) => void; readonly ownerRuntimeIsCurrent?: () => boolean;
};
type ReplyBody = { readonly ok?: unknown; readonly result?: unknown; readonly error?: unknown; readonly code?: unknown; readonly message?: unknown; readonly toJSON?: () => unknown };
type HttpReply = { readonly status: number; readonly body: ReplyBody };
type DeletionRouteReply = HttpReply & { prepareReply(): Promise<() => HttpReply>; consumeReply(): boolean };
type FixtureState = {
  held: boolean; hold: number; live: boolean; detached: boolean; confirms: number; finished: number; realm: AuthRegion;
  boundary: boolean; changed: boolean; revoked: boolean; invalidated: boolean; independent: boolean; substitute: boolean;
  settled?: boolean; excluded?: boolean; excludedAtDrain?: boolean; serialized?: boolean; first?: boolean; second?: boolean;
  ctx?: HostIpcHandlerContext; reply?: DeletionRouteReply; navigation?: HttpReply; responseClosed?: Promise<unknown[]>;
  drain?: () => Promise<void>; respond?: () => void; wait?: (ctx: HostIpcHandlerContext) => unknown;
  before?: (ctx: HostIpcHandlerContext, input: unknown) => unknown; after?: (ctx: HostIpcHandlerContext, result: unknown) => Promise<void> | void;
  prepare?: () => Promise<void>; serializing?: () => void;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const parseReplyBody = (value: unknown): ReplyBody => { assert.ok(isObject(value)); return value; };
const isDeletionRouteReply = (value: unknown): value is DeletionRouteReply =>
  isObject(value) && typeof value.prepareReply === 'function' && typeof value.consumeReply === 'function';
const resultSuccess = (body: ReplyBody): unknown => (isObject(body.result) ? body.result.success : undefined);
function requireValue<T>(value: T | null | undefined): T { assert.ok(value !== null && value !== undefined); return value; }
function assertThrowsCall(fn: (() => void) | undefined) { assert.throws(requireValue(fn)); }
function readSlowFsTrace(): { readonly seed: number; readonly first: readonly number[] } | undefined {
  const value: unknown = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
  if (!isObject(value) || typeof value.seed !== 'number' || !Array.isArray(value.first)) return undefined;
  return { seed: value.seed, first: value.first.filter((ms): ms is number => typeof ms === 'number') };
}

const challenge: HostIpcEntry = { channel: 'auth:account-deletion:request-challenge', sender: 'trusted-app-renderer', contractVersion: 1,
  audience: ['local'], access: 'write', nativeOnly: true, documentScope: 'connection', params: [], result: { type: 'json' } };
const confirm: HostIpcEntry = { ...challenge, channel: 'auth:account-deletion:confirm', params: [{ type: 'json' }] };

function temporaryCodec() {
  const aes = randomBytes(32);
  return {
    encrypt(value: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', aes, iv);
      return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64');
    },
    decrypt(value: string) {
      const bytes = Buffer.from(value, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', aes, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString();
    },
  };
}

const expiresAt = '2099-01-01T00:00:00.000Z';
const pending = { status: 'pending', requestedAt: '2026-01-01T00:00:00.000Z', deleteAfter: expiresAt };
const serverRoot = 'https://auth.example.invalid';

async function fixture(t: TestContext, enabled = true, shared = false) {
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'deletion-')));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  const state: FixtureState = { held: false, hold: 0, live: true, detached: false, confirms: 0, finished: 0, realm: 'cn',
    boundary: false, changed: false, revoked: false, invalidated: false, independent: false, substitute: false };
  let cleanup: (() => void) | undefined;
  t.after(async () => {
    setAppSessionCommitBoundaryHook(null);
    cleanup?.();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });
  const file = path.join(profile, 'cindy-A.db');
  const db = new Database(file);
  db.pragma('user_version = 7');
  db.close();
  const occupancy = await admitHostProfile(profile, fileURLToPath(new URL('../../../desktop/drizzle/', import.meta.url)), {
    target: profile, importSource, assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(root) {
      return { profile: root, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  cleanup = occupancy.release;
  const real = requireValue(occupancy.admission);
  let lease = real;
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: 'A' });
  const codec = temporaryCodec();
  const store = await createCredentialStore({ userDataDir: profile, codec });
  await fs.promises.writeFile(path.join(tmp, 'endpoint.json'), JSON.stringify({ authApiBaseUrl: serverRoot }));
  const membership: AuthMembership = {
    id: 'A', passportId: 'passport-A', kind: 'personal', role: 'owner', displayName: 'A', email: null, orgId: null, orgName: null,
  };
  const vault = emptyAuthAccountVault();
  const pair = { membership, accessToken: randomUUID(), refreshToken: randomUUID() };
  writePassportSessionToVaultCore(vault, {
    realm: 'cn', passportId: 'passport-A', accountRefreshToken: randomUUID(), memberships: [membership],
  });
  writeResourceSessionToVault(vault, pair, 'cn', 'passport-A', { markActive: true });
  writeAuthAccountVaultToStore(store, vault);
  store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('cn', pair.refreshToken));
  store.write(LEGACY_REFRESH_TOKEN_KEY, randomUUID());

  const owner = () => {
    const { dataOwnerId: id, ownerGeneration: epoch } = getActiveDataOwnerPushStamp();
    return { id, epoch, realm: state.realm, passportId: id && 'passport-' + id };
  };
  const hold = () => { state.held = true; ++state.hold; };
  const stamp = getActiveDataOwnerPushStamp();
  const initialOwnerId = requireValue(stamp.dataOwnerId);
  const registrations = new Map<string, DocumentRegistration>();
  const token = randomUUID();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const confirmations = createHostConfirmations({
    current: () => getActiveDataOwnerPushStamp().dataOwnerId === 'A',
    onRegistered(registration) { registrations.set(registration.document, registration); },
  });
  const api = createDeletionReplyOwner({
    configDir: tmp, profileDir: profile, buildRegion: 'cn', admission: () => lease, nativeInstance: 'host', deviceId: () => 'device',
    registeredDocument: ctx => (ctx.callerDocument ? registrations.get(ctx.callerDocument) ?? null : null), owner,
    profileHoldGeneration: () => state.hold, assertWritable() { assert.ok(!state.held); },
    accessToken: () => state.detached ? '' : pair.accessToken, withRefreshFlight: (_, renew) => renew(), logWarn() {}, store,
    suspend() {
      return {
        async drain(check) { await state.drain?.(); check(); },
        detach() { state.detached = true; return undefined; },
        restore() { state.detached = false; return undefined; },
      };
    },
    async authFetch(url) {
      const { origin, pathname } = new URL(url);
      assert.equal(origin, serverRoot);
      if (pathname.endsWith('/challenge')) return { ok: true, status: 200, json: async () => ({
        challengeId: randomUUID(), receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt,
      }) };
      assert.ok(pathname.endsWith('/deletion/confirm'));
      state.confirms++;
      state.respond?.();
      return { ok: true, status: 200, json: async () => pending };
    },
  }, createAccountDeletionCommit);
  let offset = 0;
  const deps: Parameters<typeof createHostIpcRoute>[0] = {
    instanceId: 'host', entries: [challenge, confirm], readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => state.boundary, deletionReplies: enabled, now: () => Date.now() + offset,
    assertWritable() { assert.ok(!state.held); }, captureReplyScope: () => () => !state.changed,
    bindings: {
      [challenge.channel](_, ctx) { return state.wait ? state.wait(ctx) : api.requestChallenge(ctx); },
      async [confirm.channel]([input], ctx) {
        state.ctx = ctx;
        requireValue(ctx.onReplyFinished)(() => { state.finished++; });
        requireValue(ctx.registerReplyCheck)(() => !state.revoked);
        requireValue(ctx.checkBeforeReply)(async () => () => { if (state.invalidated) throw Error('Invalidated'); });
        addHostIpcReplyCheck(ctx, () => !state.independent);
        if (state.before) return state.before(ctx, input);
        const result = await api.confirm(ctx, input);
        state.settled = true;
        await state.after?.(ctx, result);
        if (state.substitute) { assert.ok(isObject(result)); return { ...result }; }
        return result;
      },
    },
  };
  const route = createHostIpcRoute(deps);
  type ControllerSender = Parameters<typeof confirmations.connect>[1];
  type DocumentDeliver = Parameters<ReturnType<typeof confirmations.connect>['registerDocument']>[2];
  const leave = createAccountLeaveGuard(() => JSON.stringify(getActiveDataOwnerPushStamp()), () => shared);
  const server = createHostServer({
    authorizeLogout: (body: unknown, source?: AbortSignal) => leave.start('logout', body, source),
    authAccounts: {
      list: (body: Parameters<typeof leave.preview>[0], source?: AbortSignal) =>
        body.leaveAction ? leave.preview(body, source) : { accounts: [], mutationAllowed: true },
    },
    token, instanceId: 'host', events: createEventHub(), nativeWindowPublicKey: publicKey,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerReady: () => !!getActiveDataOwnerPushStamp().dataOwnerId,
    ipcRoute: { ...route, async handle(request: RouteHandleRequest) {
      if (request.channel === confirm.channel && request.deletionTransport) {
        const exclude = request.deletionTransport.excludeSelf;
        request.deletionTransport.excludeSelf = () => { exclude(); state.excluded = true; };
      }
      const routed: unknown = await route.handle(request);
      if (request.channel === confirm.channel && isDeletionRouteReply(routed)) {
        state.reply = routed;
        await state.prepare?.();
        const prepare = routed.prepareReply;
        return { ...routed, async prepareReply() {
          const finalize = await prepare();
          return () => {
            const result = finalize();
            const serializing = state.serializing;
            if (result.body.ok && serializing) {
              return { ...result, body: { ...result.body, toJSON() { serializing(); return result.body; } } };
            }
            return result;
          };
        } };
      }
      return routed;
    } },
    connectController(caller: string, send: ControllerSender) {
      const disconnect = confirmations.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(id: string, deliver: DocumentDeliver) { return disconnect.registerDocument(id, stamp, deliver); },
      });
    },
    logout() { commitVolatileAppSession('signed-out'); return {}; },
  });
  const peers = new Map<string, ServerResponse>();
  server.prependListener('request', (req: IncomingMessage, res: ServerResponse) => {
    if (req.url === hostIpcPath(confirm.channel)) state.responseClosed = once(res, 'close');
    const connectionId = req.headers['x-cindy-model-connection'];
    if (req.url?.startsWith('/events') && typeof connectionId === 'string') peers.set(connectionId, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err?: Error) => (err ? reject(err) : resolve())));
    confirmations.close();
    api.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function open() {
    const id = randomUUID();
    const headers: Record<string, string> = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': id,
      'x-cindy-host-owner': initialOwnerId, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration) };
    const stream = await fetch(base + '/events?protocol=2&confirmations=1', { headers });
    assert.equal(stream.status, 200);
    const proof = requireValue(stream.headers.get('x-cindy-window-challenge'));
    const reader = requireValue(stream.body).getReader();
    assert.equal((await reader.read()).done, false);
    const born = Date.now();
    const time = born.toString(16).padStart(12, '0');
    const document = time.slice(0, 8) + '-' + time.slice(8) + '-7' + randomUUID().slice(15);
    const message = ['cindy-window-open', 1, 2, 'host', id, proof, 1, document, born, initialOwnerId, stamp.ownerGeneration, 'main'];
    let ticket: string | undefined;
    async function post(entry: HostIpcEntry | null, args: readonly unknown[] = [],
      extra: Record<string, unknown> = {}, overrides: Record<string, string> = {}, signal?: AbortSignal): Promise<HttpReply> {
      const r = await fetch(base + hostIpcPath(entry?.channel ?? DOCUMENT_LIFETIME_CONTROL), { method: 'POST', signal,
        headers: { ...headers, 'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': entry ? hostIpcFingerprint(entry) : '',
          'content-type': 'application/json', ...overrides }, body: JSON.stringify({ owner: stamp, args, documentTicket: ticket, ...extra }) });
      return { status: r.status, body: parseReplyBody(await r.json()) };
    }
    const opened = await post(null, [], { operation: 'open', born, windowBinding: {
      version: 1, streamId: id, connectionGeneration: 1, documentId: document, ownerStamp: stamp, windowRole: 'main',
      proof: sign(null, Buffer.from(JSON.stringify(message)), privateKey).toString('base64url'),
    } });
    assert.equal(opened.status, 200);
    assert.ok(typeof opened.body.result === 'string');
    ticket = opened.body.result;
    return { post, id, ticket, document, headers,
      auth: (route: string, body: object) => fetch(base + route, {
        method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': document }, body: JSON.stringify(body),
      }),
      retire: () => post(null, [], { operation: 'retire', ticket }),
      async disconnect() {
        const closed = once(requireValue(peers.get(id)), 'close');
        await reader.cancel();
        await closed;
      } };
  }
  const page = await open();
  const issued = await page.post(challenge);
  assert.equal(issued.status, 200, JSON.stringify(issued));
  assert.ok(isObject(issued.body.result) && isObject(issued.body.result.value) && typeof issued.body.result.value.challengeId === 'string');
  const args = [{ challengeId: issued.body.result.value.challengeId, code: '123456' }] as const;
  return { state, api, args, page, hold, open, store, server, route,
    async logout() {
      const result = await fetch(base + '/api/auth/logout', { method: 'POST', headers: page.headers, body: '{}' });
      assert.equal(result.status, 200);
    },
    invoke: (extra?: Record<string, unknown>, headers?: Record<string, string>, signal?: AbortSignal) => page.post(confirm, args, extra, headers, signal),
    expire() { offset += DOCUMENT_LIFETIME_MS + 1; },
    replaceLease() { lease = { ...real }; },
    switchInstance() { deps.instanceId = 'other'; } };
}

for (const route of ['/api/auth/logout', '/logout']) {
  test('shared execution approval requires the issuing live account window on ' + route, async t => {
    const { page, open } = await fixture(t, true, true);
    const list = '/api/auth/accounts/list';
    const preview = await page.auth(list, { leaveAction: 'logout' });
    assert.equal(preview.status, 200);
    const value: unknown = await preview.json();
    assert.ok(isObject(value) && value.hasSharedExecution === true && typeof value.sharedExecutionReceipt === 'string');
    const proof = { sharedExecutionConfirmed: true, sharedExecutionReceipt: value.sharedExecutionReceipt };
    assert.deepEqual(await (await page.auth(list, {})).json(), { accounts: [], mutationAllowed: true });
    const other = await open();
    assert.equal((await other.auth(route, proof)).status, 409);
    assert.equal((await page.auth(route, proof)).status, 200);
    assert.equal((await page.auth(route, proof)).status, 409);
  });
}

test('D1 settlement permits only the issuing HTTP reply across hold, never continued access', async t => {
  const f = await fixture(t);
  t.after(onAppSessionCommitted(f.hold));
  f.state.after = ctx => {
    assertThrowsCall(ctx.assertCallerAuthorized);
    assert.throws(() => getHostDocumentLifetime(ctx));
    assert.equal(f.route.authenticatedDocument(f.page.id, f.page.document, ctx.owner), null);
  };
  const response = await f.invoke();
  assert.deepEqual(response, { status: 200, body: { ok: true, result: { success: true, value: pending } } });
  assert.equal(f.state.finished, 1);
  assert.equal(requireValue(f.state.reply).consumeReply(), false);
  assert.equal((await requireValue(f.state.reply).prepareReply())().status, 409);
  assert.equal(f.store.read(AUTH_SESSION_KEY), null);
  assert.equal((await f.invoke()).status, 409);
  assert.equal(f.state.confirms, 1);
  const slow = readSlowFsTrace();
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow && slow.first.some(ms => ms > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

function refused(reply: HttpReply) {
  assert.notEqual(resultSuccess(reply.body), true);
  assert.notEqual(reply.status, 200);
  assert.ok(!JSON.stringify(reply).includes(pending.deleteAfter));
}

test('the opt-in gate, original ticket, native connection and exact context are mandatory', async t => {
  const off = await fixture(t, false);
  refused(await off.invoke());
  assert.equal(off.state.confirms, 0);
});

test('second window and copied request contexts cannot redeem a challenge or another ticket', async t => {
  const f = await fixture(t);
  const second = await f.open();
  refused(await f.invoke({ documentTicket: second.ticket }));
  refused(await f.invoke({}, { 'x-cindy-model-connection': second.id }));
  refused(await f.invoke({}, { cookie: 'session=other' }));
  refused(await f.invoke({}, { 'x-cindy-host-instance': 'foreign' }));
  const wrong = await second.post(confirm, f.args);
  assert.notEqual(resultSuccess(wrong.body), true);
  f.state.before = (ctx, input) => f.api.confirm({ ...ctx }, input);
  refused(await f.invoke());
  delete f.state.before;
  f.state.wait = ctx => f.api.confirm(ctx, f.args[0]);
  refused(await f.page.post(challenge));
  assert.equal(f.state.confirms, 0);
});

test('concurrent same-document and second-window operations lose ordinary access', async t => {
  const f = await fixture(t);
  const second = await f.open();
  const release = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>();
  let count = 0;
  f.state.wait = async () => {
    if (++count === 2) waiting.resolve();
    await release.promise;
    return { success: true, value: pending };
  };
  const same = f.page.post(challenge);
  const other = second.post(challenge);
  await waiting.promise;
  try {
    f.state.after = async ctx => {
      release.resolve();
      refused(await same);
      refused(await other);
      assertThrowsCall(ctx.assertCallerAuthorized);
      await assert.rejects(f.api.confirm(ctx, f.args[0]));
    };
    assert.equal((await f.invoke()).status, 200);
    assert.equal(f.state.confirms, 1);
  } finally { release.resolve(); }
});

test('external sign-out plus fabricated payload cannot activate the terminal reply', async t => {
  const f = await fixture(t);
  f.state.before = () => {
    commitVolatileAppSession('signed-out');
    return { success: true, value: pending };
  };
  refused(await f.invoke({ receipt: { activated: true }, committed: true, terminal: true }));
  assert.equal(f.state.confirms, 0);
});

test('write hold during suspension prevents both dispatch and retirement', async t => {
  const f = await fixture(t);
  const previous = f.store.read(AUTH_SESSION_KEY);
  f.state.drain = async () => f.hold();
  refused(await f.invoke());
  assert.equal(f.state.confirms, 0);
  assert.equal(f.state.detached, false);
  assert.equal(f.store.read(AUTH_SESSION_KEY), previous);
});

test('external logout does not wait on the confirming request and cancels its delivery', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.state.drain = async () => {
    f.state.excludedAtDrain = f.state.excluded;
    await f.logout();
  };
  refused(await f.invoke());
  assert.equal(f.state.excludedAtDrain, true);
  assert.equal(f.state.confirms, 0);
});

test('a realm replacement at the synchronous commit rejects the first internal delivery', async t => {
  const f = await fixture(t);
  t.after(onAppSessionCommitted(() => { f.state.realm = 'global'; }));
  refused(await f.invoke());
  assert.equal(f.state.detached, true);
  assert.equal(f.state.settled, undefined);
});

const revocationReasons = ['login', 'epoch', 'realm', 'lease', 'boundary', 'instance', 'drain', 'navigation',
  'expiry', 'independent', 'revoked', 'changed', 'substitute', 'socket', 'prepared', 'stream'] as const;

for (const reason of revocationReasons) {
  test('terminal reply is revoked before sending on ' + reason, async t => {
    const f = await fixture(t);
    const { state } = f;
    if (reason === 'substitute') state.substitute = true;
    state.prepare = async () => {
      if (reason === 'login') commitVolatileAppSession('cloud', 'B');
      if (reason === 'epoch') commitVolatileAppSession('signed-out', null, true);
      if (reason === 'realm') state.realm = 'global';
      if (reason === 'lease') f.replaceLease();
      if (reason === 'instance') f.switchInstance();
      if (reason === 'drain') f.server.freezeOwnerRequests();
      if (reason === 'navigation') state.navigation = await f.page.retire();
      if (reason === 'expiry') f.expire();
      if (reason === 'stream') await f.page.disconnect();
      if (reason === 'boundary' || reason === 'independent' || reason === 'revoked' || reason === 'changed') state[reason] = true;
    };
    if (reason === 'prepared') state.serializing = () => { state.invalidated = true; };
    if (reason === 'socket') state.serializing = () => { state.serialized = true; f.replaceLease(); };
    refused(await f.invoke());
    if (reason === 'navigation') assert.equal(requireValue(state.navigation).status, 200);
    if (reason === 'socket') assert.ok(state.serialized);
    assert.ok(state.settled);
    assert.equal(state.finished, 1);
    assert.equal(state.confirms, 1);
    assert.equal(state.reply?.consumeReply(), reason === 'substitute' ? undefined : false);
  });
}

test('losing the native HTTP request after commit releases the reply without a replay', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const client = new AbortController();
  const closed = Promise.withResolvers<boolean>();
  f.state.prepare = async () => {
    const ctx = requireValue(f.state.ctx);
    client.abort();
    await f.state.responseClosed;
    closed.resolve(ctx.signal.aborted);
  };
  await assert.rejects(f.invoke({}, {}, client.signal), { name: 'AbortError' });
  assert.equal(await closed.promise, true);
  assert.equal(f.state.finished, 1);
  assert.equal(requireValue(f.state.reply).consumeReply(), false);
  refused(await f.invoke());
  assert.equal(f.state.confirms, 1);
});

test('an alleged success needs the private receipt even before an owner change', async t => {
  const f = await fixture(t);
  f.state.before = () => ({ success: true, value: pending });
  refused(await f.invoke());
  assert.equal(f.state.confirms, 0);
});

test('prepared success cannot be consumed twice even inside the same request', async t => {
  const f = await fixture(t);
  f.state.prepare = async () => {
    const reply = requireValue(f.state.reply);
    assert.equal((await reply.prepareReply())().status, 200);
    f.state.first = reply.consumeReply();
    f.state.second = reply.consumeReply();
  };
  refused(await f.invoke());
  assert.deepEqual([f.state.first, f.state.second], [true, false]);
});
