import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFeishuSdk } from '../sdk.js';

import { feishuEvents } from '../events.js';
import { messages as transportMessages } from '../messages.js';

interface CapturingLogger {
  info: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

interface MockSdkOptions {
  logger: CapturingLogger;
  domain?: string;
  wsConfig?: {
    pingTimeout?: number;
  };
  onReady?: () => void;
  onError?: (error: Error) => void;
  onReconnecting?: () => void;
  onReconnected?: () => void;
}

type EventHandler = (data: unknown) => Promise<unknown> | unknown;

const mocks = {
  options: [] as MockSdkOptions[],
  wsConfigs: [] as Array<{
    values: Record<string, unknown>;
    getWS: () => Record<string, unknown>;
    updateWs: (patch: Record<string, unknown>) => void;
  }>,
  start: vi.fn(async () => undefined),
  close: vi.fn(),
  connectionStatus: vi.fn(() => ({ state: 'connected' })),
  bindClient: vi.fn(),
  unbindClient: vi.fn(),
  getBoundClient: vi.fn(() => null),
  sendText: vi.fn(),
  firstAllowed: vi.fn<() => string | null>(() => null),
  readOwnerOpenId: vi.fn<() => string | null>(() => null),
  clearOwner: vi.fn(),
  checkOwner: vi.fn(() => true),
  tryClaimOwner: vi.fn(() => false),
  eventHandlers: {} as Record<string, EventHandler>,
  log: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
};

vi.doMock('@larksuiteoapi/node-sdk', () => ({
  WSClient: class {
    readonly start = mocks.start;
    readonly close = mocks.close;
    readonly getConnectionStatus = mocks.connectionStatus;
    readonly wsConfig: {
      values: Record<string, unknown>;
      getWS: () => Record<string, unknown>;
      updateWs: (patch: Record<string, unknown>) => void;
    };

    constructor(options: MockSdkOptions) {
      mocks.options.push(options);
      const values: Record<string, unknown> = {
        pingInterval: 120_000,
        reconnectInterval: 120_000,
        reconnectNonce: 30_000,
        reconnectCount: -1,
        autoReconnect: true,
      };
      this.wsConfig = {
        values,
        getWS: () => values,
        updateWs: (patch: Record<string, unknown>) => {
          Object.assign(values, patch);
        },
      };
      mocks.wsConfigs.push(this.wsConfig);
    }
  },
  EventDispatcher: class {
    register(handlers: Record<string, EventHandler>): this {
      mocks.eventHandlers = handlers;
      return this;
    }
  },
  LoggerLevel: { info: 'info' },
  Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' },
}));

vi.doMock('../outbound.js', () => ({
  bindClient: mocks.bindClient,
  unbindClient: mocks.unbindClient,
  retireOtherAccountCards: vi.fn(),
  isRetiredCardLane: vi.fn(() => false),
  getBoundClient: mocks.getBoundClient,
  getAccountEpoch: () => 1,
  sendText: mocks.sendText,
  sendDirectText: mocks.sendText,
}));

vi.doMock('../ownerGuard.js', () => ({
  firstAllowed: mocks.firstAllowed,
  clear: mocks.clearOwner,
  check: mocks.checkOwner,
  tryClaimOwner: mocks.tryClaimOwner,
}));

vi.doMock('../storage.js', () => ({
  ownerBindingRevision: () => 0,
  readOwnerOpenId: mocks.readOwnerOpenId,
}));

vi.doMock('../moduleScope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../moduleScope.js')>()),
  getLog: () => mocks.log,
}));

let wsClient: typeof import('../wsClient.js');

const credentials = {
  appId: 'cli_conflict_test',
  appSecret: 'secret',
  service: 'feishu' as const,
};

function latestClient() {
  const options = mocks.options.at(-1);
  if (!options) throw new Error('expected WSClient to be constructed');
  return {
    options,
    wsConfig: mocks.wsConfigs.at(-1)!,
    logger: options.logger,
    start: mocks.start,
    close: mocks.close,
  };
}

beforeEach(async () => {
  await wsClient.stop({ announceOffline: false, reason: 'test-reset' });
  mocks.options.length = 0;
  mocks.wsConfigs.length = 0;
  mocks.eventHandlers = {};
  vi.clearAllMocks();
  mocks.connectionStatus.mockReturnValue({ state: 'connected' });
  mocks.firstAllowed.mockReturnValue(null);
  mocks.readOwnerOpenId.mockReturnValue(null);
});

afterEach(async () => {
  await wsClient.stop({ announceOffline: false, reason: 'test-cleanup' });
});

beforeAll(async () => {
  await loadFeishuSdk();
  wsClient = await import('../wsClient.js');
});

afterAll(() => {
  vi.doUnmock('@larksuiteoapi/node-sdk');
  vi.doUnmock('../outbound.js');
  vi.doUnmock('../ownerGuard.js');
  vi.doUnmock('../storage.js');
  vi.doUnmock('../moduleScope.js');
});

describe('Feishu WebSocket conflict handling', () => {
  it('does not treat an SDK ready log as recovery while its socket is retrying', async () => {
    vi.useFakeTimers();
    try {
      const connecting = wsClient.start(credentials, { announceLifecycle: false });
      mocks.connectionStatus.mockReturnValue({ state: 'reconnecting' });
      latestClient().logger.info('[ws]', 'ws client ready');
      expect(wsClient.getCurrentStatus()).not.toBe('connected');
      await vi.advanceTimersByTimeAsync(8_000);
      await expect(connecting).resolves.toBe('error');
    } finally {
      await wsClient.stop({ announceOffline: false });
      vi.useRealTimers();
    }
  });

  it('retries a rejected SDK start even after a later ordinary error', async () => {
    vi.useFakeTimers();
    mocks.start.mockRejectedValueOnce(new Error('network down'));
    try {
      await expect(wsClient.start(credentials, { announceLifecycle: false })).resolves.toBe('error');
      latestClient().options.onError?.(new Error('socket closed'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mocks.start).toHaveBeenCalledTimes(2);
      latestClient().options.onReady?.();
      expect(wsClient.getCurrentStatus()).toBe('connected');
    } finally {
      await wsClient.stop({ announceOffline: false });
      vi.useRealTimers();
    }
  });

  it.each(['recover', 'stop', 'auth', 'system-busy', 'forbidden'])('handles exhausted SDK retries: %s', async (outcome) => {
    vi.useFakeTimers();
    try {
      const connecting = wsClient.start(credentials, { announceLifecycle: false });
      const client = latestClient();
      client.options.onError?.(new Error(
        outcome === 'auth' ? 'pullConnectConfig failed: code=514, msg=invalid credentials'
          : outcome === 'system-busy' ? 'pullConnectConfig failed: code=1, msg=system busy'
            : outcome === 'forbidden' ? 'pullConnectConfig failed: code=403, msg=forbidden'
              : 'WebSocket reconnect exhausted after 3 attempts'));
      if (outcome === 'recover' || outcome === 'stop') client.options.onError?.(new Error('socket closed'));
      await connecting;
      if (outcome === 'stop') await wsClient.stop({ announceOffline: false });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.start).toHaveBeenCalledTimes(['recover', 'system-busy', 'forbidden'].includes(outcome) ? 2 : 1);
      if (['recover', 'system-busy', 'forbidden'].includes(outcome)) {
        client.options.onReady?.();
        expect(wsClient.getCurrentStatus()).toBe('connected');
      }
    } finally {
      await wsClient.stop({ announceOffline: false });
      vi.useRealTimers();
    }
  });

  it.each(['onReady', 'onReconnected'] as const)(
    'recovers after startup timeout via %s and ignores callbacks after stop',
    async (callback) => {
      vi.useFakeTimers();
      const onStatus = vi.fn();
      feishuEvents.on('status', onStatus);
      try {
        const connecting = wsClient.start(credentials, {
          announceLifecycle: false,
        });
        const sdkClient = latestClient();
        await vi.advanceTimersByTimeAsync(8000);
        await expect(connecting).resolves.toBe('error');
        expect(wsClient.getCurrentStatus()).toBe('error');
        expect(wsClient.getCurrentError()).toContain('Timed out');

        sdkClient.options.onReconnecting?.();
        expect(wsClient.getCurrentStatus()).toBe('reconnecting');
        sdkClient.options[callback]?.();
        expect(wsClient.getCurrentStatus()).toBe('connected');
        expect(wsClient.getCurrentError()).toBeUndefined();
        expect(onStatus).toHaveBeenLastCalledWith(
          expect.objectContaining({
            status: 'connected',
            error: undefined,
          }),
        );

        await wsClient.stop({ announceOffline: false });
        sdkClient.options[callback]?.();
        expect(wsClient.getCurrentStatus()).toBe('idle');
      } finally {
        feishuEvents.off('status', onStatus);
        vi.useRealTimers();
      }
    },
  );

  it('does not overwrite a ready callback with an earlier failed startup verdict', async () => {
    const connecting = wsClient.start(credentials, {
      announceLifecycle: false,
    });
    const sdkClient = latestClient();
    sdkClient.options.onError?.(new Error('connect ETIMEDOUT'));
    sdkClient.options.onReady?.();
    await expect(connecting).resolves.toBe('connected');
    expect(wsClient.getCurrentStatus()).toBe('connected');
  });

  it('maps exceed_conn_limit during initial connection to conflict and closes the socket', async () => {
    const onConflict = vi.fn();
    feishuEvents.on('conflict', onConflict);

    try {
      const connecting = wsClient.start(credentials, {
        announceLifecycle: false,
      });
      const sdkClient = latestClient();

      sdkClient.options.onError?.(
        new Error('pullConnectConfig failed: code=1000040350, msg=exceed_conn_limit'),
      );
      sdkClient.options.onReady?.();
      expect(wsClient.getCurrentStatus()).not.toBe('connected');

      await expect(connecting).resolves.toBe('conflict');
      expect(wsClient.getCurrentStatus()).toBe('conflict');
      expect(sdkClient.close).toHaveBeenCalledWith({ force: true });
      expect(onConflict).toHaveBeenCalledOnce();
      expect(onConflict).toHaveBeenCalledWith({ appId: credentials.appId });
    } finally {
      feishuEvents.off('conflict', onConflict);
    }
  });

  it('revokes an already-ready connection when a late conflict signal arrives', async () => {
    const onConflict = vi.fn();
    feishuEvents.on('conflict', onConflict);

    try {
      const connecting = wsClient.start(credentials, {
        announceLifecycle: false,
      });
      const sdkClient = latestClient();
      sdkClient.options.onReady?.();

      await expect(connecting).resolves.toBe('connected');
      expect(wsClient.getCurrentStatus()).toBe('connected');

      sdkClient.options.onError?.(new Error('exceed_conn_limit'));

      await vi.waitFor(() => {
        expect(wsClient.getCurrentStatus()).toBe('conflict');
        expect(onConflict).toHaveBeenCalledOnce();
      });
      expect(sdkClient.close).toHaveBeenCalledWith({ force: true });
      expect(onConflict).toHaveBeenCalledWith({ appId: credentials.appId });
    } finally {
      feishuEvents.off('conflict', onConflict);
    }
  });

  it('keeps SDK error-log parsing as a conflict fallback', async () => {
    const connecting = wsClient.start(credentials, {
      announceLifecycle: false,
    });
    const sdkClient = latestClient();

    sdkClient.logger.error('[ws]', 'code: 1000040350, exceed_conn_limit');

    await expect(connecting).resolves.toBe('conflict');
    expect(wsClient.getCurrentStatus()).toBe('conflict');
    expect(sdkClient.close).toHaveBeenCalledWith({ force: true });
  });
});

describe('Feishu owner binding updates', () => {
  it('falls back to the persisted owner before the in-memory guard is loaded', async () => {
    mocks.firstAllowed.mockReturnValue(null);
    mocks.readOwnerOpenId.mockReturnValue('ou_persisted_owner');
    const onStatus = vi.fn();
    feishuEvents.on('status', onStatus);

    try {
      const connecting = wsClient.start(credentials, {
        announceLifecycle: false,
      });
      latestClient().options.onReady?.();
      await expect(connecting).resolves.toBe('connected');

      expect(onStatus).toHaveBeenLastCalledWith({
        status: 'connected',
        error: undefined,
        botAppId: credentials.appId,
        ownerOpenId: 'ou_persisted_owner',
      });
    } finally {
      feishuEvents.off('status', onStatus);
    }
  });

  it('emits the claimed owner after the first valid p2p message', async () => {
    mocks.tryClaimOwner.mockReturnValueOnce(true);
    mocks.firstAllowed.mockReturnValueOnce(null).mockReturnValue('ou_new_owner');
    mocks.sendText.mockResolvedValueOnce({ messageId: 'welcome-message' });
    const onStatus = vi.fn();

    try {
      const connecting = wsClient.start(credentials, {
        announceLifecycle: false,
      });
      latestClient().options.onReady?.();
      await expect(connecting).resolves.toBe('connected');
      feishuEvents.on('status', onStatus);

      const handleMessage = mocks.eventHandlers['im.message.receive_v1'];
      expect(handleMessage).toBeDefined();
      await handleMessage?.({
        sender: { sender_id: { open_id: 'ou_new_owner' } },
        message: {
          message_id: 'om_first',
          chat_id: 'oc_owner_chat',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'hello' }),
        },
      });

      expect(onStatus).toHaveBeenCalledOnce();
      expect(onStatus).toHaveBeenCalledWith({
        status: 'connected',
        error: undefined,
        botAppId: credentials.appId,
        ownerOpenId: 'ou_new_owner',
      });
    } finally {
      feishuEvents.off('status', onStatus);
    }
  });

  it('keeps the active socket and owner when teardown loses its write admission', async () => {
    mocks.firstAllowed.mockReturnValue('ou_previous_owner');
    const connecting = wsClient.start(credentials, { announceLifecycle: false });
    latestClient().options.onReady?.();
    await expect(connecting).resolves.toBe('connected');
    const refused = new Error('stale owner generation');
    const beforeTeardown = vi.fn(() => { throw refused; });
    const afterTeardown = vi.fn();
    const stop = wsClient.stop({ clearOwnerBeforeIdle: true, beforeTeardown, afterTeardown });
    await expect(stop).rejects.toBe(refused);
    expect(beforeTeardown).toHaveBeenCalledOnce();
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.clearOwner).not.toHaveBeenCalled();
    expect(afterTeardown).not.toHaveBeenCalled();
    expect(wsClient.getCurrentStatus()).toBe('connected');
  });

  it('retries closing the original socket when the SDK refuses teardown', async () => {
    const connecting = wsClient.start(credentials, { announceLifecycle: false });
    latestClient().options.onReady?.();
    await expect(connecting).resolves.toBe('connected');
    const refused = new Error('socket close failed');
    mocks.close.mockImplementationOnce(() => { throw refused; });
    const afterTeardown = vi.fn();
    const options = { announceOffline: false, afterTeardown, clearOwnerBeforeIdle: true };
    await expect(wsClient.stop(options)).rejects.toBe(refused);
    expect(mocks.unbindClient).not.toHaveBeenCalled();
    expect(mocks.clearOwner).not.toHaveBeenCalled();
    expect(afterTeardown).not.toHaveBeenCalled();
    await wsClient.stop(options);
    expect(mocks.close).toHaveBeenCalledTimes(2);
    expect(afterTeardown).toHaveBeenCalledOnce();
    expect(wsClient.getCurrentStatus()).toBe('idle');
  });

  it('commits guarded teardown without waiting for the lifecycle notice', async () => {
    mocks.firstAllowed.mockReturnValue('ou_previous_owner');
    const connecting = wsClient.start(credentials, { announceLifecycle: false });
    latestClient().options.onReady?.();
    await expect(connecting).resolves.toBe('connected');
    const afterTeardown = vi.fn(() => expect(mocks.close).toHaveBeenCalledOnce());
    const notice = Promise.withResolvers<{ messageId: string }>();
    mocks.sendText.mockReturnValueOnce(notice.promise);
    const stop = wsClient.stop({
      beforeTeardown: () => expect(mocks.close).not.toHaveBeenCalled(),
      afterTeardown,
    });
    expect(afterTeardown).toHaveBeenCalledOnce();
    await stop;
    expect(mocks.sendText).toHaveBeenCalledWith('ou_previous_owner', transportMessages.lifecycle.offline);
    expect(wsClient.getCurrentStatus()).toBe('idle');
    notice.resolve({ messageId: 'om_offline' });
  });

  it('clears the owner before broadcasting the credentials-cleared idle state', async () => {
    mocks.firstAllowed.mockReturnValue('ou_previous_owner');
    mocks.clearOwner.mockImplementationOnce(() => {
      mocks.firstAllowed.mockReturnValue(null);
    });
    const connecting = wsClient.start(credentials, {
      announceLifecycle: false,
    });
    latestClient().options.onReady?.();
    await expect(connecting).resolves.toBe('connected');
    const onStatus = vi.fn();
    feishuEvents.on('status', onStatus);

    try {
      await wsClient.stop({
        announceOffline: false,
        clearOwnerBeforeIdle: true,
        reason: 'credentials-cleared',
      });

      expect(mocks.clearOwner).toHaveBeenCalledOnce();
      expect(onStatus).toHaveBeenLastCalledWith({
        status: 'idle',
        error: undefined,
        botAppId: null,
        ownerOpenId: null,
      });
    } finally {
      feishuEvents.off('status', onStatus);
    }
  });

  it('does not carry an old binding offline notice into a replacement app', async () => {
    mocks.firstAllowed.mockReturnValue('ou_previous_owner');
    mocks.clearOwner.mockImplementationOnce(() => {
      mocks.firstAllowed.mockReturnValue(null);
    });
    mocks.sendText.mockResolvedValue({ messageId: 'om_lifecycle' });

    const connecting = wsClient.start(credentials, {
      announceLifecycle: false,
    });
    latestClient().options.onReady?.();
    await expect(connecting).resolves.toBe('connected');
    await wsClient.stop({
      clearOwnerBeforeIdle: true,
      reason: 'credentials-replaced',
    });

    mocks.tryClaimOwner.mockImplementationOnce(() => {
      mocks.firstAllowed.mockReturnValue('ou_replacement_owner');
      return true;
    });
    const replacementCredentials = {
      appId: 'cli_replacement',
      appSecret: 'replacement-secret',
      service: 'feishu' as const,
    };
    const replacementConnecting = wsClient.start(replacementCredentials, {
      announceLifecycle: false,
    });
    latestClient().options.onReady?.();
    await expect(replacementConnecting).resolves.toBe('connected');

    await mocks.eventHandlers['im.message.receive_v1']?.({
      sender: { sender_id: { open_id: 'ou_replacement_owner' } },
      message: {
        message_id: 'om_first_replacement',
        chat_id: 'oc_replacement',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'hello' }),
      },
    });

    expect(mocks.sendText).not.toHaveBeenCalledWith(
      'ou_replacement_owner',
      transportMessages.lifecycle.offlineNotice,
    );
  });
});

describe('IM service routing', () => {
  it('enables tightened SDK ping watchdog and bounded timing caps for Feishu connections', async () => {
    const connecting = wsClient.start(credentials, {
      announceLifecycle: false,
    });
    const sdkClient = latestClient();

    expect(sdkClient.options.wsConfig).toEqual({ pingTimeout: 15 });
    expect(sdkClient.wsConfig.getWS()).toMatchObject({
      pingInterval: 30_000,
      reconnectInterval: 15_000,
      reconnectNonce: 5_000,
    });

    sdkClient.wsConfig.updateWs({
      connectUrl: 'wss://msg-frontier.feishu.cn/ws',
      pingInterval: 270_000,
      reconnectInterval: 120_000,
      reconnectNonce: 30_000,
      reconnectCount: -1,
    });
    expect(sdkClient.wsConfig.getWS()).toMatchObject({
      connectUrl: 'wss://msg-frontier.feishu.cn/ws',
      pingInterval: 30_000,
      reconnectInterval: 15_000,
      reconnectNonce: 5_000,
      reconnectCount: -1,
    });

    sdkClient.options.onReady?.();
    await expect(connecting).resolves.toBe('connected');
  });

  it('selects the Lark SDK domain with bounded WS timings for Lark credentials', async () => {
    const connecting = wsClient.start(
      { ...credentials, service: 'lark' },
      { announceLifecycle: false },
    );
    const sdkClient = latestClient();

    expect(sdkClient.options.domain).toBe('lark-domain');
    expect(sdkClient.options.wsConfig).toEqual({ pingTimeout: 15 });
    expect(sdkClient.wsConfig.getWS()).toMatchObject({
      pingInterval: 30_000,
      reconnectInterval: 15_000,
      reconnectNonce: 5_000,
    });
    sdkClient.options.onReady?.();
    await expect(connecting).resolves.toBe('connected');
  });

  it('clamps Feishu WS timing patches across upper, lower, zero, and malformed bounds', () => {
    expect(
      wsClient.clampFeishuWsConfigPatch({
        pingInterval: 120_000,
        reconnectInterval: 120_000,
        reconnectNonce: 30_000,
        serviceId: '42',
      }),
    ).toEqual({
      pingInterval: 30_000,
      reconnectInterval: 15_000,
      reconnectNonce: 5_000,
      serviceId: '42',
    });

    expect(
      wsClient.clampFeishuWsConfigPatch({
        pingInterval: 25_000,
        reconnectInterval: 10_000,
        reconnectNonce: 2_500,
      }),
    ).toEqual({
      pingInterval: 25_000,
      reconnectInterval: 10_000,
      reconnectNonce: 2_500,
    });

    expect(
      wsClient.clampFeishuWsConfigPatch({
        pingInterval: 10_000,
        reconnectInterval: 1_000,
        reconnectNonce: 0,
      }),
    ).toEqual({
      pingInterval: 20_000,
      reconnectInterval: 5_000,
      reconnectNonce: 0,
    });

    expect(
      wsClient.clampFeishuWsConfigPatch({
        pingInterval: Number.NaN,
        reconnectInterval: 0,
        reconnectNonce: -1,
      }),
    ).toEqual({
      pingInterval: 30_000,
      reconnectInterval: 15_000,
      reconnectNonce: 5_000,
    });

    expect(wsClient.clampFeishuWsConfigPatch({ autoReconnect: true })).toEqual({
      autoReconnect: true,
    });
  });
});
