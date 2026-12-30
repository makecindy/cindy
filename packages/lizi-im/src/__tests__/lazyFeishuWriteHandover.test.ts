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

type Entry = 'new credentials' | 'owner only' | 'reconnect' | 'registration';
type Interruption = 'pause' | 'host hold' | 'clear' | 'revoke' | 'newer save' | 'older init';
type FeishuIMInstance = Awaited<ReturnType<typeof loadFeishu>>['createFeishuIM'] extends (...args: never[]) => infer R ? R : never;

const entries: Entry[] = ['new credentials', 'owner only', 'reconnect', 'registration'];
const interruptions: Interruption[] = ['pause', 'host hold', 'clear', 'revoke', 'newer save', 'older init'];

async function loadFeishu() {
  return import('../feishu/index.js');
}

function saved(appId: string, owner?: string): Map<string, string> {
  return new Map<string, string>([
    ['feishu_bot_app_id', appId],
    ['feishu_bot_app_secret', `sec_${appId}`],
    ['feishu_bot_service', 'feishu'],
    ...(owner ? [['feishu_bot_owner_open_id', owner] as [string, string]] : []),
  ]);
}

function initialSecrets(entry: Entry): Map<string, string> {
  return entry === 'new credentials' || entry === 'registration' ? saved('cli_old', 'ou_old') : saved('cli_target', 'ou_old');
}

class ArmedSecrets extends Map<string, string> {
  onRead: (() => void) | null = null;
  override get(key: string): string | undefined {
    const armed = this.onRead;
    if (armed && key === 'feishu_bot_app_id') {
      this.onRead = null;
      armed();
    }
    return super.get(key);
  }
}

function registrationHost(secrets: ArmedSecrets) {
  return createMemoryHost(secrets, {
    httpPostForm: async (_url, form) => form.get('action') === 'begin'
      ? { status: 200, body: { device_code: 'dev_reg', user_code: 'usr_reg', expires_in: 600, interval: 1 } }
      : {
        status: 200,
        body: { client_id: 'cli_reg', client_secret: 'sec_cli_reg', user_info: { open_id: 'ou_reg', tenant_brand: 'feishu' } },
      },
  });
}

interface Row {
  readonly name: string;
  readonly entry: Entry;
  readonly interruption: Interruption;
  readonly cached: boolean;
  readonly secrets: ArmedSecrets;
  readonly im: FeishuIMInstance;
  outcome: Promise<unknown>;
  side: Promise<unknown>;
  interrupt(): void;
}

async function startRow(
  createFeishuIM: typeof import('../feishu/index.js').createFeishuIM,
  entry: Entry,
  interruption: Interruption,
  cached: boolean,
): Promise<Row> {
  const secrets = new ArmedSecrets(initialSecrets(entry));
  const registration = entry === 'registration' ? registrationHost(secrets) : null;
  let held = false;
  const im = createFeishuIM((registration ?? createMemoryHost(secrets)).host, {
    ipc: registration !== null,
    registerAsDefault: false,
    requestGuard: {
      signal: new AbortController().signal,
      assertCurrent: () => { if (held) throw new Error('HELD'); },
    },
  });
  let writable = true;
  const guard = () => { if (!writable) throw new Error('REVOKED'); };
  const initializing = interruption === 'older init' ? im.init() : Promise.resolve();
  if (registration) {
    im.registerIpc();
    await registration.handlers.get('feishuBot:registration-begin')!({ service: 'feishu', assertWritable: guard });
  }
  const operation = registration
    ? new Promise<void>((resolve) => {
      secrets.onRead = () => {
        row.interrupt();
        resolve();
      };
    }).then(() => vi.advanceTimersByTimeAsync(0))
    : entry === 'new credentials'
    ? im.saveCredentials({ appId: 'cli_new', appSecret: 'sec_cli_new', service: 'feishu', ownerOpenId: 'ou_new' }, guard)
    : entry === 'owner only'
      ? im.saveCredentials({ appId: 'cli_target', appSecret: 'sec_cli_target', service: 'feishu', ownerOpenId: 'ou_new' }, guard)
      : im.reconnect(guard);
  const row: Row = {
    name: `${cached ? 'cached SDK' : 'first SDK import'} / ${entry} × ${interruption}`,
    entry,
    interruption,
    cached,
    secrets,
    im,
    outcome: operation.then((value) => value, (error: Error) => error.message),
    side: initializing,
    interrupt() {
      if (interruption === 'pause') row.side = Promise.all([row.side, im.pause()]);
      else if (interruption === 'clear') row.side = Promise.all([row.side, im.clearCredentials(() => {})]).then(() => undefined);
      else if (interruption === 'host hold') held = true;
      else if (interruption === 'revoke') writable = false;
      else if (interruption === 'newer save') {
        row.side = im.saveCredentials({ appId: 'cli_newer', appSecret: 'sec_cli_newer', service: 'feishu' }, () => {});
      }
    },
  };
  if (cached && !registration) row.interrupt();
  return row;
}

async function expectRow(row: Row): Promise<void> {
  const side = await row.side;
  const registered = row.entry === 'registration';
  const outcome = registered ? undefined : await row.outcome;
  const status = () => row.im.getStatus().kind;
  const verdict = (expected: unknown) => { if (!registered) expect(outcome, row.name).toEqual(expected); };
  switch (row.interruption) {
    case 'pause':
      verdict({ verdict: 'error' });
      expect(new Map(row.secrets), row.name).toEqual(initialSecrets(row.entry));
      expect(status(), row.name).toBe('idle');
      break;
    case 'clear':
      verdict({ verdict: 'error' });
      expect(row.secrets.size, row.name).toBe(0);
      expect(status(), row.name).toBe('idle');
      break;
    case 'host hold':
    case 'revoke':
      if (!registered) expect(outcome, row.name).toBe(row.interruption === 'revoke' ? 'REVOKED' : 'HELD');
      expect(new Map(row.secrets), row.name).toEqual(initialSecrets(row.entry));
      expect(status(), row.name).toBe('idle');
      break;
    case 'newer save':
      verdict({ verdict: 'error' });
      expect(side, row.name).toEqual({ verdict: 'connected' });
      expect(row.secrets.get('feishu_bot_app_id'), row.name).toBe('cli_newer');
      expect(row.secrets.get('feishu_bot_owner_open_id'), row.name).not.toBe('ou_new');
      await vi.waitFor(() => expect(status(), row.name).toBe('connected'));
      break;
    case 'older init':
      verdict({ verdict: row.cached && row.entry === 'owner only' ? 'pending' : 'connected' });
      expect(new Map(row.secrets), row.name).toEqual(
        row.entry === 'registration' ? saved('cli_reg', 'ou_reg')
          : row.entry === 'new credentials' ? saved('cli_new', 'ou_new')
          : row.entry === 'owner only' ? saved('cli_target', 'ou_new')
            : initialSecrets(row.entry),
      );
      await vi.waitFor(() => expect(status(), row.name).toBe('connected'));
      break;
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(100);
}

it('every credential entry refuses to write or reconnect after pause, a Host hold, clear, revocation, or a newer save at its SDK wait, and an older init never cancels it, on both the first SDK import and the cached SDK', async () => {
  const { createFeishuIM } = await loadFeishu();
  const table = entries.flatMap((entry) => interruptions.map((interruption) => ({ entry, interruption })));
  const rows: Row[] = [];
  vi.useFakeTimers();
  try {
    const coldRows: Row[] = [];
    for (const { entry, interruption } of table) coldRows.push(await startRow(createFeishuIM, entry, interruption, false));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(sdkControl.loadCalls).toBe(1));
    for (const row of coldRows) if (row.entry !== 'registration') row.interrupt();
    sdkControl.release();
    await settle();
    for (const row of coldRows) await expectRow(row);
    rows.push(...coldRows);

    const cachedRows: Row[] = [];
    for (const { entry, interruption } of table) {
      cachedRows.push(await startRow(createFeishuIM, entry, interruption, true));
    }
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    for (const row of cachedRows) await expectRow(row);
    rows.push(...cachedRows);
    expect(sdkControl.loadCalls).toBe(1);
    expect(rows).toHaveLength(entries.length * interruptions.length * 2);
  } finally {
    vi.useRealTimers();
  }
  for (const row of rows) await row.im.dispose(true);
});
