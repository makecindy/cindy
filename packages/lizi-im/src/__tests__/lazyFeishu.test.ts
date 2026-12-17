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
      start() {
        sdkControl.wsStarted += 1;
        this.socket = { readyState: 1 };
        queueMicrotask(() => { if (!this.closed) this.opts.onReady?.(); });
        return Promise.resolve();
      }
      close() {
        this.closed = true;
        if (this.socket) this.socket.readyState = 3;
        this.socket = null;
        sdkControl.wsClosed += 1;
      }
      getConnectionStatus() { return { state: this.closed ? 'closed' : 'connected' }; }
    },
  };
});

function createMemoryHost(secretMap: Map<string, string>, opts?: { available?: () => boolean; httpPostForm?: IMHost['httpPostForm'] }) {
  const handlers = new Map<string, (payload?: unknown) => unknown>();
  const host: IMHost = {
    paths: { feishuMediaDir: '/tmp/cindy-lazy-feishu-test' },
    secrets: {
      isAvailable: opts?.available ?? (() => true),
      read: (key) => secretMap.get(key) ?? null,
      write: (key, value) => { secretMap.set(key, value); return true; },
      remove: (key) => { secretMap.delete(key); },
    },
    ipc: {
      throwIpcError: (code, message) => { throw new Error(`[${code}] ${message}`); },
      handle: (channel, handler) => { handlers.set(channel, handler); },
      broadcast: () => {},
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
