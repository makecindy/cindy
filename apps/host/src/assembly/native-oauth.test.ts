import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import {
  bindNativeProviderAuth, isNativeProviderAuthBound, unbindNativeProviderAuth,
} from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { createNativeOAuthCommands, type NativeOAuthPorts } from '../../../desktop/src/main/stage5CredentialsCore.js';
import { CROSS_PROCESS_CLOCK_SKEW_MS } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { createNativeOAuthWindow } from '../../../desktop/src/main/host-window-adapters/nativeOAuthWindowCore.js';

const claude = 'maker:claude-oauth:';
const xai = 'maker:xai-oauth:';

async function fixture(t: TestContext) {
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'provider-native-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await fs.mkdir(profile, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = {
    held: false, generation: 0, stream: '', loseStart: false,
    admissionOverride: undefined as typeof lease | undefined,
    intercept: undefined as ((command: Record<string, unknown>) => void) | undefined,
    login: undefined as NativeOAuthPorts['login'] | undefined,
    afterRoute: undefined as ((channel: string, result: unknown) => ((status: number, code: string) => void) | undefined) | undefined,
  };
  const effects: string[] = [];
  const calls: string[] = [];
  const nativeId = (family: string) => family === 'claude' ? 'anthropic' : 'xai';
  const bound = (family: string) => isNativeProviderAuthBound(nativeId(family), { repair: false });
  const commands = createNativeOAuthCommands({
    authorized: bound,
    async login(family, control, document, method) {
      calls.push(family);
      const result = await state.login?.(family, control, document, method) ?? { ok: true };
      if (result.ok && family === 'xai') {
        await control.beforeCommit!();
        control.assertCurrent();
        bindNativeProviderAuth('xai');
      }
      return result;
    },
    effect(family, effect, context) {
      context.assertCurrent();
      if (effect === 'bind') bindNativeProviderAuth(nativeId(family), { sharedSystem: true });
      if (effect === 'unbind') unbindNativeProviderAuth(nativeId(family), { revoked: true });
      effects.push(effect);
    },
  });
  const invoke = createNativeOAuthWindow(commands);
  const changeHold = () => { state.held = !state.held; state.generation++; };
  const lifetime = new AbortController();
  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile, importSource: source, assertCurrent: () => lifetime.signal.throwIfAborted(),
    verifyRetirement: async profilePath => ({
      profile: profilePath, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'owner', true);
  await fs.mkdir(ownerScopedUserDataPath(), { recursive: true });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner');
  const events = createEventHub();
  const holdGeneration = () => state.generation;
  const current = () => getCurrentDbClientSnapshot()?.client === client;
  const taskWriteAdmission = {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: holdGeneration, assertWritable: lease.assertCurrent,
  };
  const controllers = createHostConfirmations({
    current, onRegistered(registration, proof) {
      assert.equal(registration.signal.aborted, false);
      assert.ok(proof.windowRole === 'main' || proof.windowRole === 'secondary');
    },
  });
  const families = HOST_FAMILY_ASSEMBLY.filter(f => f.family === 'native-oauth');
  const ctx = createHostAssemblyContext({
    get admission() { return state.admissionOverride ?? lease; },
    profileDir: profile, assertWritable: lease.assertCurrent,
    localDbAdmission: taskWriteAdmission, profileHoldGeneration: holdGeneration, runtime: { owner: 'owner' }, eventHub: events,
    claudeOAuth: { isProfileHeld: () => state.held, refresh: async () => {}, isBound: () => false, cachedLoggedIn: () => false },
  } as unknown as Parameters<typeof createHostAssemblyContext>[0], families);
  const bindings = assembleHostFamilies(families, ctx)['native-oauth'];
  const entries = HOST_IPC_FAMILIES['native-oauth'];
  const reports: Array<{ outcome?: string }> = [];
  const route = createHostIpcRoute({
    captureReplyScope: createHostReplyScopes(ctx, families, []),
    instanceId: 'host', entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: ctx.assertWritable,
    log: (report: { outcome?: string }) => reports.push(report),
  });
  const streams: Array<ReturnType<typeof startHostEventStream>> = [];
  const token = randomUUID();
  assert.equal(nativeWindowPublicKey.asymmetricKeyType, 'ed25519');
  const server = createHostServer({
    instanceId: 'host', token, nativeWindowPublicKey, events, requiresNativeOwnerEvent,
    ipcRoute: {
      ...route,
      async handle(request: Parameters<typeof route.handle>[0]) {
        const response = await route.handle(request);
        const observe = response.body.ok && state.afterRoute?.(request.channel, response.body.result);
        if (!observe) return response;
        return { ...response, async prepareReply() {
          const finish = await response.prepareReply();
          return () => {
            const final = finish();
            observe(final.status, final.body.ok ? 'ok' : final.body.error.code);
            return final;
          };
        } };
      },
    },
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: current,
    connectController(caller: string, send: () => boolean) {
      const off = controllers.connect(caller, send), attach = off.registerDocument;
      return Object.assign(off, { registerDocument: (id: string, publish: () => boolean) => attach(id, getActiveDataOwnerPushStamp(), publish) });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(async () => {
    for (const sse of streams) sse.stop();
    controllers.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    state.held = false;
    clearCurrentDbClient(client);
    opened.db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
    assert.deepEqual(reports.filter(r => r.outcome === 'result_mismatch'), []);
  });
  async function connect() {
    interface MockFrame { parent: MockFrame | null; isDestroyed(): boolean; url: string }
    interface MockWindow { webContents: EventEmitter & { mainFrame: MockFrame; isDestroyed(): boolean }; kind: string; isDestroyed(): boolean }
    const windows = new Map<unknown, MockWindow>();
    const roles = createHostWindowRoles({
      main: () => ([...windows.values()].find(w => w.kind === 'main') ?? null) as unknown as Electron.BrowserWindow | null,
      fromSender: sender => (windows.get(sender) ?? null) as unknown as Electron.BrowserWindow | null,
      secondary: w => (w as unknown as MockWindow).kind === 'secondary',
      trusted: w => windows.get((w as unknown as MockWindow).webContents) === (w as unknown as MockWindow),
      shell: address => address === 'file:///index.html',
    });
    const owner = getActiveDataOwnerPushStamp();
    const stream = { instance: 'host', owner, id: randomUUID(), signal: lifetime.signal };
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const sse = startHostEventStream({
      confirmations: true,
      wallpaperProgress: {
        owner: getActiveDataOwnerPushStamp, connection: () => stream,
        onReady(port) { roles.ready(port); ready.resolve(); },
      },
      onState: connection => { state.stream = connection.status; },
      onEvent() {},
      onError: ready.reject,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    });
    streams.push(sse);
    await ready.promise;
    assert.equal(state.stream, 'connected');
    type IpcHandler = (event: { sender: unknown; senderFrame: MockFrame }, ...args: unknown[]) => Promise<unknown>;
    const handlers = new Map<string, IpcHandler>();
    const proxy = createHostIpcProxy({
      windows: roles, baseUrl: url, token, instanceId: 'host',
      modelConnection: () => stream, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
      applyAuthState: () => assert.fail('Unexpected authentication change'),
      fetch: async (target, init) => {
        if (typeof init?.body === 'string' && String(target).includes('oauth')) {
          const body = JSON.parse(init.body);
          if (body.args?.[0]) state.intercept?.(body.args[0]);
          const response = await fetch(target, { ...init, body: JSON.stringify(body) });
          if (state.loseStart && body.args?.[0]?.step === 'start' && response.ok) {
            state.loseStart = false;
            await response.arrayBuffer();
            throw new Error('Missing start receipt');
          }
          return response;
        }
        return fetch(target, init);
      },
    });
    registerHostIpcProxies({
      proxy, entries: entries.filter(entry => entry.ipcKind !== 'event'),
      invoke(event, entry, args, document) {
        const owner = getActiveDataOwnerPushStamp();
        return invoke(proxy, document, {
          id: document.id, document: event.sender, signal: document.signal, caller: 'window', ownerScope: owner,
          assertCurrent() {
            document.signal.throwIfAborted();
            if (getActiveDataOwnerPushStamp().ownerGeneration !== owner.ownerGeneration) throw new Error('Owner changed');
          },
        }, entry.channel, args);
      },
      ipcMain: {
        handle: (key: string, handler: unknown) => { handlers.set(key, handler as IpcHandler); },
        removeHandler: (key: string) => { handlers.delete(key); },
      } as unknown as Parameters<typeof registerHostIpcProxies>[0]['ipcMain'],
      admit: {
        'trusted-app-renderer': event => assert.ok(windows.has(event.sender)),
        'trusted-main-shell-renderer': () => assert.fail('Unexpected main-shell sender'),
        'trusted-main-window-main-frame': () => assert.fail('Unexpected main-window sender'),
      },
    });
    function openWindow(kind: string) {
      let dead = false;
      const isDestroyed = () => dead;
      const frame: MockFrame = {
        parent: null, isDestroyed,
        url: kind === 'plugin' ? 'file:///plugin.html'
          : 'file:///index.html' + (kind === 'secondary' || kind === 'pretender' ? '?secondaryWindow=1' : ''),
      };
      const progress: unknown[] = [];
      const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed,
        send(channel: string, payload: unknown) {
          assert.equal(channel, 'maker:provider:oauth:progress');
          progress.push(payload);
        },
      });
      windows.set(sender, { webContents: sender, kind: kind === 'plugin' ? 'main' : kind, isDestroyed });
      return {
        send: async <T = Record<string, unknown>>(key: string, args: unknown[] = [], senderFrame: MockFrame = frame): Promise<T> =>
          await handlers.get(key)!({ sender, senderFrame }, ...args) as T,
        progress, child: { ...frame, parent: frame },
        navigate: () => sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
        close() { dead = true; sender.emit('destroyed'); windows.delete(sender); },
      };
    }
    return openWindow;
  }
  const openWindow = await connect();
  return { state, streams, openWindow, changeHold, effects, calls, bound, lease };
}

test('signed native OAuth actions run the original effects for both providers on main and secondary', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  const b = f.openWindow('secondary');
  const owner = getActiveDataOwnerPushStamp();
  await assert.rejects(a.send(claude + 'login', [], a.child));
  await assert.rejects(f.openWindow('pretender').send(xai + 'login'));
  await assert.rejects(b.send(claude + 'logout', [{ ...owner, ownerGeneration: owner.ownerGeneration + 1 }]));
  await assert.rejects(a.send(xai + 'login', ['other']));
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await a.send(claude + 'login', ['one']), { ok: true, authorized: true });
  assert.deepEqual(f.effects.splice(0), ['resetCooldown', 'bind', 'attachPool', 'probe', 'broadcast', 'syncUsage']);
  assert.deepEqual(await b.send(claude + 'logout', [owner]), { authorized: false });
  assert.deepEqual(f.effects.splice(0), ['detachPool', 'unbind', 'resetCooldown', 'broadcast', 'syncUsage', 'clearModels']);
  assert.deepEqual(await b.send(xai + 'login', ['device']), { ok: true, authorized: true });
  assert.deepEqual(f.effects.splice(0), ['retainPresentation', 'resetCooldown', 'clearUsage', 'clearModels',
    'discardDisk', 'clearMedia', 'clearRateLimit', 'syncUsage', 'broadcast', 'refreshModels']);
  assert.deepEqual(await a.send(xai + 'logout'), { authorized: false });
  assert.deepEqual(f.effects.splice(0), ['unbind', 'retainPresentation', 'resetCooldown', 'clearUsage', 'clearModels',
    'clearMedia', 'clearRateLimit', 'syncUsage', 'broadcast']);
});

for (const channel of [claude, xai]) {
  test(channel + 'cancel is limited to the active document and attempt, including late success', async t => {
    const f = await fixture(t);
    const a = f.openWindow('main');
    const b = f.openWindow('secondary');
    const started = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    f.state.login = async (_, context, document, method) => {
      started.resolve(context.signal);
      if (method === 'device') {
        context.assertCurrent();
        (document as { send(channel: string, payload: unknown): void }).send('maker:provider:oauth:progress', { phase: 'device-code' });
      }
      await finish.promise;
      return { ok: true };
    };
    const args = channel === claude ? ['request'] : [];
    const login = a.send(channel + 'login', channel === claude ? args : ['device']);
    const signal = await started.promise;
    assert.deepEqual(b.progress, []);
    assert.equal(a.progress.length, channel === claude ? 0 : 1);
    await assert.rejects(b.send(channel + 'login'), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(a.send(channel + 'logout'), { code: 'PRECONDITION_FAILED' });
    await b.send(channel + 'cancel', args);
    if (channel === claude) await a.send(channel + 'cancel', ['old']);
    assert.equal(signal.aborted, false);
    assert.deepEqual(await a.send(channel + 'cancel', args), { authorized: false });
    assert.equal(signal.aborted, true);
    finish.resolve();
    assert.deepEqual(await login, { ok: false, authorized: false, reason: 'login_cancelled' });
    assert.deepEqual(f.effects, []);
    assert.equal(f.bound('xai'), false);
    assert.equal(f.bound('claude'), false);
    f.state.login = undefined;
    assert.deepEqual(await b.send(channel + 'login'), { ok: true, authorized: true });
  });
}

test('forged actions and reused proofs cannot start or settle another login', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  const b = f.openWindow('secondary');
  let used: Record<string, unknown> | undefined;
  f.state.intercept = command => {
    if (command.step === 'start') used = { ...command };
  };
  assert.deepEqual(await a.send(claude + 'login'), { ok: true, authorized: true });
  assert.ok(used);
  f.state.intercept = command => { Object.assign(command, used); };
  await assert.rejects(a.send(claude + 'login'));
  await assert.rejects(b.send(claude + 'login'));
  await assert.rejects(a.send(xai + 'login'));
  f.state.intercept = command => { command.expires = Date.now() - 1; };
  await assert.rejects(a.send(claude + 'logout'));
  assert.equal(f.bound('claude'), true);
  assert.deepEqual(f.calls, ['claude']);
  f.state.intercept = command => {
    if (command.step === 'commit') command.request = randomUUID();
  };
  await assert.rejects(a.send(xai + 'login'));
  assert.equal(f.bound('xai'), false);
  f.state.intercept = undefined;
  assert.deepEqual(await a.send(xai + 'login'), { ok: true, authorized: true });
});

for (const loss of ['hold', 'hold ABA', 'navigation', 'close', 'owner', 'stream']) {
  test('no late native publication after ' + loss, async t => {
    const f = await fixture(t);
    const a = f.openWindow('main');
    const channel = loss === 'close' || loss === 'owner' || loss === 'hold ABA' ? xai : claude;
    f.state.login = async () => {
      if (loss === 'hold' || loss === 'hold ABA') f.changeHold();
      if (loss === 'hold ABA') f.changeHold();
      if (loss === 'navigation') a.navigate();
      if (loss === 'close') a.close();
      if (loss === 'owner') commitVolatileAppSession('cloud', 'next', true);
      if (loss === 'stream') f.streams[0].stop();
      return { ok: true };
    };
    if (loss === 'navigation' || loss === 'close' || loss === 'stream') {
      assert.deepEqual(await a.send(channel + 'login'), { ok: false, authorized: false, reason: 'login_cancelled' });
    } else await assert.rejects(a.send(channel + 'login'));
    assert.deepEqual(f.effects, []);
    assert.equal(f.calls.length, 1);
    if (loss === 'owner') commitVolatileAppSession('cloud', 'owner', true);
    assert.equal(f.bound('claude'), false);
    assert.equal(f.bound('xai'), false);
  });
}

test('hold blocks start, and a hold at the final approval denies local publication', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  f.changeHold();
  await assert.rejects(a.send(claude + 'login'));
  assert.deepEqual(f.calls, []);
  f.changeHold();
  let step: unknown;
  f.state.intercept = command => { step = command.step; };
  const outcomes: number[] = [];
  f.state.afterRoute = () => {
    if (step !== 'commit') return;
    f.changeHold();
    return status => outcomes.push(status);
  };
  await assert.rejects(a.send(xai + 'login'));
  assert.deepEqual(f.calls, ['xai']);
  assert.equal(outcomes.length, 1);
  assert.notEqual(outcomes[0], 200);
  assert.equal(f.bound('xai'), false);
  assert.deepEqual(f.effects, []);
});

test('failed login releases the original grant without returning provider details', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  f.state.login = async () => ({ ok: false, reason: 'private details' });
  assert.deepEqual(await a.send(claude + 'login'), { ok: false, authorized: false, reason: 'login_failed' });
  assert.deepEqual(f.effects, []);
  f.state.login = undefined;
  assert.deepEqual(await a.send(claude + 'login'), { ok: true, authorized: true });
});

for (const family of [claude, xai]) {
  for (const action of ['login', 'cancel', 'logout']) {
    const channel = family + action;
    for (const loss of ['owner generation', 'owner switch', 'hold']) {
      test(channel + ' rejects an approval overtaken by ' + loss + ' before delivery', async t => {
        const f = await fixture(t);
        const a = f.openWindow('main');
        const outcomes: number[] = [];
        f.state.afterRoute = key => {
          if (key !== channel) return;
          if (loss === 'hold') f.changeHold();
          else commitVolatileAppSession('cloud', loss === 'owner generation' ? 'owner' : 'next', true);
          return status => outcomes.push(status);
        };
        await assert.rejects(a.send(channel));
        assert.equal(outcomes.length, 1);
        assert.notEqual(outcomes[0], 200);
        assert.deepEqual(f.calls, []);
        assert.deepEqual(f.effects, []);
      });
    }
  }
}

test('native grants have a separate family and exactly one handler per signed action', async t => {
  const native = [claude, xai].flatMap(prefix => ['cancel', 'login', 'logout'].map(verb => prefix + verb));
  assert.deepEqual(HOST_IPC_FAMILIES['native-oauth']?.map(entry => entry.channel), native);
  const all = Object.values(HOST_IPC_FAMILIES).flat();
  for (const channel of native) {
    const hits = all.filter(entry => entry.channel === channel);
    assert.equal(hits.length, 1);
    const [entry] = hits;
    assert.equal(entry.nativeOnly, true);
    assert.deepEqual(entry.audience, ['local']);
    assert.equal(entry.access, 'write');
    assert.equal(entry.documentScope, 'connection');
  }
  const registration = HOST_FAMILY_ASSEMBLY.filter(row => row.family === 'native-oauth');
  assert.equal(registration.length, 1);
  assert.deepEqual([...registration[0].replyChannels!].sort(), native);
  const f = await fixture(t);
  const window = f.openWindow('main');
  await window.send(claude + 'login');
  assert.equal(f.calls.length, 1);
  assert.equal(f.effects.filter(effect => effect === 'bind').length, 1);
});

test('a replacement Host rejects the prior signed start and commit but accepts a fresh login', async t => {
  const actions = new Map<unknown, Record<string, unknown>>();
  await t.test('first Host issues the two signed actions', async first => {
    const f = await fixture(first);
    f.state.intercept = command => { actions.set(command.step, { ...command }); };
    await f.openWindow('main').send(xai + 'login', ['device']);
    assert.deepEqual([...actions.keys()], ['start', 'commit']);
    assert.equal(f.bound('xai'), true);
  });
  await t.test('reopened Host with the same instance label requires a fresh window proof', async second => {
    const f = await fixture(second);
    const a = f.openWindow('main');
    for (const step of ['start', 'commit']) {
      f.state.intercept = command => {
        if (command.step === step) Object.assign(command, actions.get(step));
      };
      await assert.rejects(a.send(xai + 'login', ['device']), { code: 'PERMISSION_DENIED' });
      assert.equal(f.calls.length, step === 'start' ? 0 : 1);
      assert.equal(f.bound('xai'), false);
      assert.deepEqual(f.effects, []);
    }
    f.state.intercept = undefined;
    assert.deepEqual(await a.send(xai + 'login', ['device']), { ok: true, authorized: true });
    assert.equal(f.bound('xai'), true);
  });
});

test('missing signed start reply cannot run a local writer or block the next window', async t => {
  const f = await fixture(t);
  const a = f.openWindow('main');
  const b = f.openWindow('secondary');
  const steps: unknown[] = [];
  f.state.intercept = command => { steps.push(command.step); };
  f.state.loseStart = true;
  await assert.rejects(a.send(claude + 'login'));
  assert.equal(f.state.loseStart, false);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(await b.send(claude + 'login'), { ok: true, authorized: true });
  assert.deepEqual(f.calls, ['claude']);
  assert.deepEqual(steps, ['start', 'release', 'start', 'commit']);
});

test('nativeOAuthFamily binds without admission at assembly time and reads updated admission dynamically', async t => {
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'native-oauth-lazy-admission-')));
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  let currentLease: { profile: string; assertCurrent(): void } | null = null;
  const families = HOST_FAMILY_ASSEMBLY.filter(f => f.family === 'native-oauth');
  const ctx = createHostAssemblyContext({
    get admission() { return currentLease; },
    profileDir: profile,
    assertWritable: () => {},
    localDbAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      assertWritable: () => {},
    },
    profileHoldGeneration: () => 0,
    runtime: { owner: 'owner' },
    eventHub: createEventHub(),
  } as unknown as Parameters<typeof createHostAssemblyContext>[0], families);

  const bindings = assembleHostFamilies(families, ctx)['native-oauth'];
  assert.equal(typeof bindings['maker:claude-oauth:login'], 'function');

  const f = await fixture(t);
  const a = f.openWindow('main');
  f.state.login = async () => {
    f.state.admissionOverride = { ...f.lease };
    return { ok: true };
  };
  await assert.rejects(a.send(claude + 'login'), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(f.effects, []);
  f.state.login = undefined;
  assert.deepEqual(await a.send(claude + 'login'), { ok: true, authorized: true });
});

test('native OAuth grant tolerates 15ms forward clock skew without extending expiry, rejects >2s skew, and blocks replay across the skewed window', async t => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const f = await fixture(t);
  const a = f.openWindow('main');

  f.state.intercept = command => {
    if (command.step === 'start') clock -= 15;
  };
  assert.deepEqual(await a.send(claude + 'login'), { ok: true, authorized: true });

  const replyOutcomes: Array<{ status: number; code: string }> = [];
  let activeStep: unknown;
  f.state.intercept = command => {
    activeStep = command.step;
    if (command.step === 'start') clock -= 15;
  };
  f.state.afterRoute = (channel, result) => {
    if (channel !== claude + 'login' || activeStep !== 'start' || !result) return undefined;
    clock += 30_000;
    return (status, code) => { replyOutcomes.push({ status, code }); };
  };
  const callsBeforeClamped = f.calls.length;
  await assert.rejects(a.send(claude + 'login'));
  assert.equal(replyOutcomes.length, 1);
  assert.notEqual(replyOutcomes[0]!.status, 200);
  assert.equal(f.calls.length, callsBeforeClamped);
  f.state.afterRoute = undefined;

  f.state.intercept = command => {
    if (command.step === 'start') clock -= CROSS_PROCESS_CLOCK_SKEW_MS + 1;
  };
  await assert.rejects(a.send(claude + 'login'), { code: 'PERMISSION_DENIED' });

  f.state.intercept = command => {
    if (command.step === 'start') clock += 30_000;
  };
  await assert.rejects(a.send(claude + 'login'), { code: 'PERMISSION_DENIED' });

  let capturedStart: Record<string, unknown> | undefined;
  f.state.intercept = command => {
    if (command.step === 'start') {
      clock -= 1_500;
      capturedStart = { ...command };
    }
  };
  assert.deepEqual(await a.send(claude + 'login'), { ok: true, authorized: true });
  assert.ok(capturedStart);

  clock += 30_000 + 500;
  f.state.intercept = command => {
    if (command.step === 'start') Object.assign(command, capturedStart);
  };
  await assert.rejects(a.send(claude + 'login'), { code: 'PERMISSION_DENIED' });
});
