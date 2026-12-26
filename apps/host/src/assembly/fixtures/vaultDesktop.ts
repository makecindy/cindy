import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../../desktop/src/main/hostWindowRoleCore.js';
import {
  applyAttachedClientElectronPaths, prepareAttachedClientDataDir, resolveAttachedServiceProfile,
} from '../../../../desktop/src/main/attachedClientDataCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { once } from 'node:events';
import { createCredentialFiles } from '../../../../desktop/src/main/stage5CredentialsCore.js';
import { resolveOwnerScopedSecretStorageKey } from '../../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { captureProfileDirectory } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';

const store = 'safe-storage-store';
const remove = 'safe-storage-remove';
const entries = HOST_IPC_FAMILIES['safe-storage'];
const secret = 'synthetic-only-example';
const key = 'mcp_token_one';
async function desktop() {
  const startup = once(process, 'message');
  process.send!(nativeWindowPublicKey.export({ format: 'pem', type: 'spki' }));
  const [{ profile, root, token, url }] = await startup;
  const layout = prepareAttachedClientDataDir({
    profileDir: profile, appDataDir: root, region: 'dev', platform: process.platform,
    sameDirectoryCutover: true, unattendedService: true,
  });
  assert.ok(layout);
  applyAttachedClientElectronPaths({ setPath() {} }, layout);
  const userData = layout.root;
  assert.notEqual(profile, userData);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'owner', true);
  const lifetime = new AbortController();
  const state: { stream?: string } = {};
  try {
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
    await ready.promise;
    assert.equal(state.stream, 'connected');
    type IpcHandler = (event: { sender: unknown; senderFrame: MockFrame }, ...args: unknown[]) => Promise<unknown>;
    const handlers = new Map<string, IpcHandler>();
    let connected = stream;
    const proxy = createHostIpcProxy({
      windows: roles, baseUrl: url, token, instanceId: 'host',
      modelConnection: () => connected, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
      applyAuthState: () => assert.fail('Unexpected authentication change'),
      fetch: (target, init) => {
        if (typeof init?.body === 'string') assert.equal(init.body.includes(secret), false);
        return fetch(target, init);
      },
    });
    let encrypt = true;
    let onCommit: (() => void) | undefined;
    let commits = 0;
    let notify = 0;
    let beforeLock: (() => void | Promise<void>) | undefined;
    const files = createCredentialFiles({
      root: userData, storageKey: resolveOwnerScopedSecretStorageKey,
      encrypt(value) {
        if (!encrypt) throw new Error('encryption unavailable');
        return Buffer.from(value).reverse();
      },
      withWriter: async (_, run) => {
        await beforeLock?.();
        return withCrossProcessLock(path.join(userData, '.safe-storage.lock'), { label: 'safe-storage' }, async lock => {
          assert.ok(lock.held);
          return run();
        });
      },
      prepare: async () => ({ ok: true }),
      finalize: async () => { commits++; onCommit?.(); return { ok: true }; },
      cancel() {}, notifyXd() { notify++; }, readPreviousXd: () => null,
    });
    type Track = NonNullable<Parameters<typeof registerHostIpcProxies>[0]['trackWebContents']>;
    let track!: Parameters<Track>[0];
    registerHostIpcProxies({
      proxy, entries, trackWebContents(fn) { track = fn; },
      vault: () => ({ serviceProfile: () => resolveAttachedServiceProfile(userData), files, capture(event) {
        const document = track(event.sender);
        return { ...document, document, caller: 'window', ownerScope: owner,
          assertCurrent() { document.signal.throwIfAborted(); } };
      } }),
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
      const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed });
      windows.set(sender, { webContents: sender, kind: kind === 'plugin' ? 'main' : kind, isDestroyed });
      return {
        send: async <T = Record<string, unknown>>(key: string, args: unknown[] = [], senderFrame: MockFrame = frame): Promise<T> =>
          await handlers.get(key)!({ sender, senderFrame }, ...args) as T,
        doc: () => track(sender as unknown as Electron.WebContents),
        navigate: () => sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
        close() { dead = true; sender.emit('destroyed'); windows.delete(sender); },
      };
    }
    const first = openWindow('main');
    const other = openWindow('secondary');
    const file = (id: string) => path.join(userData, 'safe-storage', resolveOwnerScopedSecretStorageKey(id) + '.enc');
    const bytes = () => fs.readFile(file(key), 'utf8');
    const put = (id = key) => first.send(store, [id, secret]);
    assert.equal(await put(), true);
    assert.equal(await bytes(), Buffer.from(secret).reverse().toString('base64'));
    assert.equal(commits, 1);
    const input = { key, profile: captureProfileDirectory(profile).identity, ticket: '' };
    const permit = entries.find(e => e.channel === store)!;
    const issue = await proxy.invoke(permit, [input], first.doc()) as { ticket: string };
    const claim = [{ ...input, ticket: issue.ticket }];
    await assert.rejects(proxy.invoke(permit, claim, other.doc()));
    assert.deepEqual(await proxy.invoke(permit, claim, first.doc()), { ticket: issue.ticket, granted: true });
    await assert.rejects(proxy.invoke(permit, claim, first.doc()));
    assert.equal(await put('api_key'), false);
    assert.equal(await put('mcp_token_hold'), false);
    encrypt = false;
    assert.equal(await put(), false);
    encrypt = true;
    assert.equal(commits, 1);
    beforeLock = () => fs.writeFile(file(key), 'newer');
    assert.equal(await put(), false);
    beforeLock = undefined;
    assert.equal(await bytes(), 'newer');
    assert.deepEqual(await first.send(remove, [key]), { success: true });
    await assert.rejects(bytes(), { code: 'ENOENT' });
    await fs.writeFile(file('api_key'), 'older');
    assert.deepEqual(await first.send(remove, ['api_key']), { success: true });
    assert.equal(notify, 1);
    await assert.rejects(fs.stat(file('api_key')), { code: 'ENOENT' });
    assert.equal(commits, 3);
    beforeLock = () => { connected = { ...stream, id: randomUUID() }; };
    assert.equal(await put(), false);
    connected = stream;
    beforeLock = () => { other.navigate(); };
    assert.equal(await other.send(store, [key, secret]), false);
    assert.equal(commits, 3);
    beforeLock = undefined;
    const closing = openWindow('secondary');
    onCommit = () => closing.close();
    assert.equal(await closing.send(store, [key, secret]), false);
    assert.equal(commits, 4);
    assert.equal(await bytes(), Buffer.from(secret).reverse().toString('base64'));
    onCommit = undefined;
    beforeLock = () => { commitVolatileAppSession('cloud', 'other', true); };
    assert.equal(await put(), false);
    assert.equal(commits, 4);
    sse.stop();
  } finally {
    lifetime.abort();
    process.disconnect?.();
  }
}

void desktop().catch(error => {
  console.error(error);
  process.exit(1);
});
