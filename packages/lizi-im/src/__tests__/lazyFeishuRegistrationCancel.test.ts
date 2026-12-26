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
  };
});

vi.mock('@larksuiteoapi/node-sdk', async () => {
  sdkControl.loadCalls += 1;
  await sdkControl.gate;
  const defaultHttpInstance = {
    async request() { return { code: 0, data: { message_id: 'om_1' } }; },
    async post(url: string) {
      if (url.endsWith('/tenant_access_token/internal')) {
        return { code: 0, tenant_access_token: 'tok', expire: 3600 };
      }
      return { code: 0, data: { message_id: 'om_2' } };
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
      im = { message: { create: async () => defaultHttpInstance.request() } };
      request() { return defaultHttpInstance.request(); }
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
        queueMicrotask(() => { if (!this.closed) this.opts.onReady?.(); });
      }
      close() {
        if (!this.closed) {
          this.closed = true;
          if (this.socket) this.socket.readyState = 3;
          this.socket = null;
          sdkControl.wsClosed += 1;
        }
      }
      getConnectionStatus() { return { state: this.closed ? 'closed' : 'connected' }; }
    },
  };
});

function createHost(secretMap: Map<string, string>) {
  const handlers = new Map<string, (payload?: unknown) => unknown>();
  const broadcasts: Array<[string, unknown]> = [];
  const host: IMHost = {
    paths: { feishuMediaDir: '/tmp/cindy-lazy-feishu-registration-test' },
    accountScope: {
      capture: () => 1,
      isCurrent: token => token === 1,
      async run(_token, operation) { return operation(); },
    },
    secrets: {
      isAvailable: () => true,
      read: key => secretMap.get(key) ?? null,
      write: (key, value) => { secretMap.set(key, value); return true; },
      remove: key => { secretMap.delete(key); },
    },
    ipc: {
      throwIpcError: (code, message) => { throw new Error(`[${code}] ${message}`); },
      handle: (channel, handler) => { handlers.set(channel, handler); },
      broadcast: (channel, payload) => { broadcasts.push([channel, payload]); },
    },
    httpPostForm: async (_url, form) => form.get('action') === 'begin'
      ? { status: 200, body: { device_code: 'dev_reg', user_code: 'usr_reg', expires_in: 600, interval: 1 } }
      : {
        status: 200,
        body: {
          client_id: 'cli_reg',
          client_secret: 'sec_cli_reg',
          user_info: { open_id: 'ou_reg', tenant_brand: 'feishu' },
        },
      },
    createLogger: () => ({
      trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    }),
  };
  return { host, handlers, broadcasts };
}

it('desktop local registration cancel during cold SDK load does not write credentials or start the connection', async () => {
  const { createFeishuIM } = await import('../feishu/index.js');
  const secrets = new Map<string, string>();
  const { host, handlers } = createHost(secrets);
  const im = createFeishuIM(host, { ipc: true, registerAsDefault: false });
  im.registerIpc();

  const begin = handlers.get('feishuBot:registration-begin')!;
  const cancel = handlers.get('feishuBot:registration-cancel')!;
  vi.useFakeTimers();
  const started = await begin({ service: 'feishu' }) as { ok: boolean; runId: number };
  expect(started).toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();

  await vi.waitFor(() => expect(sdkControl.loadCalls).toBe(1));

  await cancel({ runId: started.runId });
  expect.soft(secrets.get('feishu_bot_app_id')).toBeUndefined();
  expect.soft(secrets.get('feishu_bot_owner_open_id')).toBeUndefined();

  sdkControl.release();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect.soft(im.getStatus().kind).toBe('idle');
  expect.soft(sdkControl.wsConstructed).toBe(0);
  expect.soft(sdkControl.wsStarted).toBe(0);
  expect.soft(secrets.size).toBe(0);
  await im.dispose(true);
}, 15_000);
