import { expect, it, vi } from 'vitest';
import type { IMHost } from '../types.js';

const sdkControl = vi.hoisted(() => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    gate,
    release,
    loadCalls: 0,
    wsConstructed: 0,
    wsStarted: 0,
    wsClosed: 0,
    outboundRequests: 0,
    wsStartGate: null as Promise<void> | null,
    onWsClose: null as (() => void) | null,
  };
});

vi.mock('@larksuiteoapi/node-sdk', async () => {
  sdkControl.loadCalls += 1;
  await sdkControl.gate;
  const defaultHttpInstance = {
    async request(opts: { signal?: AbortSignal }) {
      if (opts?.signal?.aborted) throw Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' });
      sdkControl.outboundRequests += 1;
      return { code: 0, data: { message_id: `om_${sdkControl.outboundRequests}` } };
    },
    async post(url: string, _data?: unknown, opts?: { signal?: AbortSignal }) {
      if (opts?.signal?.aborted) throw Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' });
      if (url.endsWith('/tenant_access_token/internal')) {
        return { code: 0, tenant_access_token: 'tok', expire: 3600 };
      }
      sdkControl.outboundRequests += 1;
      return { code: 0, data: { message_id: `om_${sdkControl.outboundRequests}` } };
    },
    get: async () => ({ code: 0 }),
    delete: async () => ({ code: 0 }),
    head: async () => ({ code: 0 }),
    options: async () => ({ code: 0 }),
    put: async () => ({ code: 0 }),
    patch: async () => ({ code: 0 }),
  };
  return {
    Domain: { Feishu: 'feishu', Lark: 'lark' },
    LoggerLevel: { info: 3 },
    CTenantAccessToken: 'tenant_access_token',
    defaultHttpInstance,
    EventDispatcher: class {
      register() { return this; }
    },
    Client: class {
      tokenManager = { getTenantAccessToken: async () => 'tok' };
      im = {
        message: {
          create: async () => defaultHttpInstance.request({}),
        },
      };
      request(opts: { signal?: AbortSignal }) { return defaultHttpInstance.request(opts); }
    },
    WSClient: class {
      private readonly opts: { onReady?: () => void };
      private closed = false;
      private socket: { readyState: number } | null = null;
      wsConfig = {
        getWS: () => ({ pingInterval: 30000, reconnectInterval: 10000, reconnectNonce: 5000 }),
        updateWs: () => {},
        getWSInstance: () => this.socket,
      };
      isConnecting = false;
      constructor(opts: { onReady?: () => void }) {
        this.opts = opts;
        sdkControl.wsConstructed += 1;
      }
      async start() {
        sdkControl.wsStarted += 1;
        this.socket = { readyState: 1 };
        const startGate = sdkControl.wsStartGate;
        if (startGate) await startGate;
        queueMicrotask(() => { if (!this.closed) this.opts.onReady?.(); });
      }
      close() {
        if (!this.closed) {
          this.closed = true;
          if (this.socket) this.socket.readyState = 3;
          this.socket = null;
          sdkControl.wsClosed += 1;
          sdkControl.onWsClose?.();
        }
      }
      getConnectionStatus() { return { state: this.closed ? 'closed' : 'connected' }; }
    },
  };
});

function createMemoryHost(
  secretMap: Map<string, string>,
  opts?: {
    available?: () => boolean;
    httpPostForm?: IMHost['httpPostForm'];
    onRemove?: (key: string) => void;
    onBroadcast?: (channel: string, payload: unknown) => void;
  },
) {
  const handlers = new Map<string, (payload?: unknown) => unknown>();
  const host: IMHost = {
    paths: { feishuMediaDir: '/tmp/cindy-lazy-feishu-test' },
    secrets: {
      isAvailable: opts?.available ?? (() => true),
      read: (key) => secretMap.get(key) ?? null,
      write: (key, value) => { secretMap.set(key, value); return true; },
      remove: (key) => { opts?.onRemove?.(key); secretMap.delete(key); },
    },
    ipc: {
      throwIpcError: (code, message) => { throw new Error(`[${code}] ${message}`); },
      handle: (channel, handler) => { handlers.set(channel, handler); },
      broadcast: (channel, payload) => { opts?.onBroadcast?.(channel, payload); },
    },
    httpPostForm: opts?.httpPostForm ?? (async () => ({ status: 200, body: {} })),
    createLogger: () => ({
      trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    }),
  };
  return { host, handlers };
}

it('defers the Feishu SDK until start and honors stop, hold, revoke, switch, and retakeover during its first import', async () => {
  const imMod = await import('@cindy/im');
  expect(imMod.createIM).toBeTypeOf('function');
  expect(sdkControl.loadCalls).toBe(0);

  const { createFeishuIM } = await import('../feishu/index.js');
  const wsClient = await import('../feishu/wsClient.js');
  expect(sdkControl.loadCalls).toBe(0);
  const stoppedStart = wsClient.start({ appId: 'cli_stop', appSecret: 'sec', service: 'feishu' });

  const heldSecrets = new Map<string, string>();
  const { host: heldHost } = createMemoryHost(heldSecrets);
  let heldWritable = true;
  const heldAbort = new AbortController();
  const heldIm = createFeishuIM(heldHost, {
    ipc: false,
    registerAsDefault: false,
    requestGuard: {
      signal: heldAbort.signal,
      assertCurrent: () => { if (!heldWritable) throw new Error('HELD'); },
    },
  });
  const heldSave = heldIm.saveCredentials(
    { appId: 'cli_held', appSecret: 'sec_held', service: 'feishu' },
    () => { if (!heldWritable) throw new Error('HELD'); },
  );

  const revokedSecrets = new Map<string, string>();
  const { host: revokedHost } = createMemoryHost(revokedSecrets);
  const revokedIm = createFeishuIM(revokedHost, { ipc: false, registerAsDefault: false });
  const revokedSave = revokedIm.saveCredentials(
    { appId: 'cli_revoked', appSecret: 'sec_revoked', service: 'feishu' },
    () => {},
  );

  const retakeSecrets = new Map<string, string>([
    ['feishu_bot_app_id', 'cli_retake'],
    ['feishu_bot_app_secret', 'sec_retake'],
    ['feishu_bot_service', 'feishu'],
  ]);
  const { host: retakeHost } = createMemoryHost(retakeSecrets);
  const oldAbort = new AbortController();
  const oldIm = createFeishuIM(retakeHost, {
    ipc: false,
    registerAsDefault: false,
    requestGuard: { signal: oldAbort.signal, assertCurrent: () => oldAbort.signal.throwIfAborted() },
  });
  const newAbort = new AbortController();
  const newIm = createFeishuIM(retakeHost, {
    ipc: false,
    registerAsDefault: false,
    requestGuard: { signal: newAbort.signal, assertCurrent: () => newAbort.signal.throwIfAborted() },
  });
  const oldInit = oldIm.init();

  await vi.waitFor(() => expect(sdkControl.loadCalls).toBe(1));

  await wsClient.stop({ announceOffline: false, keepStatus: true });
  heldWritable = false;
  await revokedIm.clearCredentials(() => {});
  oldAbort.abort();
  await oldIm.dispose(true);
  const newInit = newIm.init();

  sdkControl.release();

  await expect(stoppedStart).resolves.toBe('error');
  await expect(heldSave).rejects.toThrow('HELD');
  await expect(revokedSave).resolves.toEqual({ verdict: 'error' });
  await oldInit;
  await newInit;

  expect(wsClient.getCurrentStatus()).toBe('idle');
  expect(heldSecrets.size).toBe(0);
  expect(revokedSecrets.size).toBe(0);
  expect(oldIm.getStatus().kind).toBe('idle');
  expect(newIm.getStatus().kind).toBe('connected');
  expect(sdkControl.wsConstructed).toBe(1);
  expect(sdkControl.wsStarted).toBe(1);

  await newIm.dispose(true);
  await heldIm.dispose();
  await revokedIm.dispose();
});

it('preserves owner and card bindings in isolated storage when cancelled registration rollback is revoked, and clears them once after stop when authorized', async () => {
  const { createFeishuIM } = await import('../feishu/index.js');

  vi.useFakeTimers();
  try {
    for (const rollbackAllowed of [false, true]) {
      const secrets = new Map<string, string>();
      const events: string[] = [];
      const statusBroadcasts: unknown[] = [];
      let releaseStart!: () => void;
      const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
      sdkControl.wsStartGate = startGate;
      sdkControl.onWsClose = () => { events.push('ws.close'); };
      const closedBefore = sdkControl.wsClosed;

      const appId = rollbackAllowed ? 'cli_rb_real_ok' : 'cli_rb_real_revoked';
      const ownerId = rollbackAllowed ? 'ou_rb_real_ok' : 'ou_rb_real_revoked';
      const { host, handlers } = createMemoryHost(secrets, {
        available: () => true,
        onRemove: (key) => { events.push(`remove:${key}`); },
        onBroadcast: (channel, payload) => {
          if (channel === 'feishuBot:status-change') statusBroadcasts.push(payload);
        },
        httpPostForm: async (_url, form) => {
          if (form.get('action') === 'begin') {
            return {
              status: 200,
              body: { device_code: `dev_${appId}`, user_code: `usr_${appId}`, expires_in: 600, interval: 1 },
            };
          }
          return {
            status: 200,
            body: {
              client_id: appId,
              client_secret: `sec_${appId}`,
              user_info: { open_id: ownerId, tenant_brand: 'feishu' },
            },
          };
        },
      });

      const im = createFeishuIM(host, { ipc: true, registerAsDefault: false });
      im.registerIpc();

      let runOpen = true;
      const begin = handlers.get('feishuBot:registration-begin')!;
      const cancel = handlers.get('feishuBot:registration-cancel')!;
      await expect(Promise.resolve(begin({
        service: 'feishu',
        assertWritable: () => { if (!runOpen) throw new Error('RUN_CANCELLED'); },
        assertRollback: () => { if (!rollbackAllowed) throw new Error('GUARD_RETIRED'); },
      }))).resolves.toMatchObject({ ok: true });

      await vi.advanceTimersByTimeAsync(1000);
      expect(secrets.get('feishu_bot_app_id')).toBe(appId);
      expect(secrets.get('feishu_bot_owner_open_id')).toBe(ownerId);
      secrets.set('feishu_bot_card_binding', `card_binding_${appId}`);
      events.length = 0;

      runOpen = false;
      await cancel({});
      releaseStart();
      await vi.runAllTimersAsync();

      expect(sdkControl.wsClosed).toBe(closedBefore + 1);
      expect(im.getStatus().kind).toBe('idle');

      if (rollbackAllowed) {
        expect(secrets.get('feishu_bot_app_id')).toBeUndefined();
        expect(secrets.get('feishu_bot_app_secret')).toBeUndefined();
        expect(secrets.get('feishu_bot_service')).toBeUndefined();
        expect(secrets.get('feishu_bot_owner_open_id')).toBeUndefined();
        expect(secrets.get('feishu_bot_card_binding')).toBeUndefined();
        expect(im.getOwnerOpenId()).toBeNull();
        const closeIndex = events.indexOf('ws.close');
        const firstRemoveIndex = events.findIndex((e) => e.startsWith('remove:'));
        expect(closeIndex).toBeGreaterThanOrEqual(0);
        expect(firstRemoveIndex).toBeGreaterThan(closeIndex);
        expect(statusBroadcasts.at(-1)).toMatchObject({ status: 'idle', botAppId: null, ownerOpenId: null });
      } else {
        expect(secrets.get('feishu_bot_app_id')).toBe(appId);
        expect(secrets.get('feishu_bot_app_secret')).toBe(`sec_${appId}`);
        expect(secrets.get('feishu_bot_service')).toBe('feishu');
        expect(secrets.get('feishu_bot_owner_open_id')).toBe(ownerId);
        expect(secrets.get('feishu_bot_card_binding')).toBe(`card_binding_${appId}`);
        expect(im.getOwnerOpenId()).toBe(ownerId);
        expect(events.filter((e) => e.startsWith('remove:'))).toEqual([]);
      }

      sdkControl.wsStartGate = null;
      sdkControl.onWsClose = null;
      await im.dispose(true);
    }
  } finally {
    sdkControl.wsStartGate = null;
    sdkControl.onWsClose = null;
    vi.useRealTimers();
  }
});
