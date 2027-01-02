import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostIpcDocumentPolicy, HOST_WINDOW_KEY_HEADER, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey, nativeWindowPublicKeySpki } from '../../../../desktop/src/main/hostWindowRoleCore.js';
import { createAnalyticsTransfer } from '../../../../desktop/src/main/product-token-usage/analyticsTransferCore.js';
import { createAnalyticsPreferenceStore } from '../../../../desktop/src/main/analyticsPreferenceStoreCore.js';
import { ANALYTICS_PREFERENCES_IPC as entries } from '../../../../../packages/maker-shared/src/hostIpcEntries/analytics.js';

async function start() {
  const config = once(process, 'message');
  process.send!({ pid: process.pid, key: nativeWindowPublicKey.export({ type: 'spki', format: 'pem' }) });
  const [{ base, owner, token, instanceId, profile, standalone }] = await config as [{
    base: string; token: string; instanceId: string; profile: string; standalone: boolean; owner: HostIpcOwnerStamp;
  }];
  const store = createAnalyticsPreferenceStore(() => join(profile, 'analytics-settings.json'), console);
  let mode = '', apply: object | undefined, sends = 0, armed = 0, published = 0;
  const bridge = createAnalyticsTransfer({
    account: () => owner.dataOwnerId, eligible: () => !standalone,
    async drain() {
      armed = 0;
      if (mode === 'failed') throw new Error('Drain failed');
    },
    resume(check) { check(); assert.equal(armed, 0); armed++; },
    read() {
      const state = store.inspect();
      assert.equal(state.status, 'ready');
      return { ...state.value, analyticsEnabledCustomized: state.customizedKeys.includes('analyticsEnabled'),
        legalTermsUpdateRequired: false, allowed: state.value.analyticsEnabled && state.value.privacyConsentAccepted };
    },
    publish() { published++; },
    async dispatch(call, check) {
      check();
      assert.equal(armed, 1);
      await call();
      sends++;
    },
  });
  const lifetime = new AbortController();
  interface MockFrame { parent: MockFrame | null; isDestroyed(): boolean; url: string; send(): void }
  interface MockWindow { webContents: EventEmitter & { mainFrame: MockFrame; isDestroyed(): boolean }; kind: string; isDestroyed(): boolean }
  const windows = new Map<unknown, MockWindow>();
  const roles = createHostWindowRoles({
    main: () => ([...windows.values()].find(w => w.kind === 'main') ?? null) as unknown as Electron.BrowserWindow | null,
    fromSender: sender => (windows.get(sender) ?? null) as unknown as Electron.BrowserWindow | null,
    secondary: w => (w as unknown as MockWindow).kind === 'secondary',
    trusted: w => windows.get((w as unknown as MockWindow).webContents) === (w as unknown as MockWindow),
    shell: address => address === 'file:///index.html',
  });

  const stream = { instance: instanceId, owner, id: randomUUID(), signal: lifetime.signal };
  const headers = {
    authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': stream.id,
    [HOST_WINDOW_KEY_HEADER]: nativeWindowPublicKeySpki,
    'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
  };
  const ready = Promise.withResolvers<void>();
  const sse = startHostEventStream({
    confirmations: true,
    wallpaperProgress: {
      owner: () => owner, connection: () => stream,
      onReady(port) { roles.ready(port); ready.resolve(); },
    },
    onState: () => {},
    onEvent() {},
    onError: ready.reject,
    open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
  });

  await ready.promise;
  type IpcHandler = (event: { sender: unknown; senderFrame: MockFrame }, ...args: unknown[]) => Promise<unknown>;
  const handlers = new Map<string, IpcHandler>();
  const proxy = createHostIpcProxy({
    windows: roles, baseUrl: base, token, instanceId,
    modelConnection: () => stream, isOwnerBoundaryPending: () => false,
    readOwner: () => ({ ...owner, canEnterApp: true }),
    applyAuthState: () => assert.fail('Unexpected authentication change'),

    documentPolicy: createHostIpcDocumentPolicy(entries),
  });
  type TrackNativeWindow = Parameters<NonNullable<Parameters<typeof registerHostIpcProxies>[0]['trackWebContents']>>[1];
  let trackNativeWindow: TrackNativeWindow | undefined;
  registerHostIpcProxies({
    proxy, entries,
    trackWebContents(_track, trackNative) { trackNativeWindow = trackNative; },
    invoke(_event, entry, args, document) {
      if (mode === 'raw') return proxy.invoke(entry, args, document);
      return bridge.write({ connection: () => stream, scope: () => owner }, document.signal, entry.channel, args, async body => {
        const response = await proxy.invoke(entry, [body], document);
        const step = (body as { step: string }).step;
        if (step === 'drain' && mode === 'disable') {
          mode = 'raw';
          try {
            const stolen = { ...body, step: 'apply', ticket: (response as { ticket: string }).ticket };
            await assert.rejects(second.send(entry.channel, [stolen]), { code: 'PERMISSION_DENIED' });
          } finally { mode = 'disable'; }
        }
        if (step === 'apply') {
          apply = body;
          if (mode === 'close') main.close();
          if (mode === 'disconnect') lifetime.abort();
        }
        if (step === 'finish') {
          if (mode === 'late-close') main.close();
          if (mode === 'late-disconnect') lifetime.abort();
        }
        return response;
      });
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
      parent: null, isDestroyed, send() { assert.fail('Unexpected window event'); },
      url: kind === 'plugin' ? 'file:///plugin.html'
        : 'file:///index.html' + (kind === 'secondary' || kind === 'pretender' ? '?secondaryWindow=1' : ''),
    };
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed });
    windows.set(sender, { webContents: sender, kind: kind === 'plugin' ? 'main' : kind, isDestroyed });
    return {
      sender, frame,
      send: async <T = Record<string, unknown>>(key: string, args: unknown[] = [], senderFrame: MockFrame = frame): Promise<T> =>
        await handlers.get(key)!({ sender, senderFrame }, ...args) as T,

      close() { dead = true; sender.emit('destroyed'); windows.delete(sender); },
    };
  }
  const main = openWindow('main'), second = openWindow('secondary');
  if (standalone) {
    const document = trackNativeWindow?.(main.sender as unknown as Electron.WebContents);
    assert.ok(document && proxy.openRegional);
    await proxy.openRegional(document, {
      contents: main.sender, frame: main.frame, pageGeneration: () => 1,
      watchGone(retire) {
        document.signal.addEventListener('abort', retire, { once: true });
        return () => document.signal.removeEventListener('abort', retire);
      },
    });
  }
  const [resetEntry, setEntry] = entries;
  const key = setEntry.channel;
  process.on('message', async (op: string) => {
    mode = op;
    let reason: string | undefined;
    try {
      if (op === 'quit') {
        await bridge.close();
        lifetime.abort();
        sse.stop();
        process.disconnect!();
        return;
      }
      if (op === 'tick') await Promise.all([bridge.tick(), bridge.tick()]);
      else if (op === 'replay' || op === 'cross') {
        mode = 'raw';
        assert.ok(apply);
        await (op === 'cross' ? second : main).send(key, [apply]);
      } else {
        const value = op === 'reset' ? await second.send(resetEntry.channel) :
          await main.send(key, [op === 'enable']);
        assert.ok(!('ticket' in value));
        assert.equal(value.analyticsEnabled, op === 'enable' || op === 'reset');
      }
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      reason = error instanceof Error ? error.message : String(error);
    }
    process.send!({ ok: reason === undefined, armed, sends, published, ...(reason && { reason }) });
  });
  process.send!('ready');
}

void start();
