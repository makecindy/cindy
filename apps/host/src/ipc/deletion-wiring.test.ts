import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { serializeAuthSessionRecord, type AuthMembership, type AuthRegion } from '@cindy/auth-client';
import { checkHostIpcArgs, checkHostIpcValue, findHostIpcEntry, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../desktop/src/main/authAccountVaultCore.js';
import { ACCOUNT_DELETION_RECEIPT_KEY, AUTH_SESSION_KEY, LEGACY_REFRESH_TOKEN_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { createWave4RuntimeOwners, type BatchOnePorts } from '../agent/wave4/runtimeOwners.js';
import { createHostAccountSwitcher } from '../auth/account-switch.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { wave4AccountSafetyFamily } from '../assembly/wave4-account-safety.js';
import { wireWave4AccountSafety, type Wave4AccountSafetyServices } from '../assembly/wiring/wave4-account-safety.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { createSkillhubUninstall } from '../skills/skillhub-uninstall.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from './document-lifetime.ts';

type DeletionTransport = { connected(): boolean; next(): boolean; excludeSelf(): void };
type RouteHandleRequest = {
  readonly channel: string; readonly caller: string | null; readonly headers: IncomingMessage['headers'];
  readonly body: unknown; readonly signal: AbortSignal; readonly trustedNativeClient?: boolean;
  readonly documentStream?: unknown; readonly deletionTransport?: DeletionTransport;
  readonly assertCallerAuthorized?: () => void; readonly platformClient?: unknown;
  readonly onReplyFinished?: (release: () => void) => void; readonly ownerRuntimeIsCurrent?: () => boolean;
};
type DeletionRouteReply = { readonly status: number; readonly body: unknown; consumeReply(): boolean };
type WindowSource = Parameters<typeof createHostWindowRoles>[0];
type FakeWindow = NonNullable<ReturnType<WindowSource['main']>>;
type FakeSender = Parameters<WindowSource['fromSender']>[0];
type CaptureEvent = Parameters<ReturnType<typeof createHostWindowRoles>['capture']>[0];
type ProxyModelConnection = NonNullable<ReturnType<NonNullable<Parameters<typeof createHostIpcProxy>[0]['modelConnection']>>>;
type AccountInput = NonNullable<BatchOnePorts['account']>;

interface FixtureState {
  held: boolean;
  hold: number;
  live: boolean;
  detached: boolean;
  confirms: number;
  finished: number;
  posts: number;
  realm: AuthRegion;
  busy?: boolean;
  suspended?: boolean;
  handedOff?: boolean;
  restored?: boolean;
  committed?: boolean;
  prepared?: boolean;
  keepDocuments?: boolean;
  status?: number;
  ctx?: HostIpcHandlerContext;
  result?: unknown;
  error?: unknown;
  reply?: DeletionRouteReply;
  prepareError?: unknown;
  drain?: () => void | Promise<void>;
  onCommit?: () => void;
  respond?: () => void;
  prepare?: () => Promise<void> | void;
  received?: (response: Response) => Promise<void> | void;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isDeletionRouteReply = (value: unknown): value is DeletionRouteReply =>
  isObject(value) && typeof value.consumeReply === 'function';
function requireValue<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}
function readSlowFsTrace(): { readonly seed: number; readonly first: readonly number[] } | undefined {
  const value: unknown = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
  if (!isObject(value) || typeof value.seed !== 'number' || !Array.isArray(value.first)) return undefined;
  return { seed: value.seed, first: value.first.filter((ms): ms is number => typeof ms === 'number') };
}
function readHeader(headers: RequestInit['headers'], name: string): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) return headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

const challenge = requireValue(findHostIpcEntry('auth:account-deletion:request-challenge'));
const confirm = requireValue(findHostIpcEntry('auth:account-deletion:confirm'));
const status = requireValue(findHostIpcEntry('auth:account-deletion:get-status'));
const clear = requireValue(findHostIpcEntry('auth:account-deletion:clear-receipt'));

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

async function fixture(t: TestContext) {
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'deletion-')));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  const state: FixtureState = { held: false, hold: 0, live: true, detached: false, confirms: 0, finished: 0, posts: 0, realm: 'cn' };
  let cleanup: (() => void) | undefined;
  t.after(async () => {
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
    return { id, epoch, realm: state.realm, passportId: id ? 'passport-' + id : null };
  };
  const hold = () => { state.held = true; ++state.hold; };
  const stamp = getActiveDataOwnerPushStamp();
  const token = randomUUID();
  const current = () => getActiveDataOwnerPushStamp().dataOwnerId === 'A';
  const switcher = createHostAccountSwitcher({
    userDataDir: profile,
    packageRegion: 'cn',
    getDeviceId: () => 'device',
    openStore: async () => store,
    withVaultLock: async <T>(fn: () => Promise<T>) => fn(),
    createAuthClient: () => { throw new Error('unused'); },
    isProfileHeld: () => false,
    isLogoutInFlight: () => Boolean(state.busy || state.suspended),
    isLoginCommitSealed: () => false,
    hasActiveRuntime: () => false,
    hasRunningTurns: () => false,
    getCurrentAccount: () => ({ ownerId: 'A', realm: state.realm }),
    readProjectionBoundaryState: () => null,
    runBoundary: async () => ({ result: undefined, errors: [] }),
    beforeDispose: async () => {},
    disposeRuntime: async () => {},
    activateRuntime: async () => {},
    reopenPreviousRuntime: async () => {},
    commitVolatileCloud: () => {},
    enterErrorState: () => {},
    clearUnavailable: () => {},
    clearEvents: () => {},
    publishAuthChanged: () => {},
  });
  const skills = createSkillhubUninstall({
    readCloudUserId: () => 'A',
    isOwnerCurrent: () => current(),
    isOwnerBoundaryPending: () => false,
    assertWritable: () => {},
    profileHoldGeneration: () => state.hold,
    onError: () => {},
  });
  const admission = createHostWriteAdmission(() => state.held ? 'held' : null, () => skills.isDraining('owner'));
  const owners = createWave4RuntimeOwners({
    profileDir: profile, instanceId: 'host', admission: () => lease,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.hold, assertWritable: admission.assertWritable,
    heldReason: admission.reason, orca: () => null, maker: () => null,
    captureDocument: (ctx, guard) => confirmations.captureDocument(ctx, getActiveDataOwnerPushStamp, guard),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({
    current,
    onRegistered(registration, endorsement) {
      if (endorsement.windowRole !== 'main' && endorsement.windowRole !== 'secondary') throw new Error('Invalid window role');
      owners.registerSessionWindow(registration, { role: endorsement.windowRole });
    },
  }));
  t.after(onAppSessionInvalidated(() => {
    void owners.retire();
    if (!state.detached) confirmations.retireDocuments();
  }));
  let queries = 0;
  const account: AccountInput = {
    configDir: tmp, buildRegion: 'cn', deviceId: () => 'device', owner,
    accessToken: () => pair.accessToken, withRefreshFlight: (_, renew) => renew(), logWarn() {},
    store, deletion: {
      store, busy: switcher.isBusy,
      handoff: () => skills.handoff('owner', () => { state.handedOff = true; }),
      suspend(original) {
        state.suspended = true;
        assert.deepEqual(original, owner());
        return {
          async drain(check) { await state.drain?.(); check(); },
          detach() { state.detached = true; },
          restore() { state.detached = false; state.restored = true; },
          committed() {
            state.committed = true;
            state.onCommit?.();
          },
          finished() { state.finished++; if (!state.keepDocuments) confirmations.retireDocuments(); },
        };
      },
    },
    async authFetch(url) {
      const { origin, pathname } = new URL(url);
      assert.equal(origin, serverRoot);
      if (pathname.endsWith('/challenge')) return { ok: true, status: 200, json: async () => ({
        challengeId: randomUUID(), receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt,
      }) };
      if (pathname.endsWith('/deletion/status')) {
        queries++;
        return { ok: true, status: 200, json: async () => pending };
      }
      assert.ok(pathname.endsWith('/deletion/confirm'));
      state.confirms++;
      state.respond?.();
      return { ok: true, status: 200, json: async () => pending };
    },
  };
  async function start(input: AccountInput) {
    (await owners.beginStartup())({
      current,
      rotate: () => { throw new Error('unused'); },
      im: { official: () => null },
      batch: { realm: () => state.realm, account: input },
    });
  }
  await start(account);
  const ports = wireWave4AccountSafety({ captureWave4: owners.capture } as unknown as Wave4AccountSafetyServices);
  const bindings: Record<string, HostIpcBinding> = wave4AccountSafetyFamily.bind(ports as never);
  const deps: Parameters<typeof createHostIpcRoute>[0] = {
    instanceId: 'host', entries: [challenge, confirm, status, clear], readOwnerStamp: getActiveDataOwnerPushStamp,
    deletionReplies: true, assertWritable() { assert.ok(!state.held); },
    bindings: {
      [challenge.channel]: bindings[challenge.channel],
      [status.channel]: bindings[status.channel],
      [clear.channel]: bindings[clear.channel],
      async [confirm.channel](args: readonly unknown[], ctx: HostIpcHandlerContext) {
        state.ctx = ctx;
        try {
          const value = await bindings[confirm.channel]!(args, ctx);
          state.result = value;
          return value;
        } catch (error) { state.error = error; throw error; }
      },
    },
  };
  const route = createHostIpcRoute(deps);
  const server = createHostServer({
    token, instanceId: 'host', events: createEventHub(), nativeWindowPublicKey,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: current,
    ipcRoute: { ...route, async handle(request: RouteHandleRequest) {
      const routed: unknown = await route.handle(request);
      if (request.channel === confirm.channel && isDeletionRouteReply(routed)) {
        state.reply = routed;
        try { await state.prepare?.(); }
        catch (error) { state.prepareError = error; throw error; }
      }
      return routed;
    } },
    connectController(caller: string, send: (event: unknown) => boolean) {
      const disconnect = confirmations.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(id: string, deliver: (event: unknown) => boolean) { return disconnect.registerDocument(id, stamp, deliver); },
      });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    confirmations.close();
    await owners.retire();
  });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const id = randomUUID(), lifetime = new AbortController();
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': id,
    'x-cindy-host-owner': requireValue(stamp.dataOwnerId), 'x-cindy-host-owner-generation': String(stamp.ownerGeneration) };
  const stream = await fetch(baseUrl + '/events?protocol=2&confirmations=1', { headers });
  assert.equal(stream.status, 200);
  const reader = requireValue(stream.body).getReader();
  assert.equal((await reader.read()).done, false);
  t.after(() => { lifetime.abort(); return reader.cancel().catch(() => undefined); });
  let connection: ProxyModelConnection = { id, signal: lifetime.signal, owner: stamp, instance: 'host' };
  let main: FakeWindow | null = null;
  const frames = new Map<FakeSender, FakeWindow>();
  const windows = createHostWindowRoles({
    main: () => main,
    fromSender: sender => frames.get(sender) ?? null,
    secondary: window => window !== main,
    trusted: () => true,
    shell: url => url === 'https://shell.invalid/',
  });
  windows.ready({
    streamId: id,
    signal: lifetime.signal,
    windowChallenge: stream.headers.get('x-cindy-window-challenge') ?? undefined,
    subscribe: () => () => {},
  });
  function page() {
    const abort = new AbortController();
    const time = Date.now().toString(16).padStart(12, '0');
    const document = time.slice(0, 8) + '-' + time.slice(8) + '-7' + randomUUID().slice(15);
    const isDestroyed = () => false;
    const senderFrame = { url: 'https://shell.invalid/' + (main ? '?secondaryWindow=1' : ''), parent: null, detached: false, isDestroyed };
    const sender = { mainFrame: senderFrame, isDestroyed } as unknown as FakeSender;
    const window = { webContents: sender, isDestroyed } as unknown as FakeWindow;
    frames.set(sender, window);
    main ??= window;
    windows.capture({ sender, senderFrame } as unknown as CaptureEvent, { id: document, abort });
    return { id: document, signal: abort.signal, abort };
  }
  const tickets = new Map<string, string>();
  const proxy = createHostIpcProxy({
    baseUrl, token, instanceId: 'host', documentPolicy: route.documentPolicy, windows,
    modelConnection: () => connection, readOwner: () => ({ ...stamp, canEnterApp: true }), applyAuthState() {},
    async fetch(url, init) {
      const targetUrl = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      const name = new URL(targetUrl).pathname;
      const confirming = name === hostIpcPath(confirm.channel);
      if (confirming) state.posts++;
      const response = await fetch(url, init);
      if (name === hostIpcPath(DOCUMENT_LIFETIME_CONTROL) && typeof init?.body === 'string') {
        const parsed: unknown = JSON.parse(init.body);
        if (isObject(parsed) && parsed.operation === 'open') {
          const docId = readHeader(init.headers, 'x-cindy-ipc-document');
          const opened: unknown = await response.clone().json();
          if (docId && isObject(opened) && typeof opened.result === 'string') tickets.set(docId, opened.result);
        }
      }
      if (confirming) {
        state.status = response.status;
        await state.received?.(response);
      }
      return response;
    },
  });
  const doc = page();
  const issue = (target: { id: string; signal: AbortSignal }) => proxy.invoke(challenge, [], target);
  const issued: unknown = await issue(doc);
  assert.ok(isObject(issued) && isObject(issued.value) && typeof issued.value.challengeId === 'string');
  const args = [{ challengeId: issued.value.challengeId, code: '123456' }];
  const submit = (target: { id: string; signal: AbortSignal } = doc) => proxy.invoke(confirm, args, target);
  return { state, doc, store, hold, submit, page, proxy, issue, queries: () => queries,
    async reopen() {
      await owners.retire();
      const disk = await createCredentialStore({ userDataDir: profile, codec });
      await start({ ...account, store: disk, deletion: { ...requireValue(account.deletion), store: disk } });
      return { disk, doc: page() };
    },
    switchInstance() { deps.instanceId = 'other'; },
    switchStream() { connection = { ...connection }; },
    replaceLease() { lease = { ...real }; },
    async revoke(target: { id: string }) {
      const response = await fetch(baseUrl + hostIpcPath(DOCUMENT_LIFETIME_CONTROL), {
        method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': target.id, 'content-type': 'application/json' },
        body: JSON.stringify({ owner: stamp, operation: 'retire', ticket: tickets.get(target.id) }),
      });
      return response.status;
    },
  };
}

test('deletion contracts restrict the caller, challenge size and public receipt fields', () => {
  for (const entry of [confirm, status, clear]) {
    assert.deepEqual(entry.audience, ['local']);
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.sender, 'trusted-app-renderer');
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.access, entry === status ? 'read' : 'write');
  }
  const input = { challengeId: randomUUID(), code: '123456' };
  for (const bad of [{ receiptToken: randomUUID() }, { code: '1234567' }, { challengeId: 'a'.repeat(257) }])
    assert.ok(checkHostIpcArgs(confirm, [{ ...input, ...bad }]));
  for (const entry of [confirm, status])
    assert.ok(checkHostIpcValue(entry.result, { success: true, value: { ...pending, receiptToken: randomUUID() } }));
});

test('a concurrent challenge or confirmation reports busy and another window cannot clear the pending receipt', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.state.drain = () => { entered.resolve(); return resume.promise; };
  const first = f.submit();
  await entered.promise;
  try {
    const busy = { success: false, code: 'ACCOUNT_DELETION_BUSY' };
    assert.deepEqual(await f.submit(), busy);
    const other = f.page();
    assert.deepEqual(await f.issue(other), busy);
    await assert.rejects(f.proxy.invoke(clear, [], other));
    assert.equal(f.state.confirms, 0);
  } finally { resume.resolve(); }
  assert.deepEqual(await first, { success: true, value: pending });
  assert.equal(f.state.confirms, 1);
});

test('a fresh owner reads and clears only its own persisted receipt without submitting the old challenge', async t => {
  const f = await fixture(t);
  const { disk, doc } = await f.reopen();
  const own = requireValue(disk.read(ACCOUNT_DELETION_RECEIPT_KEY));
  assert.deepEqual(await f.proxy.invoke(status, [], doc), { success: true, value: pending });
  assert.equal(f.queries(), 1);
  const foreign = JSON.stringify({ ...JSON.parse(own), authIdentity: 'passport-B' });
  disk.write(ACCOUNT_DELETION_RECEIPT_KEY, foreign);
  const empty = { success: true, value: null };
  assert.deepEqual(await f.proxy.invoke(status, [], doc), empty);
  await f.proxy.invoke(clear, [], doc);
  assert.equal(disk.read(ACCOUNT_DELETION_RECEIPT_KEY), foreign);
  assert.equal(f.queries(), 1);
  disk.write(ACCOUNT_DELETION_RECEIPT_KEY, own);
  await f.proxy.invoke(clear, [], doc);
  assert.equal(disk.read(ACCOUNT_DELETION_RECEIPT_KEY), null);
  assert.deepEqual(await f.proxy.invoke(status, [], doc), empty);
  assert.equal(f.queries(), 1);
  assert.equal(f.state.confirms, 0);
});

test('original signed window receives the exact committed result once across hold and runtime retirement', async t => {
  const f = await fixture(t);
  f.state.onCommit = f.hold;
  let result: unknown;
  try { result = await f.submit(); } catch (error) { throw f.state.error ?? error; }
  assert.deepEqual(result, { success: true, value: pending });
  assert.deepEqual(result, f.state.result);
  assert.equal(f.state.handedOff, true);
  assert.ok(Object.isFrozen(f.state.result));
  assert.equal(f.store.read(AUTH_SESSION_KEY), null);
  assert.equal(f.state.finished, 1);
  assert.equal(requireValue(f.state.reply).consumeReply(), false);
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.confirms, 1);
  const slow = readSlowFsTrace();
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = requireValue(slow);
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('slow fs seed=' + trace.seed + ' max observed ms=' + Math.max(...trace.first));
  }
});

test('another account transition fences suspension before any remote confirmation', async t => {
  const f = await fixture(t);
  f.state.busy = true;
  await assert.rejects(f.submit());
  assert.equal(f.state.suspended, undefined);
  assert.equal(f.state.confirms, 0);
});

test('precommit hold blocks dispatch and restores suspension without clearing credentials', async t => {
  const f = await fixture(t);
  const saved = f.store.read(AUTH_SESSION_KEY);
  f.state.drain = f.hold;
  await assert.rejects(f.submit());
  assert.equal(f.state.restored, true);
  assert.equal(f.state.detached, false);
  assert.equal(f.state.confirms, 0);
  assert.equal(f.store.read(AUTH_SESSION_KEY), saved);
});

test('a different signed window cannot spend the original challenge', async t => {
  const f = await fixture(t);
  const reply: unknown = await f.submit(f.page()).catch(() => null);
  assert.notEqual(isObject(reply) ? reply.success : undefined, true);
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.confirms, 0);
  assert.equal(f.state.committed, undefined);
  assert.ok(f.store.read(AUTH_SESSION_KEY));
});

for (const reason of ['login', 'jump', 'realm', 'lease', 'instance', 'navigation'] as const) {
  test('preparation refuses ' + reason + ' after commit', async t => {
    const f = await fixture(t);
    f.state.prepare = async () => {
      f.state.prepared = true;
      if (reason === 'login') commitVolatileAppSession('cloud', 'B');
      if (reason === 'jump') commitVolatileAppSession('signed-out', null, true);
      if (reason === 'realm') f.state.realm = 'global';
      if (reason === 'lease') f.replaceLease();
      if (reason === 'instance') f.switchInstance();
      if (reason === 'navigation') assert.equal(await f.revoke(f.doc), 200);
    };
    await assert.rejects(f.submit());
    assert.ifError(f.state.prepareError);
    assert.equal(f.state.prepared, true);
    assert.equal(f.state.committed, true);
    assert.equal(f.state.posts, 1);
    assert.equal(f.state.finished, 1);
    assert.equal(f.state.confirms, 1);
  });
}

for (const reason of ['lost reply', 'stream replacement', 'ticket retirement', 'abort', 'expired lease'] as const) {
  test('proxy never replays accepted work after ' + reason, async t => {
    const f = await fixture(t);
    f.state.received = async response => {
      if (reason === 'lost reply') {
        await response.body?.cancel();
        throw new Error('response lost');
      }
      if (reason === 'stream replacement') f.switchStream();
      if (reason === 'ticket retirement') requireValue(f.proxy.retireDocument)(f.doc.id);
      if (reason === 'abort') f.doc.abort.abort();
      if (reason === 'expired lease') t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
    };
    await assert.rejects(f.submit(), /RESULT_UNKNOWN/);
    assert.equal(f.state.status, 200);
    assert.equal(f.state.posts, 1);
    if (reason === 'lost reply') {
      f.state.received = undefined;
      await assert.rejects(f.submit());
      const { disk } = await f.reopen();
      assert.ok(disk.read(ACCOUNT_DELETION_RECEIPT_KEY));
      assert.equal(disk.read(AUTH_SESSION_KEY), null);
    }
    assert.equal(f.state.finished, 1);
    assert.equal(f.state.confirms, 1);
    assert.equal(f.store.read(AUTH_SESSION_KEY), null);
  });
}

test('confirm times out at 120 seconds, destroys the socket and unpins its document', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const ready = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.state.keepDocuments = true;
  f.state.prepare = () => { ready.resolve(); return resume.promise; };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lost = assert.rejects(f.submit(), /RESULT_UNKNOWN/);
  try {
    await ready.promise;
    t.mock.timers.tick(119999);
    assert.equal(requireValue(f.state.ctx).signal.aborted, false);
    assert.equal(f.state.finished, 0);
    t.mock.timers.tick(1);
    assert.equal(requireValue(f.state.ctx).signal.aborted, true);
    assert.equal(f.state.finished, 1);
    await lost;
    assert.notEqual(await f.revoke(f.doc), 200);
    assert.equal(requireValue(f.state.reply).consumeReply(), false);
    assert.equal(f.state.posts, 1);
    assert.equal(f.state.confirms, 1);
  } finally {
    resume.resolve();
    t.mock.timers.reset();
  }
});

test('begin cannot be reused and revokeOnly needs the exact pending lifetime', () => {
  const registry = createHostDocumentRegistry();
  const owner = { dataOwnerId: 'A', ownerGeneration: 1 };
  const signal = new AbortController().signal;
  const stream = { id: randomUUID(), signal };
  const scope = { instance: 'host', stream, owner, document: randomUUID() };
  const ticket = registry.control(scope, 'open', Date.now(), undefined, undefined);
  let finish: (() => void) | undefined;
  const ctx: HostIpcHandlerContext = { signal, owner, caller: 'local', nativeHostInstance: 'host', callerDocument: scope.document,
    onReplyFinished(callback) { finish = callback; }, assertCallerAuthorized() { getHostDocumentLifetime(ctx); } };
  const receipt = requireValue(registry.bind(ctx, scope, ticket, () => true, false, [], undefined, {
    connected: () => true, next: () => false, excludeSelf: () => {},
  }));
  receipt.begin();
  assert.throws(() => receipt.begin());
  const revoke = () => registry.control(scope, 'retire', undefined, ticket, undefined, true);
  assert.throws(revoke);
  receipt.detached();
  requireValue(finish)();
  assert.throws(revoke);
  assert.equal(registry.control(scope, 'retire', undefined, ticket, undefined), true);
});
