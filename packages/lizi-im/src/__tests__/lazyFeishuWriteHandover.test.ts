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

it('discards credential saves, reconnects, and owner replacements that lose pause, write authority, or registration during the first SDK import, without persisting the owner or reconnecting', async () => {
  const { createFeishuIM } = await import('../feishu/index.js');
  const saved = (appId: string, owner?: string) => new Map<string, string>([
    ['feishu_bot_app_id', appId],
    ['feishu_bot_app_secret', `sec_${appId}`],
    ['feishu_bot_service', 'feishu'],
    ...(owner ? [['feishu_bot_owner_open_id', owner] as [string, string]] : []),
  ]);

  const pausedSaveSecrets = new Map<string, string>();
  const pausedSaveIm = createFeishuIM(createMemoryHost(pausedSaveSecrets).host, { ipc: false, registerAsDefault: false });
  const pausedSave = pausedSaveIm.saveCredentials({ appId: 'cli_paused', appSecret: 'sec_paused', service: 'feishu' }, () => {});

  const pausedReconnectSecrets = saved('cli_paused_reconnect');
  const pausedReconnectIm = createFeishuIM(createMemoryHost(pausedReconnectSecrets).host, { ipc: false, registerAsDefault: false });
  const pausedReconnect = pausedReconnectIm.reconnect(() => {});

  const pausedOwnerSecrets = saved('cli_owner_paused', 'ou_paused_old');
  const pausedOwnerIm = createFeishuIM(createMemoryHost(pausedOwnerSecrets).host, { ipc: false, registerAsDefault: false });
  const pausedOwnerSave = pausedOwnerIm.saveCredentials(
    { appId: 'cli_owner_paused', appSecret: 'sec_cli_owner_paused', service: 'feishu', ownerOpenId: 'ou_paused_new' },
    () => {},
  );

  let writable = true;
  const revokedSecrets = saved('cli_owner_revoked', 'ou_revoked_old');
  const revokedIm = createFeishuIM(createMemoryHost(revokedSecrets).host, { ipc: false, registerAsDefault: false });
  const revokedSave = revokedIm.saveCredentials(
    { appId: 'cli_owner_revoked', appSecret: 'sec_cli_owner_revoked', service: 'feishu', ownerOpenId: 'ou_revoked_new' },
    () => { if (!writable) throw new Error('REVOKED'); },
  );
  const revokedOutcome = revokedSave.then(() => 'saved', (error: Error) => error.message);

  vi.useFakeTimers();
  let cancelledIm: ReturnType<typeof createFeishuIM> | undefined;
  const cancelledSecrets = saved('cli_owner_cancelled', 'ou_cancelled_old');
  try {
    const { host, handlers } = createMemoryHost(cancelledSecrets, {
      httpPostForm: async (_url, form) => form.get('action') === 'begin'
        ? { status: 200, body: { device_code: 'dev_cancelled', user_code: 'usr_cancelled', expires_in: 600, interval: 1 } }
        : {
          status: 200,
          body: {
            client_id: 'cli_owner_cancelled',
            client_secret: 'sec_cli_owner_cancelled',
            user_info: { open_id: 'ou_cancelled_new', tenant_brand: 'feishu' },
          },
        },
    });
    cancelledIm = createFeishuIM(host, { ipc: true, registerAsDefault: false });
    cancelledIm.registerIpc();
    let runOpen = true;
    await expect(Promise.resolve(handlers.get('feishuBot:registration-begin')!({
      service: 'feishu',
      assertWritable: () => { if (!runOpen) throw new Error('RUN_CANCELLED'); },
    }))).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sdkControl.loadCalls).toBe(1);

    await pausedSaveIm.pause();
    await pausedReconnectIm.pause();
    await pausedOwnerIm.pause();
    writable = false;
    runOpen = false;
    await handlers.get('feishuBot:registration-cancel')!({});

    sdkControl.release();
    await vi.runAllTimersAsync();
  } finally {
    vi.useRealTimers();
  }

  await expect(pausedSave).resolves.toEqual({ verdict: 'error' });
  await expect(pausedReconnect).resolves.toEqual({ verdict: 'error' });
  await expect(pausedOwnerSave).resolves.toEqual({ verdict: 'error' });
  await expect(revokedOutcome).resolves.toBe('REVOKED');

  expect(pausedSaveSecrets.size).toBe(0);
  expect(pausedReconnectSecrets).toEqual(saved('cli_paused_reconnect'));
  expect(pausedOwnerSecrets).toEqual(saved('cli_owner_paused', 'ou_paused_old'));
  expect(pausedOwnerIm.getOwnerOpenId()).not.toBe('ou_paused_new');
  expect(revokedSecrets).toEqual(saved('cli_owner_revoked', 'ou_revoked_old'));
  expect(revokedIm.getOwnerOpenId()).not.toBe('ou_revoked_new');
  expect(cancelledSecrets).toEqual(saved('cli_owner_cancelled', 'ou_cancelled_old'));
  expect(cancelledIm.getOwnerOpenId()).not.toBe('ou_cancelled_new');
  for (const im of [pausedSaveIm, pausedReconnectIm, pausedOwnerIm, revokedIm, cancelledIm]) expect(im.getStatus().kind).toBe('idle');
  expect(sdkControl.wsConstructed).toBe(0);

  for (const im of [pausedSaveIm, pausedReconnectIm, pausedOwnerIm, revokedIm, cancelledIm]) await im.dispose(true);
});
