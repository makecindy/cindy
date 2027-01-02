import { Agent, createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { Duplex } from 'node:stream';

import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HOOK_FEATURE_GROUP_RELAY,
  HOOK_FEATURE_GROUP_RELAY_RECIPIENT,
  HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT,
  HOOK_FEATURE_MULTI_TEAM,
  HOOK_FEATURE_IM_OUTBOUND,
  HOOK_FEATURE_IM_OUTBOUND_V2,
  HOOK_FEATURE_IM_QUESTIONS,
  HOOK_FEATURE_PROVIDER_BIND,
  HOOK_FEATURE_FEISHU_STORE_MULTI_BIND,
  HOOK_FEATURE_FEISHU_MULTI_APP,
  HOOK_FEATURE_FEISHU_GROUP_SETTINGS,
  FEISHU_GROUP_SETTINGS_SYNC,
  FEISHU_GROUP_VALIDATE,
  HOOK_FEATURE_FEISHU_GROUP_VALIDATION,
  IM_OUTBOUND_TOOL_SEND_MESSAGE,
  HOOK_FEATURE_PROVIDER_BEHAVIOR,
  HOOK_FEATURE_PROVIDER_DISCORD,
  HOOK_FEATURE_PROVIDER_FEISHU,
  HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM,
  HOOK_FEATURE_PROVIDER_WECOM,
  HOOK_FEATURE_PROVIDER_DINGTALK,
  HOOK_FEATURE_PROVIDER_TAPTAP,
  HOOK_FEATURE_PROVIDER_X,
  HOOK_FEATURE_MESSAGE_OPS,
  HOOK_FEATURE_SESSION_PICKER,
  HOOK_FEATURE_SESSION_NEW,
  HOOK_FEATURE_SESSION_RESULT,
  HOOK_FEATURE_SLACK_SEND_APPROVAL,
  HOOK_FEATURE_SLACK_TOOLS,
  HOOK_FEATURE_TURN_DELIVERY,
  HOOK_FEATURE_X_MEDIA_RELAY,
  TELEGRAM_UPLOAD_FEATURE,
  TELEGRAM_LOCAL_UPLOAD,
  makeXMediaResult,
  makeBindState,
  makeBindUpdate,
  makePing,
  makePrefsState,
  makeProviderBindState,
  makeProviderBindSelection,
  makeProviderBindUpdate,
  makeProviderBehaviorState,
  makeProviderPrefsState,
  makeQueryRequest,
  makeTaskDispatch,
  makeTurnDelivery,
  makeToolResponse,
  makeWelcome,
  parseHookMessage,
  serializeHookMessage,
  type BindUpdatePayload,
  type HookMessage,
  type GroupMessagePayload,
  type ProviderBindStatusPayload,
} from '@cindy/slack-hook-protocol';

import {
  createHookControlManager,
  hookNotConnectedIpcMessage,
  HookNotConnectedError,
  HookPrefsTimeoutError,
  providerForExternalKey,
  providerForTaskDispatch,
  telegramGroupMessageOwner,
  type HookControlManagerDeps,
} from '../manager';
import { dingtalkLaneIdentityOf, taptapLaneIdentityOf, wecomLaneIdentityOf } from '../providerRouting';
import {
  computeBackoffDelayMs,
  createHookTransport as createTransport,
  type HookTransportOpts,
  type HookTransportPorts,
} from '../transport';
import { serializeHookInput } from '../inbox.js';
import type { TaskInboxIngress } from '../../localDb/taskInboxIngress.js';
import type { SlackHookStore, SlackHookConfigState } from '../store';

const noopLog = { info: () => {}, warn: () => {} };
const TAPTAP_THREAD = '0123456789abcdef0123456789abcdef';

function createHookTransport(
  options: HookTransportOpts,
  ports: HookTransportPorts = { resolveOutboundAgent: async () => undefined },
) {
  return createTransport(options, ports);
}

function memoryStore(initial: Partial<SlackHookConfigState> & { url: string }): SlackHookStore {
  let state: SlackHookConfigState = {
    feishuGroupSettings: initial.feishuGroupSettings,
    enabled: initial.enabled ?? true,
    telegramEnabled: initial.telegramEnabled ?? false,
    xEnabled: initial.xEnabled ?? false,
    feishuEnabled: initial.feishuEnabled ?? false,
    discordEnabled: initial.discordEnabled ?? false,
    wecomEnabled: initial.wecomEnabled ?? false,
    dingtalkEnabled: initial.dingtalkEnabled ?? false,
    taptapEnabled: initial.taptapEnabled ?? false,
    urlOverride: initial.url,
    workspaces: initial.workspaces ?? {},
    bindingsCache: initial.bindingsCache ?? [],
    lifecycleAnnouncementOverride: initial.lifecycleAnnouncementOverride ?? null,
    telegramBindingCache: initial.telegramBindingCache ?? null,
    telegramDefaultWorkspace: initial.telegramDefaultWorkspace ?? null,
    xBindingCache: initial.xBindingCache ?? null,
    xDefaultWorkspace: initial.xDefaultWorkspace ?? null,
    feishuBindingCache: initial.feishuBindingCache ?? null,
    feishuDefaultWorkspace: initial.feishuDefaultWorkspace ?? null,
    discordBindingCache: initial.discordBindingCache ?? null,
    discordDefaultWorkspace: initial.discordDefaultWorkspace ?? null,
    wecomBindingCache: initial.wecomBindingCache ?? null,
    wecomDefaultWorkspace: initial.wecomDefaultWorkspace ?? null,
    dingtalkBindingCache: initial.dingtalkBindingCache ?? null,
    dingtalkDefaultWorkspace: initial.dingtalkDefaultWorkspace ?? null,
    taptapBindingCache: initial.taptapBindingCache ?? null,
    taptapDefaultWorkspace: initial.taptapDefaultWorkspace ?? null,
  };
  return {
    get: () => ({
      ...state,
      workspaces: { ...state.workspaces },
      bindingsCache: state.bindingsCache.map((e) => ({ ...e })),
      telegramBindingCache: state.telegramBindingCache ? { ...state.telegramBindingCache } : null,
      xBindingCache: state.xBindingCache ? { ...state.xBindingCache } : null,
      feishuBindingCache: state.feishuBindingCache ? { ...state.feishuBindingCache } : null,
      discordBindingCache: state.discordBindingCache ? { ...state.discordBindingCache } : null,
      wecomBindingCache: state.wecomBindingCache ? { ...state.wecomBindingCache } : null,
      dingtalkBindingCache: state.dingtalkBindingCache ? { ...state.dingtalkBindingCache } : null,
      taptapBindingCache: state.taptapBindingCache ? { ...state.taptapBindingCache } : null,
    }),
    effectiveUrl: () => state.urlOverride ?? 'wss://unused.example',
    setEnabled(enabled) {
      state = { ...state, enabled };
      return state;
    },
    setProviderEnabled(provider, enabled) {
      state =
        provider === 'slack'
          ? { ...state, enabled }
          : provider === 'x'
            ? { ...state, xEnabled: enabled }
            : provider === 'feishu'
              ? { ...state, feishuEnabled: enabled }
              : provider === 'discord'
                ? { ...state, discordEnabled: enabled }
                : provider === 'wecom'
                  ? { ...state, wecomEnabled: enabled }
                  : provider === 'dingtalk'
                    ? { ...state, dingtalkEnabled: enabled }
                    : provider === 'taptap'
                      ? { ...state, taptapEnabled: enabled }
                      : { ...state, telegramEnabled: enabled };
      return state;
    },
    anyProviderEnabled() {
      return (
        state.enabled || state.telegramEnabled || state.xEnabled || state.feishuEnabled || state.discordEnabled ||
        state.wecomEnabled || state.dingtalkEnabled || state.taptapEnabled
      );
    },
    setWorkspaces(workspaces) {
      state = { ...state, workspaces };
      return state;
    },
    applyProjectWorkspaces(plan) {
      state = { ...state, workspaces: plan.workspaces, retiredWorkspaces: plan.retired };
      return state;
    },
    markProjectCatalogMigrated() {
      state = { ...state, projectCatalogMigrated: true };
      return state;
    },
    setBindingsCache(entries) {
      state = { ...state, bindingsCache: entries.map((e) => ({ ...e })) };
      return state;
    },
    setLifecycleAnnouncementOverride(enabled) {
      state = { ...state, lifecycleAnnouncementOverride: enabled };
      return state;
    },
    setFeishuBindingsCache(entries) {
      state = { ...state, feishuBindingsCache: entries.map((row) => ({ ...row })), feishuBindingCache: entries[0] ?? null };
      return state;
    },
    setProviderBindingCache(provider, entry) {
      state =
        provider === 'x'
          ? { ...state, xBindingCache: entry ? { ...entry } : null }
          : provider === 'feishu'
            ? { ...state, feishuBindingCache: entry ? { ...entry } : null }
            : provider === 'discord'
              ? { ...state, discordBindingCache: entry ? { ...entry } : null }
              : provider === 'wecom'
                ? { ...state, wecomBindingCache: entry ? { ...entry } : null }
                : provider === 'dingtalk'
                  ? { ...state, dingtalkBindingCache: entry ? { ...entry } : null }
                  : provider === 'taptap'
                    ? { ...state, taptapBindingCache: entry ? { ...entry } : null }
                    : { ...state, telegramBindingCache: entry ? { ...entry } : null };
      return state;
    },
    setXCompanionBotId(botId) {
      state = { ...state, xCompanionBotId: botId };
      return state;
    },
    setCompanionBotId(provider, botId) {
      state = provider === 'x'
        ? { ...state, xCompanionBotId: botId }
        : { ...state, companionBotIds: { ...state.companionBotIds, [provider]: botId } };
      return state;
    },
    setProviderDefaultWorkspace(
      provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap',
      alias: string | null,
    ) {
      state =
        provider === 'x'
          ? { ...state, xDefaultWorkspace: alias }
          : provider === 'feishu'
            ? { ...state, feishuDefaultWorkspace: alias }
            : provider === 'discord'
              ? { ...state, discordDefaultWorkspace: alias }
              : provider === 'wecom'
                ? { ...state, wecomDefaultWorkspace: alias }
                : provider === 'dingtalk'
                  ? { ...state, dingtalkDefaultWorkspace: alias }
                  : provider === 'taptap'
                    ? { ...state, taptapDefaultWorkspace: alias }
                    : { ...state, telegramDefaultWorkspace: alias };
      return state;
    },
  };
}

function makeManager(
  store: SlackHookStore,
  overrides: Partial<HookControlManagerDeps> = {},
): ReturnType<typeof createHookControlManager> {
  return createHookControlManager({
    store,
    createTransport: createHookTransport,
    resolveTelegramDispatcher: async () => undefined,
    getTelegramUrl: () => store.effectiveUrl(),
    getXUrl: () => '',
    getFeishuUrl: () => '',
    getDiscordUrl: () => '',
    getAuthToken: async () => 'jwt-token-1',
    refreshAuthToken: async () => false,
    deviceInfo: () => ({ deviceId: 'dev-1', deviceName: 'TestBox' }),
    agents: ['claude-code', 'codex'],
    notifyStatus: () => {},
    autoBindDeferMs: 5,
    log: noopLog,
    ...overrides,
  });
}

function collectFrames(sock: ServerSocket) {
  const frames: HookMessage[] = [];
  const waiters: Array<{ type: string; resolve: (m: HookMessage) => void }> = [];
  sock.on('message', (data) => {
    const parsed = parseHookMessage(data.toString());
    if (!parsed.ok) throw new Error(`server got bad frame: ${parsed.error}`);
    frames.push(parsed.message);
    const idx = waiters.findIndex((w) => w.type === parsed.message.type);
    if (idx >= 0) waiters.splice(idx, 1)[0].resolve(parsed.message);
  });
  return {
    frames,
    waitFor(type: HookMessage['type']): Promise<HookMessage> {
      const hit = frames.find((f) => f.type === type);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => waiters.push({ type, resolve }));
    },
  };
}

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.reverse()) fn();
  cleanups = [];
});

describe('hook-control runtime capability gate', () => {
  it('X hello 声明 delivery ACK，且只在 welcome 双向协商后把回执路由给 dispatcher', () => {
    const transportOpts: HookTransportOpts[] = [];
    const handleTurnDelivery = vi.fn();
    const handleXMediaResult = vi.fn();
    const dispatcher = {
      handleDispatch: vi.fn(),
      createSession: vi.fn(),
      onConnected: vi.fn(),
      onDisconnected: vi.fn(),
      cancel: vi.fn(),
      handleSessionArchive: vi.fn(),
      handleInteractionDecision: vi.fn(),
      handleTurnDelivery,
      handleXMediaResult,
      onMessageOpResult: vi.fn(),
      setEmojiReactionsMode: vi.fn(),
      settleAckReactions: vi.fn(),
      activateAccount: vi.fn(),
      deactivateAccount: vi.fn(async () => undefined),
      dispose: vi.fn(),
    } as NonNullable<HookControlManagerDeps['dispatcher']>;
    const manager = makeManager(
      memoryStore({ url: 'wss://unused.example', enabled: false, xEnabled: true }),
      {
        dispatcher,
        getXUrl: () => 'wss://x-hook.example',
        createTransport: (opts) => {
          transportOpts.push(opts);
          return { send: () => true, dispose: () => {} };
        },
      },
    );
    manager.sync();
    const opts = transportOpts[0];
    if (opts === undefined) throw new Error('X transport was not created');
    expect(opts.buildHello().features).toContain(HOOK_FEATURE_TURN_DELIVERY);
    expect(opts.buildHello().statusReactions).toBeUndefined();

    const delivery = makeTurnDelivery({
      requestId: 'x:999:post-1',
      state: 'accepted',
      attempt: 0,
      retryAt: null,
      error: null,
    });
    opts.onMessage(delivery, () => true);
    expect(handleTurnDelivery).not.toHaveBeenCalled();
    const mediaResult = makeXMediaResult({ uploadId: 'up-1', step: 'init', segmentIndex: null, mediaId: null, error: null });
    opts.onMessage(mediaResult, () => true);
    expect(handleXMediaResult).not.toHaveBeenCalled();

    opts.onWelcome?.({
      serverName: 'x-hook',
      features: [
        HOOK_FEATURE_PROVIDER_BIND,
        HOOK_FEATURE_PROVIDER_PREFS,
        HOOK_FEATURE_SESSION_PICKER,
        HOOK_FEATURE_PROVIDER_X,
        HOOK_FEATURE_TURN_DELIVERY,
      ],
    });
    opts.onStatus('connected', null);
    opts.onMessage(delivery, () => true);
    expect(handleTurnDelivery).toHaveBeenCalledWith(expect.stringMatching(/:x$/), delivery.payload);
    opts.onMessage(mediaResult, () => true);
    expect(handleXMediaResult).not.toHaveBeenCalled();
    opts.onWelcome?.({ serverName: 'x-hook', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS,
      HOOK_FEATURE_PROVIDER_X, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_TURN_DELIVERY, HOOK_FEATURE_X_MEDIA_RELAY] });
    opts.onMessage(mediaResult, () => true);
    expect(handleXMediaResult).toHaveBeenCalledWith(expect.stringMatching(/:x$/), mediaResult.payload);
    manager.dispose();
  });

  it('keeps an enabled cloud preference disconnected when the capability is unavailable', () => {
    const createTransport = vi.fn(() => {
      throw new Error('transport must not start');
    }) as unknown as HookControlManagerDeps['createTransport'];
    const manager = makeManager(
      memoryStore({
        url: 'wss://hook.example',
        enabled: true,
        telegramEnabled: true,
      }),
      { isAvailable: () => false, createTransport },
    );

    manager.sync();

    expect(createTransport).not.toHaveBeenCalled();
    manager.dispose();
  });

  it('publishes Slack socket transitions when only startup availability changes', () => {
    let available = true;
    const notifyStatus = vi.fn();
    const createTransport = vi.fn((_opts: HookTransportOpts) => ({ send: () => true, dispose: vi.fn() }));
    const manager = makeManager(memoryStore({ url: 'wss://hook.example', enabled: true }), {
      isAvailable: () => available, createTransport, notifyStatus,
    });
    cleanups.push(() => manager.dispose());
    manager.sync();
    const opts = createTransport.mock.calls[0]![0];
    opts.onStatus('connected', null);
    notifyStatus.mockClear();

    available = false;
    opts.onStatus('error', 'relay disconnected');
    expect(notifyStatus).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    opts.onStatus('connected', null);
    expect(notifyStatus).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'connected' }));
    expect(createTransport).toHaveBeenCalledOnce();
  });

  it('cold-start activation connects an enabled Hook after the owner DB becomes ready', () => {
    const dispose = vi.fn();
    const createTransport = vi.fn((_opts: HookTransportOpts) => ({
      send: () => true,
      dispose,
    }));
    const manager = makeManager(
      memoryStore({
        url: 'wss://hook.example',
        enabled: true,
      }),
      {
        accountInitiallyActive: false,
        isAvailable: () => true,
        createTransport,
      },
    );

    manager.sync();
    expect(createTransport).not.toHaveBeenCalled();

    manager.activateAccount();
    expect(createTransport).toHaveBeenCalledOnce();
    expect(manager.snapshot().status).toBe('connecting');

    manager.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('leaving local mode reconnects only after a cloud account lifecycle activates', async () => {
    let available = false;
    const createTransport = vi.fn((_opts: HookTransportOpts) => ({
      send: () => true,
      dispose: () => {},
    }));
    const manager = makeManager(
      memoryStore({
        url: 'wss://hook.example',
        enabled: true,
      }),
      {
        accountInitiallyActive: false,
        isAvailable: () => available,
        createTransport,
      },
    );

    manager.activateAccount();
    expect(createTransport).not.toHaveBeenCalled();

    await manager.deactivateAccount();
    available = true;
    manager.activateAccount();
    expect(createTransport).toHaveBeenCalledOnce();

    manager.dispose();
  });

  it('late dispatch during owner shutdown receives a structured disabled ack', async () => {
    const transportOpts: HookTransportOpts[] = [];
    const createTransport = vi.fn((opts: HookTransportOpts) => {
      transportOpts.push(opts);
      return {
        send: () => true,
        dispose: () => {},
      };
    });
    const manager = makeManager(
      memoryStore({
        url: 'wss://hook.example',
        enabled: true,
      }),
      { createTransport },
    );
    manager.sync();
    await manager.deactivateAccount();

    const staleOnMessage = transportOpts[0]?.onMessage;
    if (!staleOnMessage) throw new Error('transport callback was not captured');
    const sent: HookMessage[] = [];
    staleOnMessage(
      makeTaskDispatch({
        requestId: 'late-owner-dispatch',
        externalKey: 'slack:C1:1.1',
        workspace: 'chat',
        prompt: 'must not cross the owner boundary',
      }),
      (message) => {
        sent.push(message);
        return true;
      },
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'task.ack',
      payload: {
        requestId: 'late-owner-dispatch',
        result: 'rejected',
        reason: 'disabled',
      },
    });

    manager.dispose();
  });
});

async function startServer(): Promise<{ wss: WebSocketServer; url: string }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const addr = wss.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  cleanups.push(() => wss.close());
  return { wss, url: `ws://127.0.0.1:${addr.port}` };
}

async function startUpgradeServer(
  onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
): Promise<{ url: string }> {
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(404).end();
  });
  server.on('upgrade', onUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  cleanups.push(() => server.close());
  return { url: `ws://127.0.0.1:${addr.port}` };
}

function transportOpts(url: string, overrides: Partial<HookTransportOpts> = {}): HookTransportOpts {
  return {
    url,
    getAuthToken: async () => 'jwt-token-1',
    refreshAuthToken: async () => false,
    buildHello: () => ({
      deviceId: 'dev-1',
      deviceName: 'TestBox',
      workspaces: ['chat'],
      agents: ['codex'],
    }),
    onMessage: () => {},
    onStatus: () => {},
    timing: { backoffBaseMs: 10, backoffMaxMs: 20, standbyRetryMs: 200 },
    log: noopLog,
    ...overrides,
  };
}

describe('hook-control transport handshake recovery', () => {
  it('drops invalid frames without logging a binding link', async () => {
    const { wss, url } = await startServer();
    const warnings: string[] = [];
    const transport = createHookTransport(transportOpts(url, {
      log: { info() {}, warn: message => warnings.push(message) },
    }));
    cleanups.push(() => transport.dispose());

    const [socket] = (await once(wss, 'connection')) as [ServerSocket];
    const bindingLink = 'https://t.me/SyntheticTestBot?start=' + 'X'.repeat(43);
    socket.send(JSON.stringify({ ...makePing(), type: bindingLink }));

    await expect.poll(() => warnings.length).toBe(1);
    expect(warnings[0]).not.toContain(bindingLink);
  });

  it('upgrade 401 只刷新一次凭证，并立即用新 token 重连', async () => {
    let upgrades = 0;
    const authHeaders: Array<string | undefined> = [];
    const wss = new WebSocketServer({ noServer: true });
    cleanups.push(() => wss.close());
    const { url } = await startUpgradeServer((req, socket, head) => {
      upgrades += 1;
      authHeaders.push(req.headers.authorization);
      if (upgrades === 1) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });
    let token = 'stale-token';
    let refreshes = 0;
    const statuses: string[] = [];
    const agent = new Agent();
    cleanups.push(() => agent.destroy());
    const createConnection = vi.spyOn(agent, 'createConnection');
    const resolveOutboundAgent = vi.fn(async (_url: string) => agent);
    const transport = createHookTransport(
      transportOpts(url, {
        getAuthToken: async () => token,
        refreshAuthToken: async () => {
          refreshes += 1;
          token = 'fresh-token';
          return true;
        },
        onStatus: (status) => statuses.push(status),
      }),
      { resolveOutboundAgent },
    );
    cleanups.push(() => transport.dispose());

    const [sock] = (await once(wss, 'connection')) as [ServerSocket];
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => statuses.at(-1), { timeout: 3000 }).toBe('connected');
    expect(refreshes).toBe(1);
    expect(authHeaders).toEqual(['Bearer stale-token', 'Bearer fresh-token']);
    expect(resolveOutboundAgent.mock.calls).toEqual([[url], [url]]);
    expect(createConnection).toHaveBeenCalledTimes(2);
  });

  it('服务端 close 4000 进入 standby，且仅按低频周期探测接管', async () => {
    const { wss, url } = await startServer();
    let connections = 0;
    wss.on('connection', (sock) => {
      connections += 1;
      sock.on('message', () => sock.close(4000, 'device already connected'));
    });
    const statuses: string[] = [];
    const transport = createHookTransport(
      transportOpts(url, { onStatus: (status) => statuses.push(status) }),
    );
    cleanups.push(() => transport.dispose());

    await expect.poll(() => statuses.at(-1), { timeout: 3000 }).toBe('standby');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(connections).toBe(1);
    await expect.poll(() => connections, { timeout: 3000 }).toBe(2);
    await expect
      .poll(() => statuses.filter((status) => status === 'standby').length, { timeout: 3000 })
      .toBe(2);
    expect(statuses.at(-1)).toBe('standby');
  });

  it('upgrade 503 保持 error 并按退避重连，不误判 standby', async () => {
    let upgrades = 0;
    const { url } = await startUpgradeServer((_req, socket) => {
      upgrades += 1;
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });
    const statuses: string[] = [];
    const transport = createHookTransport(
      transportOpts(url, { onStatus: (status) => statuses.push(status) }),
    );
    cleanups.push(() => transport.dispose());

    await expect.poll(() => upgrades, { timeout: 3000 }).toBeGreaterThanOrEqual(2);
    expect(statuses).toContain('error');
    expect(statuses).not.toContain('standby');
  });

  it('upgrade 403 preserves the terminal device identity result', async () => {
    let upgrades = 0;
    const { url } = await startUpgradeServer((_req, socket) => {
      upgrades += 1;
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    });
    const onIdentityRejected = vi.fn();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    cleanups.push(() => timers.mockRestore());
    const transport = createHookTransport(transportOpts(url, {
      timing: { backoffBaseMs: 13, backoffMaxMs: 91 },
      random: () => 0.999999,
      onIdentityRejected,
    }));
    cleanups.push(() => transport.dispose());

    await expect.poll(() => onIdentityRejected.mock.calls).toEqual([[{ stage: 'upgrade', code: 403 }]]);
    expect(upgrades).toBe(1);
    expect(timers.mock.calls.some(([, delay]) => delay === 13)).toBe(false);
  });
});

describe('hook-control transport backoff jitter', () => {
  const BASE = 1000;
  const MAX = 30_000;

  it('抖动落在退避值的 [0.7, 1.0] 区间内', () => {
    expect(computeBackoffDelayMs(0, BASE, MAX, () => 0)).toBe(700);
    expect(computeBackoffDelayMs(0, BASE, MAX, () => 0.5)).toBe(850);
    expect(computeBackoffDelayMs(0, BASE, MAX, () => 0.999999)).toBe(BASE);
  });

  it('指数增长仍然成立，且 maxMs 是真实上限（抖动只向下）', () => {
    for (const attempt of [0, 1, 2, 3, 4, 5, 10, 30]) {
      for (const r of [0, 0.25, 0.5, 0.75, 0.999999]) {
        const delay = computeBackoffDelayMs(attempt, BASE, MAX, () => r);
        expect(delay).toBeLessThanOrEqual(MAX);
        expect(delay).toBeGreaterThan(0);
      }
    }
    const at = (n: number) => computeBackoffDelayMs(n, BASE, MAX, () => 0.5);
    expect(at(1)).toBeGreaterThan(at(0));
    expect(at(2)).toBeGreaterThan(at(1));
    expect(computeBackoffDelayMs(30, BASE, MAX, () => 0.5)).toBe(
      computeBackoffDelayMs(10, BASE, MAX, () => 0.5),
    );
  });

  it('同一 attempt 的不同随机源给出不同延迟（真正打散齐步重连）', () => {
    const spread = new Set(
      [0, 0.2, 0.4, 0.6, 0.8].map((r) => computeBackoffDelayMs(5, BASE, MAX, () => r)),
    );
    expect(spread.size).toBeGreaterThan(1);
  });

  it.each(['business frame', '30 seconds'] as const)(
    'keeps increasing retry after brief welcomes until %s proves recovery',
    async recovery => {
      const { wss, url } = await startServer();
      const timers = vi.spyOn(globalThis, 'setTimeout');
      let now = 0;
      const time = vi.spyOn(performance, 'now').mockImplementation(() => now);
      cleanups.push(() => { timers.mockRestore(); time.mockRestore(); });
      let connections = 0;
      let stableTimeAdvanced = false;
      const onMessage = vi.fn();
      wss.on('connection', socket => {
        const attempt = ++connections;
        if (attempt > 3) return;
        socket.once('message', () => {
          const welcome = serializeHookMessage(makeWelcome({ serverName: 'fixture', features: [] }));
          socket.send(welcome);
          socket.send(serializeHookMessage(makePing()));
          socket.send(serializeHookMessage(makeBindState({ bindings: [] })));
          if (attempt === 3) {
            if (recovery === 'business frame') {
              socket.send(serializeHookMessage(makeTaskDispatch({
                requestId: 'recovered', externalKey: 'T1:C1:1.1', workspace: 'chat', prompt: 'fixture',
              })));
            } else {
              socket.send(welcome);
            }
          }
          socket.close(1011);
        });
      });
      const transport = createHookTransport(transportOpts(url, {
        timing: { backoffBaseMs: 13, backoffMaxMs: 91 },
        random: () => 0.999999,
        onMessage,
        onStatus(status) {
          if (status === 'connected' && connections === 3 && recovery === '30 seconds' && !stableTimeAdvanced) {
            now += 30_000;
            stableTimeAdvanced = true;
          }
        },
      }));
      cleanups.push(() => transport.dispose());

      await expect.poll(() => connections).toBe(4);
      const delays = timers.mock.calls.map(([, delay]) => delay).filter(delay => [13, 26, 52, 91].includes(delay ?? -1));
      expect(delays).toEqual([13, 26, 13]);
      expect(onMessage.mock.calls.filter(([message]) => message.type === 'task.dispatch'))
        .toHaveLength(recovery === 'business frame' ? 1 : 0);
    },
  );

  it('生产缺省不注入 random 时也能建连（Math.random 兜底）', async () => {
    const { wss, url } = await startServer();
    const statuses: string[] = [];
    const transport = createHookTransport({
      ...transportOpts(url, { onStatus: (status) => statuses.push(status) }),
      random: undefined,
    });
    cleanups.push(() => transport.dispose());

    const [sock] = (await once(wss, 'connection')) as [ServerSocket];
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => statuses.at(-1), { timeout: 3000 }).toBe('connected');
  });
});

const WORKSPACES = { xdmaker: 'E:\\AIWork\\Lizi', blog: 'D:\\repos\\blog' };

describe('provider dispatch boundary', () => {
  it('keeps source-less legacy traffic on Slack and requires Telegram source/key agreement', () => {
    expect(providerForTaskDispatch({ externalKey: 'T1:C1:1.1' })).toBe('slack');
    expect(providerForTaskDispatch({ externalKey: 'dm:U1:g2' })).toBe('slack');
    expect(providerForTaskDispatch({ externalKey: 'dm:T1:U1:g2' })).toBe('slack');
    expect(
      providerForTaskDispatch({
        externalKey: 'dm:U1:g2',
        source: { im: 'telegram' },
      }),
    ).toBeNull();
    expect(
      providerForTaskDispatch({
        externalKey: 'telegram:dm:bot-1:user-1:g0',
        source: { im: 'telegram' },
      }),
    ).toBe('telegram');
    expect(
      providerForTaskDispatch({
        externalKey: 'telegram:dm:bot-1:user-1:g0',
        source: { im: 'slack' },
      }),
    ).toBeNull();
    expect(
      providerForTaskDispatch({
        externalKey: 'T1:C1:1.1',
        source: { im: 'telegram' },
      }),
    ).toBeNull();
    expect(
      providerForTaskDispatch({
        externalKey: 'matrix:channel-1',
        source: { im: 'matrix' },
      }),
    ).toBeNull();
    expect(
      providerForTaskDispatch({
        externalKey: 'matrix:channel-1',
        source: { im: 'slack' },
      }),
    ).toBeNull();
    expect(providerForTaskDispatch({ externalKey: 'arbitrary-provider:key' })).toBeNull();
    expect(providerForTaskDispatch({ externalKey: 'telegram:dm:bot-1:user-1:g0' })).toBeNull();
  });

  it('routes X dispatches only when source and lane key agree, failing closed on mismatch', () => {
    expect(
      providerForTaskDispatch({
        externalKey: 'x:conv:999:conv-1:111:g1',
        source: { im: 'x' },
      }),
    ).toBe('x');
    expect(providerForTaskDispatch({ externalKey: 'x:conv:999:conv-1:111:g1' })).toBeNull();
    expect(
      providerForTaskDispatch({
        externalKey: 'x:conv:999:conv-1:111:g1',
        source: { im: 'slack' },
      }),
    ).toBeNull();
    expect(
      providerForTaskDispatch({
        externalKey: 'x:conv:999:conv-1:111:g1',
        source: { im: 'telegram' },
      }),
    ).toBeNull();
    expect(providerForTaskDispatch({ externalKey: 'T1:C1:1.1', source: { im: 'x' } })).toBeNull();
    expect(
      providerForTaskDispatch({
        externalKey: 'telegram:dm:bot-1:user-1:g0',
        source: { im: 'x' },
      }),
    ).toBeNull();
  });

  it('routes official Feishu dispatches only when source and lane key agree', () => {
    for (const externalKey of [
      'feishu:dm:cli_a000000000000001:ou_user:g0',
      'feishu:topic:cli_a000000000000001:oc_chat:om_root:ou_user:g0',
    ]) {
      expect(providerForTaskDispatch({ externalKey, source: { im: 'feishu' } })).toBe('feishu');
      expect(providerForTaskDispatch({ externalKey })).toBeNull();
      expect(providerForTaskDispatch({ externalKey, source: { im: 'telegram' } })).toBeNull();
    }
    expect(
      providerForTaskDispatch({ externalKey: 'telegram:dm:bot-1:user-1:g0', source: { im: 'feishu' } }),
    ).toBeNull();
    expect(providerForTaskDispatch({ externalKey: 'T1:C1:1.1', source: { im: 'feishu' } })).toBeNull();
  });

  it('routes official Discord dispatches only when source and lane key agree', () => {
    for (const externalKey of [
      'discord:dm:100000000000000001:200000000000000002:g0',
      'discord:ch:100000000000000001:300000000000000003:200000000000000002:g1',
    ]) {
      expect(providerForTaskDispatch({ externalKey, source: { im: 'discord' } })).toBe('discord');
      expect(providerForTaskDispatch({ externalKey })).toBeNull();
      expect(providerForTaskDispatch({ externalKey, source: { im: 'telegram' } })).toBeNull();
    }
    expect(
      providerForTaskDispatch({ externalKey: 'telegram:dm:bot-1:user-1:g0', source: { im: 'discord' } }),
    ).toBeNull();
  });

  it('routes official WeCom dispatches only when source and lane key agree', () => {
    for (const externalKey of [
      'wecom:dm:aib-bot-1:member-1:g0',
      'wecom:grp:aib-bot-1:wrchat-1:member-1:g1',
    ]) {
      expect(providerForTaskDispatch({ externalKey, source: { im: 'wecom' } })).toBe('wecom');
      expect(providerForTaskDispatch({ externalKey })).toBeNull();
      expect(providerForTaskDispatch({ externalKey, source: { im: 'feishu' } })).toBeNull();
    }
    expect(
      providerForTaskDispatch({ externalKey: 'feishu:dm:cli_a000000000000001:ou_user:g0', source: { im: 'wecom' } }),
    ).toBeNull();
    expect(wecomLaneIdentityOf('wecom:dm:aib-bot-1:member-1:g0')).toEqual({ botId: 'aib-bot-1', userId: 'member-1' });
    expect(wecomLaneIdentityOf('wecom:grp:aib-bot-1:wrchat-1:member-1:g3')).toEqual({ botId: 'aib-bot-1', userId: 'member-1' });
    for (const malformed of [
      'wecom:dm:aib-bot-1:member-1',
      'wecom:dm:aib-bot-1::g0',
      'wecom:grp:aib-bot-1:member-1:g0',
      'wecom:ch:aib-bot-1:wrchat-1:member-1:g0',
      'discord:dm:100000000000000001:200000000000000002:g0',
    ]) {
      expect(wecomLaneIdentityOf(malformed)).toBeNull();
    }
  });

  it('routes official DingTalk dispatches only when source and lane key agree, for robot and official-app scopes', () => {
    for (const externalKey of [
      'dingtalk:dm:dingrobot1:staff-1:g0',
      'dingtalk:grp:dingrobot1:cidAbC+/x==:staff-1:g1',
      'dingtalk:dm:official:corp-1:staff-1:g2',
      'dingtalk:grp:official:corp-1:cidAbC+/x==:staff-1:g3',
    ]) {
      expect(providerForTaskDispatch({ externalKey, source: { im: 'dingtalk' } })).toBe('dingtalk');
      expect(providerForTaskDispatch({ externalKey })).toBeNull();
      expect(providerForTaskDispatch({ externalKey, source: { im: 'wecom' } })).toBeNull();
    }
    expect(providerForTaskDispatch({ externalKey: 'wecom:dm:aib-bot-1:member-1:g0', source: { im: 'dingtalk' } })).toBeNull();
    expect(dingtalkLaneIdentityOf('dingtalk:dm:dingrobot1:staff-1:g0')).toEqual({ scopeId: 'dingrobot1', staffId: 'staff-1' });
    expect(dingtalkLaneIdentityOf('dingtalk:grp:dingrobot1:cidAbC+/x==:staff-1:g4'))
      .toEqual({ scopeId: 'dingrobot1', staffId: 'staff-1' });
    expect(dingtalkLaneIdentityOf('dingtalk:dm:official:corp-1:staff-1:g0'))
      .toEqual({ scopeId: 'official:corp-1', staffId: 'staff-1' });
    expect(dingtalkLaneIdentityOf('dingtalk:grp:official:corp-1:cid1:staff-1:g0'))
      .toEqual({ scopeId: 'official:corp-1', staffId: 'staff-1' });
    for (const malformed of [
      'dingtalk:dm:dingrobot1:staff-1',
      'dingtalk:dm:dingrobot1::g0',
      'dingtalk:grp:dingrobot1:staff-1:g0',
      'dingtalk:dm:official::staff-1:g0',
      'dingtalk:dm:official:corp-1:g0',
      'dingtalk:grp:official:corp-1:staff-1:g0',
      'dingtalk:ch:dingrobot1:cid1:staff-1:g0',
      'wecom:dm:aib-bot-1:member-1:g0',
    ]) {
      expect(dingtalkLaneIdentityOf(malformed), malformed).toBeNull();
    }
  });

  it('routes official TapTap dispatches only when source and lane key agree, and reads the bot and player from the key', () => {
    const lane = `taptap:thr:9001:10001:${TAPTAP_THREAD}:g0`;
    expect(providerForTaskDispatch({ externalKey: lane, source: { im: 'taptap' } })).toBe('taptap');
    expect(providerForTaskDispatch({ externalKey: lane })).toBeNull();
    expect(providerForTaskDispatch({ externalKey: lane, source: { im: 'dingtalk' } })).toBeNull();
    expect(providerForTaskDispatch({ externalKey: 'dingtalk:dm:dingrobot1:staff-1:g0', source: { im: 'taptap' } })).toBeNull();
    expect(taptapLaneIdentityOf(lane)).toEqual({ botId: '9001', userId: '10001' });
    for (const malformed of [
      `taptap:thr:9001:10001:${TAPTAP_THREAD}`,
      `taptap:thr:9001::${TAPTAP_THREAD}:g0`,
      `taptap:thr:9001:${TAPTAP_THREAD}:g0`,
      `taptap:thr:9001:user-1:${TAPTAP_THREAD}:g0`,
      `taptap:thr:9001:10001:${TAPTAP_THREAD.slice(1)}:g0`,
      `taptap:thr:9001:10001:${TAPTAP_THREAD}:10002:g0`,
      `taptap:dm:9001:10001:${TAPTAP_THREAD}:g0`,
      `dingtalk:thr:9001:10001:${TAPTAP_THREAD}:g0`,
    ]) {
      expect(taptapLaneIdentityOf(malformed), malformed).toBeNull();
    }
  });

  it('routes only known provider lane keys for session archive', () => {
    expect(providerForExternalKey('slack:dm:T1:U1:g2')).toBe('slack');
    expect(providerForExternalKey('dm:U1:g2')).toBe('slack');
    expect(providerForExternalKey('dm:T1:U1:g2')).toBe('slack');
    expect(providerForExternalKey('team-slack:C1:1.1')).toBe('slack');
    expect(providerForExternalKey('T1:C1:1.1')).toBe('slack');
    expect(providerForExternalKey('telegram:dm:bot:user:g2')).toBe('telegram');
    expect(providerForExternalKey('x:conv:999:conv-1:111:g1')).toBe('x');
    expect(providerForExternalKey('feishu:dm:cli_a000000000000001:ou_user:g1')).toBe('feishu');
    expect(providerForExternalKey('discord:dm:100000000000000001:200000000000000002:g1')).toBe('discord');
    expect(providerForExternalKey('wecom:dm:aib-bot-1:member-1:g1')).toBe('wecom');
    expect(providerForExternalKey('dingtalk:dm:dingrobot1:staff-1:g1')).toBe('dingtalk');
    expect(providerForExternalKey(`taptap:thr:9001:10001:${TAPTAP_THREAD}:g1`)).toBe('taptap');
    expect(providerForExternalKey('matrix:channel-1')).toBeNull();
    expect(providerForExternalKey('arbitrary')).toBeNull();
  });
});

describe('hook-control transport + manager(真实 ws server)', () => {
  it('JWT 鉴权头 + hello 自报别名 + welcome 后 connected + pong + stub 拒绝 dispatch', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, workspaces: WORKSPACES });

    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<
      [ServerSocket, { headers: Record<string, string | undefined> }]
    >;
    manager.sync();
    const [sock, req] = await connPromise;
    const server = collectFrames(sock);

    expect(req.headers.authorization).toBe('Bearer jwt-token-1');

    const hello = await server.waitFor('hello');
    if (hello.type !== 'hello') throw new Error('unreachable');
    expect(hello.payload.deviceId).toBe('dev-1');
    expect(hello.payload.lifecycleAnnouncement).toBe(false);
    expect(hello.payload.statusReactions).toMatchObject({
      queued: 'eyes',
      processing: expect.arrayContaining(['female-technologist::skin-tone-2']),
      error: 'flash03',
    });
    expect(hello.payload.workspaces[0]).toBe('chat');
    expect([...hello.payload.workspaces].sort()).toEqual(['blog', 'chat', 'xdmaker']);
    expect(hello.payload.features).toEqual(
      expect.arrayContaining([HOOK_FEATURE_MULTI_TEAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_IM_QUESTIONS]),
    );
    expect(hello.payload.features).not.toContain(HOOK_FEATURE_PROVIDER_BIND);
    expect(hello.payload.features).not.toContain(HOOK_FEATURE_PROVIDER_PREFS);
    expect(hello.payload.features).not.toContain(HOOK_FEATURE_PROVIDER_TELEGRAM);
    expect(JSON.stringify(hello)).not.toContain('AIWork');

    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(serializeHookMessage(makePing()));
    const pong = await server.waitFor('pong');
    expect(pong.type).toBe('pong');

    sock.send(
      serializeHookMessage(
        makeTaskDispatch({
          requestId: 'req-1',
          externalKey: 'slack:C1:1.1',
          workspace: 'xdmaker',
          prompt: '干活',
        }),
      ),
    );
    const ack = await server.waitFor('task.ack');
    if (ack.type !== 'task.ack') throw new Error('unreachable');
    expect(ack.payload).toMatchObject({
      requestId: 'req-1',
      result: 'rejected',
      reason: 'disabled',
    });
  });

  it('上下线通知偏好随 hello 上报，并在能力协商后实时更新', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);

    const hello = await server.waitFor('hello');
    if (hello.type !== 'hello') throw new Error('unreachable');
    expect(hello.payload.lifecycleAnnouncement).toBe(false);

    manager.setLifecycleAnnouncement(true);
    sock.send(
      serializeHookMessage(
        makeWelcome({
          serverName: 'mock',
          features: [HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT],
        }),
      ),
    );
    const preference = await server.waitFor('lifecycle.preference');
    if (preference.type !== 'lifecycle.preference') throw new Error('unreachable');
    expect(preference.payload.enabled).toBe(true);
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');
    expect(store.get().lifecycleAnnouncementOverride).toBe(true);
    expect(manager.snapshot().lifecycleAnnouncement).toBe(true);
  });

  it('上下线通知实时更新发送失败时重建连接，并由下一次 hello 同步持久化值', () => {
    const store = memoryStore({ url: 'wss://fake.example' });
    const transportOpts: HookTransportOpts[] = [];
    const disposes: Array<ReturnType<typeof vi.fn>> = [];
    let sendOk = true;
    const manager = makeManager(store, {
      createTransport: (opts) => {
        transportOpts.push(opts);
        const dispose = vi.fn();
        disposes.push(dispose);
        return {
          send: () => sendOk,
          dispose,
        };
      },
    });
    cleanups.push(() => manager.dispose());

    manager.sync();
    const first = transportOpts[0];
    const welcome = makeWelcome({
      serverName: 'mock',
      features: [HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT],
    });
    first.onWelcome?.(welcome.payload);
    first.onStatus('connected', null);

    sendOk = false;
    manager.setLifecycleAnnouncement(true);

    expect(store.get().lifecycleAnnouncementOverride).toBe(true);
    expect(disposes[0]).toHaveBeenCalledOnce();
    expect(transportOpts).toHaveLength(2);
    expect(transportOpts[1].buildHello().lifecycleAnnouncement).toBe(true);
    expect(manager.snapshot().status).toBe('connecting');
  });

  it('Slack 重连在新 welcome 前不复用旧 capability 发送偏好', () => {
    const store = memoryStore({ url: 'wss://fake.example' });
    const transportOpts: HookTransportOpts[] = [];
    const sends: Array<ReturnType<typeof vi.fn>> = [];
    const manager = makeManager(store, {
      createTransport: (opts) => {
        transportOpts.push(opts);
        const send = vi.fn(() => true);
        sends.push(send);
        return {
          send,
          dispose: vi.fn(),
        };
      },
    });
    cleanups.push(() => manager.dispose());

    manager.sync();
    transportOpts[0].onWelcome?.(
      makeWelcome({
        serverName: 'new-server',
        features: [HOOK_FEATURE_LIFECYCLE_ANNOUNCEMENT],
      }).payload,
    );
    transportOpts[0].onStatus('connected', null);

    manager.sync();
    expect(transportOpts).toHaveLength(2);
    transportOpts[1].onStatus('connected', null);
    manager.setLifecycleAnnouncement(true);
    expect(sends[1]).not.toHaveBeenCalled();

    transportOpts[1].onWelcome?.(
      makeWelcome({
        serverName: 'old-server',
        features: [],
      }).payload,
    );
    expect(sends[1]).not.toHaveBeenCalled();
    expect(store.get().lifecycleAnnouncementOverride).toBe(true);
  });

  it('未登录(token=null): 不发起连接, 状态 error + not logged in', async () => {
    const { wss, url } = await startServer();
    let serverGotConnection = false;
    wss.on('connection', () => {
      serverGotConnection = true;
    });
    const store = memoryStore({ url });
    const manager = makeManager(store, { getAuthToken: async () => null });
    cleanups.push(() => manager.dispose());

    manager.sync();
    await expect.poll(() => manager.snapshot().lastError, { timeout: 3000 }).toBe('not logged in');
    expect(manager.snapshot().status).toBe('error');
    expect(serverGotConnection).toBe(false);
  });

  it('setEnabled(false) + sync 停线, snapshot 状态转 disabled', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const closed = once(sock, 'close');

    store.setEnabled(false);
    manager.sync();
    await closed;
    expect(manager.snapshot().status).toBe('disabled');
  });

  it('bindStart(SIWS OIDC): 发空 bind.start, server 回 pending+authorizeUrl, 打开系统浏览器', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const opened: string[] = [];
    const manager = makeManager(store, { openExternalUrl: (u) => opened.push(u) });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    expect(manager.bindStart()).toBe(true);
    const bind = await server.waitFor('bind.start');
    if (bind.type !== 'bind.start') throw new Error('unreachable');
    expect(bind.payload.email).toBeUndefined();
    expect(manager.snapshot().binding?.state).toBe('pending');

    const authorizeUrl = 'https://slack.example.com/openid/connect/authorize?state=abc';
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'pending',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl,
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().binding?.authorizeUrl, { timeout: 3000 })
      .toBe(authorizeUrl);
    expect(opened).toEqual([authorizeUrl]);

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'pending',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl,
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(opened).toEqual([authorizeUrl]);
  });

  it('bind.update(revoked): 自动关开关 + 断开连接, 保留 revoked 绑定态供 UI 展示', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    const closed = once(sock, 'close');
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'revoked',
          slackUserId: null,
          slackUserName: null,
          message: '你的 Slack 账号已绑定到新设备',
        }),
      ),
    );
    await closed;
    expect(store.get().enabled).toBe(false);
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('disabled');
    expect(manager.snapshot().binding).toMatchObject({
      state: 'revoked',
      message: '你的 Slack 账号已绑定到新设备',
    });
  });

  it('bind.update(denied): 取消授权自动关开关(toggle 弹回)', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    const closed = once(sock, 'close');
    sock.send(
      serializeHookMessage(
        makeBindUpdate({ state: 'denied', slackUserId: null, slackUserName: null, message: null }),
      ),
    );
    await closed;
    expect(store.get().enabled).toBe(false);
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('disabled');
    expect(manager.snapshot().binding?.state).toBe('denied');

    manager.armAutoBind();
    expect(manager.snapshot().binding).toBeNull();
  });

  it('bind.update(none) 且无授权意图(启动回放/离线期间被解绑): 自动关开关, 不留「已连接·未绑定」僵尸态', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    const closed = once(sock, 'close');
    sock.send(
      serializeHookMessage(
        makeBindUpdate({ state: 'none', slackUserId: null, slackUserName: null, message: null }),
      ),
    );
    await closed;
    expect(store.get().enabled).toBe(false);
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('disabled');
    expect(server.frames.some((f) => f.type === 'bind.start')).toBe(false);
  });

  it('reason 常量与 hook-protocol 对齐(shared 层不引协议包, 靠本测试拴住)', async () => {
    const protocol = await import('@cindy/slack-hook-protocol');
    const shared = await import('../../../shared/hookControlIpc');
    expect(shared.HOOK_BIND_REASON_NOT_INSTALLED).toBe(protocol.BIND_FAIL_REASON_NOT_INSTALLED);
  });

  it('failed + not-installed = "等安装"中间态: 不下线, 等 server 装完推 confirmed', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'failed',
          slackUserId: null,
          slackUserName: null,
          message: 'workspace 未安装',
          reason: 'not-installed',
          installUrl: 'https://hook.example/slack/install-to?team=T_NOAPP',
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().binding?.reason, { timeout: 3000 })
      .toBe('not-installed');
    expect(store.get().enabled).toBe(true);
    expect(manager.snapshot().status).toBe('connected');
    expect(manager.snapshot().binding?.installUrl).toBe(
      'https://hook.example/slack/install-to?team=T_NOAPP',
    );

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'devuser',
          message: null,
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().binding?.state, { timeout: 3000 }).toBe('confirmed');
    expect(store.get().enabled).toBe(true);
  });

  it('安装看门狗: "等安装"超时未 confirmed → toggle 弹回, 保留原因', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store, { installWaitTimeoutMs: 120 });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'failed',
          slackUserId: null,
          slackUserName: null,
          message: 'workspace 未安装',
          reason: 'not-installed',
        }),
      ),
    );
    await expect.poll(() => store.get().enabled, { timeout: 3000 }).toBe(false);
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('disabled');
    expect(manager.snapshot().binding).toMatchObject({ state: 'failed', reason: 'not-installed' });
  });

  it('armAutoBind: 连上后 server 推 none → 自动发空 bind.start 并弹浏览器', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const opened: string[] = [];
    const manager = makeManager(store, { openExternalUrl: (u) => opened.push(u) });
    cleanups.push(() => manager.dispose());

    manager.armAutoBind();
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(
      serializeHookMessage(
        makeBindUpdate({ state: 'none', slackUserId: null, slackUserName: null, message: null }),
      ),
    );
    const bind = await server.waitFor('bind.start');
    expect(bind.type).toBe('bind.start');
    const authorizeUrl = 'https://slack.example.com/openid/connect/authorize?state=z';
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'pending',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl,
        }),
      ),
    );
    await expect.poll(() => opened, { timeout: 3000 }).toEqual([authorizeUrl]);
  });

  it('armAutoBind: 已绑定设备连上 server 推 confirmed → 不重发 bind.start、不弹浏览器', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const opened: string[] = [];
    const manager = makeManager(store, { openExternalUrl: (u) => opened.push(u) });
    cleanups.push(() => manager.dispose());

    manager.armAutoBind();
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'devuser',
          message: null,
          teamName: 'acme',
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().binding?.state, { timeout: 3000 }).toBe('confirmed');
    await new Promise((r) => setTimeout(r, 50));
    expect(server.frames.some((f) => f.type === 'bind.start')).toBe(false);
    expect(opened).toEqual([]);
    expect(manager.snapshot().binding?.teamName).toBe('acme');
  });

  it('cindy_slack provider gate 跟随绑定与 server capability，断线抖动不重复刷新', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const changes: boolean[] = [];
    const manager = makeManager(store, {
      onSlackToolProviderEnabledChanged: (enabled) => changes.push(enabled),
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');
    expect(changes).toEqual([]);

    const confirmed = makeBindUpdate({
      state: 'confirmed',
      slackUserId: 'U1',
      slackUserName: 'devuser',
      message: null,
    });
    sock.send(serializeHookMessage(confirmed));
    await expect.poll(() => manager.snapshot().binding?.state, { timeout: 3000 }).toBe('confirmed');
    expect(manager.getSlackToolAvailability()).toMatchObject({
      bound: true,
      serverSupportsTools: false,
    });
    expect(changes).toEqual([]);

    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'mock-new', features: [HOOK_FEATURE_SLACK_TOOLS] }),
      ),
    );
    await expect.poll(() => changes, { timeout: 3000 }).toEqual([true]);
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'mock-new', features: [HOOK_FEATURE_SLACK_TOOLS] }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(changes).toEqual([true]);

    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock-old', features: [] })));
    await expect.poll(() => changes, { timeout: 3000 }).toEqual([true, false]);
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'mock-new', features: [HOOK_FEATURE_SLACK_TOOLS] }),
      ),
    );
    await expect.poll(() => changes, { timeout: 3000 }).toEqual([true, false, true]);

    sock.send(serializeHookMessage(confirmed));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(changes).toEqual([true, false, true]);
    sock.close();
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).not.toBe('connected');
    expect(manager.getSlackToolAvailability().serverSupportsTools).toBe(true);
    expect(changes).toEqual([true, false, true]);

    manager.revokeAndDisconnect();
    expect(changes).toEqual([true, false, true, false]);
  });

  it('账号停用会立即关闭 cindy_slack provider gate', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const changes: boolean[] = [];
    const manager = makeManager(store, {
      onSlackToolProviderEnabledChanged: (enabled) => changes.push(enabled),
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'mock', features: [HOOK_FEATURE_SLACK_TOOLS] }),
      ),
    );
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'devuser',
          message: null,
        }),
      ),
    );
    await expect.poll(() => changes, { timeout: 3000 }).toEqual([true]);

    await manager.deactivateAccount();
    expect(changes).toEqual([true, false]);
  });

  it('armAutoBind: 重开 toggle 撞上 server 回放的旧 pending → 重新发起并弹新链接', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const opened: string[] = [];
    const manager = makeManager(store, { openExternalUrl: (u) => opened.push(u) });
    cleanups.push(() => manager.dispose());

    manager.armAutoBind();
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'pending',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: 'https://slack.example.com/authorize?state=old',
        }),
      ),
    );
    await server.waitFor('bind.start');
    expect(opened).toEqual([]);
    const freshUrl = 'https://slack.example.com/authorize?state=fresh';
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'pending',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: freshUrl,
        }),
      ),
    );
    await expect.poll(() => opened, { timeout: 3000 }).toEqual([freshUrl]);
  });

  it('armAutoBind: bind.update 处理中连接恰好掉线(send 失败)→ 意图保留待重连重试, 不弹回开关', async () => {
    const store = memoryStore({ url: 'wss://fake.example' });
    const sent: HookMessage[] = [];
    let sendOk = false;
    const transportOpts: Parameters<typeof createHookTransport>[0][] = [];
    const manager = makeManager(store, {
      createTransport: (opts) => {
        transportOpts.push(opts);
        return {
          send: (m) => {
            if (!sendOk) return false;
            sent.push(m);
            return true;
          },
          dispose: () => {},
        };
      },
      openExternalUrl: () => {},
    });
    cleanups.push(() => manager.dispose());

    manager.armAutoBind();
    manager.sync();
    const opts = transportOpts[0];
    opts.onStatus('connected', null);
    const none = makeBindUpdate({
      state: 'none',
      slackUserId: null,
      slackUserName: null,
      message: null,
    });
    if (none.type !== 'bind.update') throw new Error('unreachable');

    opts.onMessage(none, (m) => (sendOk ? (sent.push(m), true) : false));
    expect(store.get().enabled).toBe(true);
    expect(sent.some((f) => f.type === 'bind.start')).toBe(false);

    sendOk = true;
    opts.onMessage(none, (m) => (sent.push(m), true));
    expect(sent.some((f) => f.type === 'bind.start')).toBe(true);
    expect(store.get().enabled).toBe(true);
    expect(manager.snapshot().binding?.state).toBe('pending');
  });

  it('授权看门狗: 超时仍 pending(用户关掉浏览器)→ 本地判 expired, toggle 弹回', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store, {
      openExternalUrl: () => {},
      bindPendingTimeoutMs: 120,
    });
    cleanups.push(() => manager.dispose());

    manager.armAutoBind();
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(
      serializeHookMessage(
        makeBindUpdate({ state: 'none', slackUserId: null, slackUserName: null, message: null }),
      ),
    );
    await server.waitFor('bind.start');
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'pending',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: 'https://slack.example.com/authorize?state=z',
        }),
      ),
    );
    await expect.poll(() => store.get().enabled, { timeout: 3000 }).toBe(false);
    expect(manager.snapshot().binding?.state).toBe('expired');
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('disabled');
  });

  it('授权看门狗: 超时前授权完成(confirmed)→ 撤计时器, 不误关', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store, {
      openExternalUrl: () => {},
      bindPendingTimeoutMs: 120,
    });
    cleanups.push(() => manager.dispose());

    manager.armAutoBind();
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(
      serializeHookMessage(
        makeBindUpdate({ state: 'none', slackUserId: null, slackUserName: null, message: null }),
      ),
    );
    await server.waitFor('bind.start');
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'devuser',
          message: null,
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().binding?.state, { timeout: 3000 }).toBe('confirmed');
    // real-wait: this regression must cross the real watchdog deadline.
    await new Promise((r) => setTimeout(r, 200));
    expect(store.get().enabled).toBe(true);
    expect(manager.snapshot().binding?.state).toBe('confirmed');
    expect(manager.snapshot().status).toBe('connected');
  });

  it('revokeAndDisconnect(关 toggle): 发 bind.revoke 解绑并断开, 本地绑定归零', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'devuser',
          message: null,
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().binding?.state, { timeout: 3000 }).toBe('confirmed');

    manager.revokeAndDisconnect();
    store.setEnabled(false);
    manager.sync();
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('disabled');
    await expect
      .poll(() => server.frames.some((f) => f.type === 'bind.revoke'), { timeout: 3000 })
      .toBe(true);
    expect(manager.snapshot().binding?.state).toBe('none');
  });

  it('server 不可达时进入 error/connecting 并保持重试, dispose 干净退出', async () => {
    const store = memoryStore({ url: 'ws://127.0.0.1:1' });
    const manager = makeManager(store);
    manager.sync();
    await expect
      .poll(
        () => {
          const s = manager.snapshot().status;
          return s === 'error' || s === 'connecting';
        },
        { timeout: 5000 },
      )
      .toBe(true);
    manager.dispose();
  });
});

const TELEGRAM_FEATURES = [
  HOOK_FEATURE_PROVIDER_BIND,
  HOOK_FEATURE_PROVIDER_BEHAVIOR,
  HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM,
  HOOK_FEATURE_SESSION_PICKER,
  HOOK_FEATURE_SESSION_NEW,
];

const TELEGRAM_PENDING: ProviderBindStatusPayload = {
  provider: 'telegram' as const,
  replyTo: null,
  state: 'pending' as const,
  attemptId: 'attempt-telegram-1',
  bindingId: null,
  principalId: null,
  principalName: null,
  scopeId: 'bot-1',
  scopeName: 'cindy_example_bot',
  connectUrl: 'https://t.me/cindy_example_bot?start=abcdefghijklmnopqrstuvwxyz_0123456789-ABCDE',
  expiresAt: Date.now() + 60_000,
  reason: null,
  remediationUrl: null,
  actions: ['open_connect_url', 'copy_connect_url', 'cancel'],
};

const TELEGRAM_CONFIRMED: ProviderBindStatusPayload = {
  provider: 'telegram' as const,
  replyTo: null,
  state: 'confirmed' as const,
  attemptId: null,
  bindingId: 'binding-telegram-1',
  principalId: 'telegram-user-1',
  principalName: 'Cindy User',
  scopeId: 'bot-1',
  scopeName: 'cindy_example_bot',
  connectUrl: null,
  expiresAt: null,
  reason: null,
  remediationUrl: 'https://t.me/cindy_example_bot',
  actions: ['revoke', 'open_provider', 'add_to_group'],
};

describe('durable Hook recovery', () => {
  it('retains legacy Slack deliveries after current binding confirmation without passive replay', async () => {
    const transportOpts: HookTransportOpts[] = [];
    const handleDispatch = vi.fn();
    const dispatcher = {
      handleDispatch, onConnected: vi.fn(), onDisconnected: vi.fn(),
      activateAccount: vi.fn(), deactivateAccount: vi.fn(async () => undefined), dispose: vi.fn(),
    } as unknown as NonNullable<HookControlManagerDeps['dispatcher']>;
    const frame = makeTaskDispatch({ requestId: 'legacy-request', externalKey: 'slack:T1:C1:1.2', workspace: 'chat',
      prompt: 'test', source: { im: 'slack', teamId: 'T1' } });
    const retain = vi.fn(async (source: string, messageId: string, authority: string, payload: string) =>
      ({ source, messageId, authority, payload, phase: 'pending' as const, acceptedAt: 1 }));
    const inbox = { pending: vi.fn(), retain, read: vi.fn(async () => undefined) };
    const manager = makeManager(memoryStore({ url: 'wss://unused.example', enabled: true }), {
      dispatcher, durableInbox: () => inbox as unknown as TaskInboxIngress,
      createTransport: (opts) => { transportOpts.push(opts); return { send: () => true, dispose: () => {} }; },
    });
    try {
      manager.sync();
      const opts = transportOpts[0]!;
      opts.onWelcome?.({ serverName: 'old-slack', features: [] });
      opts.onStatus('connected', null);
      opts.onMessage(makeBindUpdate({ state: 'confirmed', slackUserId: 'U1', slackUserName: 'Owner', message: null }), () => true);
      expect(inbox.pending).not.toHaveBeenCalled();
      opts.onMessage(frame, () => true);
      await expect.poll(() => handleDispatch.mock.calls.length).toBe(1);
      expect(retain).toHaveBeenCalledWith(expect.stringMatching(/:slack$/), 'legacy-request', JSON.stringify(['transport-only','slack','T1','U1']), expect.any(String));
      expect(inbox.pending).not.toHaveBeenCalled();
      expect(handleDispatch).toHaveBeenCalledWith(expect.stringMatching(/:slack$/), expect.objectContaining({ requestId: 'legacy-request' }), expect.any(Function), undefined, undefined, expect.objectContaining({ phase: 'pending' }));
    } finally { manager.dispose(); }
  });

  it('waits for a fresh binding, and only replays matching authority through dispatch', async () => {
    const transportOpts: HookTransportOpts[] = [];
    const handleDispatch = vi.fn();
    const dispatcher = {
      handleDispatch, onConnected: vi.fn(), onDisconnected: vi.fn(),
      setEmojiReactionsMode: vi.fn(), settleAckReactions: vi.fn(),
      activateAccount: vi.fn(), deactivateAccount: vi.fn(async () => undefined), dispose: vi.fn(),
    } as unknown as NonNullable<HookControlManagerDeps['dispatcher']>;
    const payload = makeTaskDispatch({
      requestId: 'restart-input', externalKey: 'telegram:dm:bot-1:telegram-user-1:g0',
      workspace: 'chat', prompt: 'restore me', source: { im: 'telegram' },
    }).payload;
    const claimedInput = (requestId: string, sealed: boolean) => JSON.stringify({
      ...JSON.parse(serializeHookInput(makeTaskDispatch({ ...payload, requestId }))),
      target: { sessionId: 'task', isNew: false, inputClientId: `input-${requestId}` },
      reservation: { owner: 'previous-host', token: requestId, sealed },
    });
    const pending = vi.fn(async (source: string) => [{
      source, messageId: payload.requestId, authority: JSON.stringify(['telegram', 'binding-telegram-1', 'bot-1', 'telegram-user-1']),
      payload: serializeHookInput(makeTaskDispatch(payload)), acceptedAt: 1, phase: 'pending' as const,
    }, {
      source, messageId: 'wrong-binding', authority: JSON.stringify(['telegram', 'revoked-binding', 'bot-1', 'telegram-user-1']),
      payload: serializeHookInput(makeTaskDispatch({ ...payload, requestId: 'wrong-binding' })), acceptedAt: 2, phase: 'pending' as const,
    }, {
      source, messageId: 'unstarted', authority: JSON.stringify(['telegram', 'binding-telegram-1', 'bot-1', 'telegram-user-1']),
      payload: claimedInput('unstarted', false), acceptedAt: 3, phase: 'claimed' as const,
    }, {
      source, messageId: 'sealed', authority: JSON.stringify(['telegram', 'binding-telegram-1', 'bot-1', 'telegram-user-1']),
      payload: claimedInput('sealed', true), acceptedAt: 4, phase: 'claimed' as const,
    }]);
    const inbox = {
      pending, retain: vi.fn(), claim: vi.fn(async () => true), updatePayload: vi.fn(async () => true),
      read: vi.fn(), settle: vi.fn(async () => {}),
      settleIfDelivered: vi.fn(async () => false), requeueClaim: vi.fn(async () => true),
    };
    const manager = makeManager(memoryStore({ url: 'wss://unused.example', enabled: false, telegramEnabled: true }), {
      dispatcher, durableInbox: () => inbox as unknown as TaskInboxIngress,
      readInboxDeliveryReceipt: vi.fn(async () => 'unknown' as const),
      createTransport: (opts) => { transportOpts.push(opts); return { send: () => true, dispose: () => {} }; },
    });
    try {
      manager.sync();
      const opts = transportOpts[0]!;
      opts.onWelcome?.({ serverName: 'telegram-hook', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_SESSION_PICKER] });
      opts.onStatus('connected', null);
      expect(handleDispatch).not.toHaveBeenCalled();
      expect(pending).not.toHaveBeenCalled();
      opts.onMessage(makeProviderBindState(TELEGRAM_CONFIRMED), () => true);
      await expect.poll(() => handleDispatch.mock.calls.length).toBe(2);
      expect(handleDispatch).toHaveBeenCalledWith(expect.stringMatching(/:telegram$/), expect.objectContaining({ requestId: 'restart-input' }), expect.any(Function), undefined, undefined, expect.objectContaining({ phase: 'pending' }));
      expect(handleDispatch).toHaveBeenCalledWith(expect.stringMatching(/:telegram$/), expect.objectContaining({ requestId: 'unstarted', sessionId: 'task' }), expect.any(Function), undefined, undefined, expect.objectContaining({ phase: 'pending' }));
      expect(inbox.requeueClaim).toHaveBeenCalledTimes(1);
      expect(inbox.settleIfDelivered).toHaveBeenCalledTimes(2);
      inbox.read.mockResolvedValueOnce({ phase: 'claimed' });
      opts.onMessage(makeTaskDispatch({ ...payload, externalKey: 'telegram:dm:bot-1:old-user:g0' }), () => true);
      await expect.poll(() => inbox.read.mock.calls.length).toBe(1);
      await Promise.resolve();
      expect(handleDispatch).toHaveBeenCalledTimes(2);
    } finally { manager.dispose(); }
  });
});

describe('Telegram provider capability, binding and prefs', () => {
  it('releases the pending Telegram chunk on cancellation and isolates late replies from retries', async () => {
    const dispatcher = stubDispatcher();
    const transports: HookTransportOpts[] = [];
    const sendBinary = vi.fn((_frame: Buffer) => true);
    const manager = makeManager(memoryStore({ url: 'wss://hook.test', enabled: false, telegramEnabled: true }), {
      dispatcher,
      createTransport: opts => {
        transports.push(opts);
        return { send: () => true, sendBinary, dispose: vi.fn() };
      },
    });
    cleanups.push(() => manager.dispose());
    manager.sync();
    const transport = transports[0]!;
    expect(transport.buildHello().features).toEqual(expect.arrayContaining([
      'telegram-local-download-2000000000-v1', 'telegram-task-file-chunks-v1',
    ]));
    transport.onWelcome?.({ serverName: 'telegram', features: [...TELEGRAM_FEATURES, TELEGRAM_UPLOAD_FEATURE, TELEGRAM_LOCAL_UPLOAD] });
    transport.onStatus('connected', null);
    const upload = vi.mocked(dispatcher.onConnected).mock.lastCall![3]!;
    const cancel = new AbortController();
    expect(upload.download).toBeUndefined();
    const send = (signal: AbortSignal) => upload(Buffer.from('x'), undefined, undefined, signal);
    const reply = (index: number) => {
      const replyTo = sendBinary.mock.calls[index]![0].toString('utf8', 4, 40);
      transport.onMessage(makeToolResponse({ replyTo, ok: true, result: {} }), () => true);
    };
    vi.useFakeTimers();
    try {
      const first = send(cancel.signal).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      cancel.abort();
      expect(vi.getTimerCount()).toBe(0);
      await expect(first).resolves.toMatchObject({ name: 'AbortError' });
      const retry = send(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(0);
      reply(0);
      expect(vi.getTimerCount()).toBe(1);
      reply(1);
      await expect(retry).resolves.toEqual(expect.any(String));
      expect(vi.getTimerCount()).toBe(0);
      expect(sendBinary).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('冷启动与账号重激活都从缓存恢复 Telegram actions', async () => {
    const store = memoryStore({
      url: 'wss://unused.example',
      enabled: false,
      telegramEnabled: false,
      telegramBindingCache: {
        bindingId: 'binding-telegram-1',
        principalId: 'telegram-user-1',
        principalName: 'Cindy User',
        scopeId: 'bot-1',
        scopeName: 'cindy_example_bot',
      },
    });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    expect(manager.snapshot().telegram.binding?.actions).toEqual([
      'revoke',
      'open_provider',
      'add_to_group',
    ]);
    await manager.deactivateAccount();
    manager.activateAccount();
    expect(manager.snapshot().telegram.binding?.actions).toEqual([
      'revoke',
      'open_provider',
      'add_to_group',
    ]);
  });

  it('迟到的旧 principal 群派发在读取本地群历史前被拒绝', async () => {
    const { wss, url } = await startServer();
    const handleDispatch = vi.fn();
    const dispatcher = {
      handleDispatch,
      createSession: vi.fn(),
      onConnected: vi.fn(),
      onDisconnected: vi.fn(),
      onMessageOpResult: vi.fn(),
      setEmojiReactionsMode: vi.fn(),
      settleAckReactions: vi.fn(),
      cancel: vi.fn(),
      handleSessionArchive: vi.fn(),
      handleInteractionDecision: vi.fn(),
      handleTurnDelivery: vi.fn(),
      handleXMediaResult: vi.fn(),
      activateAccount: vi.fn(),
      deactivateAccount: vi.fn(async () => undefined),
      dispose: vi.fn(),
    } as NonNullable<HookControlManagerDeps['dispatcher']>;
    const manager = makeManager(memoryStore({ url, enabled: false, telegramEnabled: true }), {
      dispatcher,
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({
          serverName: 'telegram-server',
          features: [...TELEGRAM_FEATURES, HOOK_FEATURE_GROUP_RELAY],
        }),
      ),
    );
    sock.send(serializeHookMessage(makeProviderBindState(TELEGRAM_CONFIRMED)));
    await expect
      .poll(() => manager.snapshot().telegram.binding?.state, { timeout: 3000 })
      .toBe('confirmed');

    sock.send(
      serializeHookMessage(
        makeTaskDispatch({
          requestId: 'stale-principal-group-task',
          externalKey: 'telegram:group:bot-1:-900:42:old-principal:g1',
          workspace: 'chat',
          prompt: 'must not read old principal history',
          source: { im: 'telegram' },
        }),
      ),
    );
    const rejected = await server.waitFor('task.ack');
    expect(rejected.type === 'task.ack' ? rejected.payload : null).toMatchObject({
      requestId: 'stale-principal-group-task',
      result: 'rejected',
      reason: 'invalid',
    });
    expect(handleDispatch).not.toHaveBeenCalled();

    sock.send(
      serializeHookMessage(
        makeTaskDispatch({
          requestId: 'current-principal-group-task',
          externalKey: 'telegram:group:bot-1:-900:42:telegram-user-1:g1',
          workspace: 'chat',
          prompt: 'current principal may dispatch',
          source: { im: 'telegram' },
        }),
      ),
    );
    await expect.poll(() => handleDispatch).toHaveBeenCalledOnce();
  });

  it('group.message 只接受与当前 Telegram binding 代际一致的 recipient', () => {
    const frame: GroupMessagePayload = {
      provider: 'telegram',
      recipient: { bindingId: 'binding-telegram-1', principalId: 'telegram-user-1' },
      chatId: '-900',
      threadId: null,
      messageId: '1',
      chatName: 'Ops',
      author: { name: 'Alice', id: '101' },
      text: 'hello',
      sentAt: 1,
    };
    const binding = {
      ...TELEGRAM_CONFIRMED,
      provider: 'telegram' as const,
      bindCode: null,
      remediationUrl: null,
    };

    expect(telegramGroupMessageOwner(frame, binding, true)).toBe('telegram-user-1');
    expect(
      telegramGroupMessageOwner(
        { ...frame, recipient: { ...frame.recipient!, bindingId: 'binding-old' } },
        binding,
        true,
      ),
    ).toBeNull();
    expect(
      telegramGroupMessageOwner(
        { ...frame, recipient: { ...frame.recipient!, principalId: 'old-principal' } },
        binding,
        true,
      ),
    ).toBeNull();
    expect(telegramGroupMessageOwner({ ...frame, recipient: undefined }, binding, true)).toBeNull();
    expect(telegramGroupMessageOwner(frame, binding, false)).toBeNull();
  });

  it('显式开启会等待服务端权威状态，缓存误报 confirmed 时仍自动发起绑定', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({
      url,
      enabled: false,
      telegramEnabled: false,
      telegramBindingCache: {
        bindingId: 'stale-binding',
        principalId: 'stale-principal',
        principalName: 'Old User',
        scopeId: 'bot-1',
        scopeName: 'cindy_example_bot',
      },
    });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.setProviderEnabled('telegram', true);
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');

    sock.send(
      serializeHookMessage(
        makeProviderBindState({
          ...TELEGRAM_PENDING,
          state: 'none',
          attemptId: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          expiresAt: null,
          actions: [],
        }),
      ),
    );

    const start = await server.waitFor('provider.bind.start');
    expect(start.type === 'provider.bind.start' ? start.payload.provider : null).toBe('telegram');
    expect(manager.snapshot().telegram.binding).toMatchObject({ state: 'pending' });
  });

  it('账号切换会丢弃上一账号尚未消费的 Telegram 自动绑定意图', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: false });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connections: Array<{
      sock: ServerSocket;
      server: ReturnType<typeof collectFrames>;
    }> = [];
    wss.on('connection', (sock) => connections.push({ sock, server: collectFrames(sock) }));

    manager.setProviderEnabled('telegram', true);
    await expect.poll(() => connections.length, { timeout: 3000 }).toBe(1);
    await connections[0].server.waitFor('hello');

    await manager.deactivateAccount();
    manager.activateAccount();
    await expect.poll(() => connections.length, { timeout: 3000 }).toBe(2);

    const nextAccount = connections[1];
    await nextAccount.server.waitFor('hello');
    nextAccount.sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    nextAccount.sock.send(
      serializeHookMessage(
        makeProviderBindState({
          ...TELEGRAM_PENDING,
          state: 'none',
          attemptId: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          expiresAt: null,
          actions: [],
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(
      nextAccount.server.frames.filter((frame) => frame.type === 'provider.bind.start'),
    ).toEqual([]);
  });

  it('未配置 Telegram 独立端点时明确报错，不回退或误连 Slack URL', () => {
    const store = memoryStore({
      url: 'wss://slack-hook.example.test',
      enabled: false,
      telegramEnabled: false,
    });
    const manager = makeManager(store, {
      getTelegramUrl: () => '',
      createTransport: () => {
        throw new Error('transport must not be created without a Telegram endpoint');
      },
    });
    cleanups.push(() => manager.dispose());

    manager.setProviderEnabled('telegram', true);

    expect(manager.snapshot()).toMatchObject({
      status: 'disabled',
      telegram: {
        enabled: true,
        url: '',
        status: 'error',
        available: false,
        capabilityPending: false,
        lastError: 'Telegram service endpoint is not configured',
      },
    });
  });

  it('未配置 Slack 端点时明确报错且不建连接，退出账号后不留旧错误', async () => {
    const manager = makeManager(memoryStore({ url: '', enabled: true }), {
      createTransport: () => {
        throw new Error('transport must not be created without a Slack endpoint');
      },
    });
    cleanups.push(() => manager.dispose());

    manager.sync();
    expect(manager.snapshot()).toMatchObject({
      enabled: true, status: 'error', lastError: 'Slack service endpoint is not configured',
    });

    await manager.deactivateAccount();
    expect(manager.snapshot()).toMatchObject({ enabled: true, lastError: null });
  });

  it('provider lane 的 hello 各带自己那份默认工作目录, 互不串', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({
      url,
      enabled: false,
      telegramEnabled: true,
      workspaces: WORKSPACES,
      telegramDefaultWorkspace: 'blog',
      xDefaultWorkspace: 'xdmaker',
    });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    const hello = await server.waitFor('hello');
    if (hello.type !== 'hello') throw new Error('unreachable');
    expect(hello.payload.defaultWorkspace).toBe('blog');
  });

  it('未设默认工作目录时 hello 不带该字段(而不是带 null)', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({
      url,
      enabled: false,
      telegramEnabled: true,
      workspaces: WORKSPACES,
    });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    const hello = await server.waitFor('hello');
    if (hello.type !== 'hello') throw new Error('unreachable');
    expect('defaultWorkspace' in hello.payload).toBe(false);
  });

  it('账号 drain 等待 recent-session 查询，并丢弃旧代 query.response', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    let resolveSessions: ((sessions: []) => void) | undefined;
    const listRecentSessions = () =>
      new Promise<[]>((resolve) => {
        resolveSessions = resolve;
      });
    const manager = makeManager(store, { listRecentSessions });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    sock.send(
      serializeHookMessage(makeQueryRequest({ queryId: 'sessions-old', kind: 'sessions' })),
    );
    await expect.poll(() => resolveSessions).toBeTypeOf('function');

    let drained = false;
    const draining = manager.deactivateAccount().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    resolveSessions?.([]);
    await draining;

    expect(server.frames.some((frame) => frame.type === 'query.response')).toBe(false);
  });

  it('更新的账号 teardown 会取消 drain 期间排队的重新激活', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    let resolveSessions: ((sessions: []) => void) | undefined;
    const manager = makeManager(store, {
      listRecentSessions: () =>
        new Promise<[]>((resolve) => {
          resolveSessions = resolve;
        }),
    });
    cleanups.push(() => manager.dispose());

    let connectionCount = 0;
    wss.on('connection', () => {
      connectionCount += 1;
    });
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    sock.send(
      serializeHookMessage(makeQueryRequest({ queryId: 'keep-drain-open', kind: 'sessions' })),
    );
    await expect.poll(() => resolveSessions).toBeTypeOf('function');

    const firstTeardown = manager.deactivateAccount();
    manager.activateAccount();
    const newerTeardown = manager.deactivateAccount();
    resolveSessions?.([]);
    await Promise.all([firstTeardown, newerTeardown]);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(connectionCount).toBe(1);
  });

  it('Telegram 在线时打开 Slack 会新建独立连接，并由 Slack 状态回放发起绑定', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connections: Array<{
      sock: ServerSocket;
      server: ReturnType<typeof collectFrames>;
    }> = [];
    wss.on('connection', (sock) => connections.push({ sock, server: collectFrames(sock) }));
    manager.sync();
    await expect.poll(() => connections.length, { timeout: 3000 }).toBe(1);
    const telegram = connections[0];
    const telegramHello = await telegram.server.waitFor('hello');
    if (telegramHello.type !== 'hello') throw new Error('unreachable');
    expect(telegramHello.payload.statusReactions).toMatchObject({
      queued: '👀',
      processing: ['🤔', '🤓', '✍'],
      error: '👎',
      expressiveError: expect.arrayContaining(['😢']),
    });
    expect(telegramHello.payload.features).toContain(HOOK_FEATURE_PROVIDER_BIND);
    expect(telegramHello.payload.features).toContain(HOOK_FEATURE_SESSION_RESULT);
    expect(telegramHello.payload.features).not.toContain(HOOK_FEATURE_MULTI_TEAM);
    expect(telegramHello.payload.features).not.toContain(HOOK_FEATURE_IM_QUESTIONS);
    expect(telegramHello.payload.features).not.toContain(HOOK_FEATURE_SLACK_SEND_APPROVAL);
    telegram.sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    expect(manager.snapshot().status).toBe('disabled');

    manager.armAutoBind();
    manager.setProviderEnabled('slack', true);
    await expect.poll(() => connections.length, { timeout: 3000 }).toBe(2);
    const slack = connections[1];
    const slackHello = await slack.server.waitFor('hello');
    if (slackHello.type !== 'hello') throw new Error('unreachable');
    expect(slackHello.payload.features).toContain(HOOK_FEATURE_MULTI_TEAM);
    expect(slackHello.payload.features).toContain(HOOK_FEATURE_SESSION_RESULT);
    expect(slackHello.payload.features).toContain(HOOK_FEATURE_SLACK_SEND_APPROVAL);
    expect(slackHello.payload.features).not.toContain(HOOK_FEATURE_PROVIDER_BIND);
    slack.sock.send(
      serializeHookMessage(makeWelcome({ serverName: 'slack-server', features: [] })),
    );
    slack.sock.send(
      serializeHookMessage(
        makeBindUpdate({ state: 'none', slackUserId: null, slackUserName: null, message: null }),
      ),
    );
    const start = await slack.server.waitFor('bind.start');
    expect(start.type).toBe('bind.start');
    expect(store.get()).toMatchObject({ enabled: true, telegramEnabled: true });
    expect(manager.snapshot().binding?.state).toBe('pending');
    expect(manager.snapshot().telegram.status).toBe('connected');
  });

  it('only reports current Telegram binding authority after its live snapshot', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());
    const connected = once(wss, 'connection');
    manager.sync();
    const [socket] = await connected as [ServerSocket];
    const server = collectFrames(socket);
    await server.waitFor('hello');
    socket.send(serializeHookMessage(
      makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
    ));
    await expect.poll(() => manager.snapshot().telegram.status).toBe('connected');
    expect(manager.providerBindingIsCurrent('telegram')).toBe(false);
    expect(server.frames.some(frame => frame.type === 'provider.bind.start')).toBe(false);

    socket.send(serializeHookMessage(makeProviderBindState(TELEGRAM_CONFIRMED)));
    await expect.poll(() => manager.providerBindingIsCurrent('telegram')).toBe(true);
    expect(manager.snapshot().telegram.binding?.state).toBe('confirmed');
    manager.setProviderEnabled('telegram', false);
    expect(manager.providerBindingIsCurrent('telegram')).toBe(false);
  });

  it('Telegram 服务能力不匹配时保留用户开关，Slack 连接与帧边界保持独立', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: true, telegramEnabled: true });
    const listAgentModels = vi.fn(() => []);
    const listRecentSessions = vi.fn(async () => []);
    const manager = makeManager(store, { listAgentModels, listRecentSessions });
    cleanups.push(() => manager.dispose());

    const connections: Array<{
      sock: ServerSocket;
      server: ReturnType<typeof collectFrames>;
      hello?: HookMessage;
    }> = [];
    wss.on('connection', (sock) => connections.push({ sock, server: collectFrames(sock) }));
    manager.sync();
    await expect.poll(() => connections.length, { timeout: 3000 }).toBe(2);
    for (const connection of connections)
      connection.hello = await connection.server.waitFor('hello');
    const telegram = connections.find((connection) => {
      const hello = connection.hello;
      return (
        hello?.type === 'hello' &&
        hello.payload.features?.includes(HOOK_FEATURE_PROVIDER_BIND) === true
      );
    });
    const slack = connections.find((connection) => connection !== telegram);
    if (!telegram || !slack) throw new Error('provider connections not found');

    slack.sock.send(
      serializeHookMessage(makeWelcome({ serverName: 'slack-server', features: [] })),
    );
    telegram.sock.send(
      serializeHookMessage(makeWelcome({ serverName: 'old-telegram-server', features: [] })),
    );

    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    expect(store.get()).toMatchObject({ enabled: true, telegramEnabled: true });
    expect(manager.snapshot().telegram).toMatchObject({
      available: false,
      capabilityPending: false,
      enabled: true,
      status: 'connected',
    });
    expect(slack.sock.readyState).toBe(slack.sock.OPEN);
    expect(telegram.sock.readyState).toBe(telegram.sock.OPEN);

    for (const kind of ['workspaces', 'models', 'sessions'] as const) {
      telegram.sock.send(
        serializeHookMessage(makeQueryRequest({ queryId: `old-node-${kind}`, kind })),
      );
    }
    await expect
      .poll(
        () => telegram.server.frames.filter((frame) => frame.type === 'query.response').length,
        { timeout: 3000 },
      )
      .toBe(3);
    const oldNodeResponses = telegram.server.frames.filter(
      (frame) => frame.type === 'query.response',
    );
    expect(oldNodeResponses.map((frame) => frame.payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ queryId: 'old-node-workspaces', ok: false }),
        expect.objectContaining({ queryId: 'old-node-models', ok: false }),
        expect.objectContaining({ queryId: 'old-node-sessions', ok: false }),
      ]),
    );
    expect(listAgentModels).not.toHaveBeenCalled();
    expect(listRecentSessions).not.toHaveBeenCalled();

    slack.sock.send(serializeHookMessage(makeProviderBindState(TELEGRAM_CONFIRMED)));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(manager.snapshot().telegram.binding).toBeNull();

    slack.sock.send(
      serializeHookMessage(
        makeTaskDispatch({
          requestId: 'wrong-transport-telegram-task',
          externalKey: 'telegram:dm:bot-1:user-1:g0',
          workspace: 'chat',
          prompt: 'must not cross the Slack service boundary',
          source: { im: 'telegram' },
        }),
      ),
    );
    const ack = await slack.server.waitFor('task.ack');
    expect(ack.type === 'task.ack' ? ack.payload : null).toMatchObject({
      requestId: 'wrong-transport-telegram-task',
      result: 'rejected',
      reason: 'invalid',
    });
  });

  it('Telegram 连接到旧节点时保留开关，并在重连到新节点后自动恢复', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: false });
    const manager = makeManager(store, {
      createTransport: (opts) =>
        createHookTransport({
          ...opts,
          timing: { backoffBaseMs: 10, backoffMaxMs: 20, standbyRetryMs: 200 },
        }),
    });
    cleanups.push(() => manager.dispose());

    const connections: Array<{
      sock: ServerSocket;
      server: ReturnType<typeof collectFrames>;
    }> = [];
    wss.on('connection', (sock) => connections.push({ sock, server: collectFrames(sock) }));
    manager.setProviderEnabled('telegram', true);
    await expect.poll(() => connections.length, { timeout: 3000 }).toBe(1);
    await connections[0].server.waitFor('hello');
    connections[0].sock.send(
      serializeHookMessage(makeWelcome({ serverName: 'old-server', features: [] })),
    );

    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    expect(manager.snapshot().telegram).toMatchObject({
      available: false,
      capabilityPending: false,
      enabled: true,
    });
    expect(store.get()).toMatchObject({ enabled: false, telegramEnabled: true });

    connections[0].sock.terminate();
    await expect.poll(() => connections.length, { timeout: 3000 }).toBe(2);
    await connections[1].server.waitFor('hello');
    connections[1].sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );

    await expect.poll(() => manager.snapshot().telegram.available, { timeout: 3000 }).toBe(true);
    expect(manager.snapshot().telegram).toMatchObject({
      enabled: true,
      status: 'connected',
    });
    expect(store.get().telegramEnabled).toBe(true);

    connections[1].sock.send(
      serializeHookMessage(
        makeProviderBindState({
          ...TELEGRAM_PENDING,
          state: 'none',
          attemptId: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          expiresAt: null,
          actions: [],
        }),
      ),
    );
    const start = await connections[1].server.waitFor('provider.bind.start');
    expect(start.type === 'provider.bind.start' ? start.payload.provider : null).toBe('telegram');
  });

  it('Telegram 重连时不会沿用上一节点能力在新 welcome 前泄露本机查询数据', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    const listAgentModels = vi.fn(() => []);
    const manager = makeManager(store, {
      listAgentModels,
      createTransport: (opts) =>
        createHookTransport({
          ...opts,
          timing: { backoffBaseMs: 10, backoffMaxMs: 20, standbyRetryMs: 200 },
        }),
    });
    cleanups.push(() => manager.dispose());

    const connections: Array<{
      sock: ServerSocket;
      server: ReturnType<typeof collectFrames>;
    }> = [];
    wss.on('connection', (sock) => connections.push({ sock, server: collectFrames(sock) }));
    manager.sync();
    await expect.poll(() => connections.length, { timeout: 3000 }).toBe(1);
    await connections[0].server.waitFor('hello');
    connections[0].sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect.poll(() => manager.snapshot().telegram.available, { timeout: 3000 }).toBe(true);

    connections[0].sock.terminate();
    await expect.poll(() => connections.length, { timeout: 3000 }).toBe(2);
    const reconnect = connections[1];
    await reconnect.server.waitFor('hello');
    reconnect.sock.send(
      serializeHookMessage(makeQueryRequest({ queryId: 'before-new-welcome', kind: 'models' })),
    );

    const response = await reconnect.server.waitFor('query.response');
    expect(response.type === 'query.response' ? response.payload : null).toMatchObject({
      queryId: 'before-new-welcome',
      ok: false,
    });
    expect(listAgentModels).not.toHaveBeenCalled();
  });

  it('Telegram transport 停止时清理已协商能力', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect.poll(() => manager.snapshot().telegram.available, { timeout: 3000 }).toBe(true);

    manager.setProviderEnabled('telegram', false);

    await expect.poll(() => sock.readyState, { timeout: 3000 }).toBe(sock.CLOSED);
    expect(manager.snapshot().telegram).toMatchObject({
      available: false,
      capabilityPending: false,
      enabled: false,
      status: 'disabled',
    });
  });

  it('Telegram-only 开关建连，none 后发起绑定，且只打开当前请求的一次性 deep link', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: false });
    const opened: string[] = [];
    const manager = makeManager(store, {
      openTelegramUrl: (value) => {
        opened.push(value);
      },
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.setProviderEnabled('telegram', true);
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');

    sock.send(
      serializeHookMessage(
        makeProviderBindState({
          ...TELEGRAM_PENDING,
          state: 'none',
          attemptId: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          expiresAt: null,
          actions: [],
        }),
      ),
    );
    const start = await server.waitFor('provider.bind.start');
    if (start.type !== 'provider.bind.start') throw new Error('unreachable');
    expect(start.payload.provider).toBe('telegram');

    const pending = { ...TELEGRAM_PENDING, replyTo: start.payload.requestId };
    sock.send(serializeHookMessage(makeProviderBindUpdate(pending)));
    await expect.poll(() => opened, { timeout: 3000 }).toEqual([pending.connectUrl]);
    expect(manager.snapshot().telegram.binding).toMatchObject({
      state: 'pending',
      attemptId: 'attempt-telegram-1',
      scopeName: 'cindy_example_bot',
    });

    sock.send(serializeHookMessage(makeProviderBindState(TELEGRAM_PENDING)));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(opened).toEqual([pending.connectUrl]);

    expect(manager.providerBindCancel('telegram')).toBe(true);
    await expect
      .poll(() => server.frames.some((frame) => frame.type === 'provider.bind.cancel'), {
        timeout: 3000,
      })
      .toBe(true);
    expect(manager.snapshot().telegram.binding).toMatchObject({
      state: 'failed',
      reason: 'cancelled',
    });
    expect(store.get()).toMatchObject({ enabled: false, telegramEnabled: true });
  });

  it('拒绝把非规范或冒充其它 bot 的绑定链接暴露给 renderer', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: false });
    const opened: string[] = [];
    const manager = makeManager(store, {
      openTelegramUrl: (value) => {
        opened.push(value);
      },
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.setProviderEnabled('telegram', true);
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    sock.send(
      serializeHookMessage(
        makeProviderBindState({
          ...TELEGRAM_PENDING,
          state: 'none',
          attemptId: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          expiresAt: null,
          actions: [],
        }),
      ),
    );
    const start = await server.waitFor('provider.bind.start');
    if (start.type !== 'provider.bind.start') throw new Error('unreachable');

    sock.send(
      serializeHookMessage(
        makeProviderBindUpdate({
          ...TELEGRAM_PENDING,
          replyTo: start.payload.requestId,
          connectUrl: `https://example.com/cindy_example_bot?start=${'a'.repeat(43)}`,
        }),
      ),
    );

    await expect
      .poll(() => manager.snapshot().telegram.binding?.reason, { timeout: 3000 })
      .toBe('invalid-connect-url');
    expect(manager.snapshot().telegram.binding).toMatchObject({
      state: 'failed',
      connectUrl: null,
      actions: ['retry'],
    });
    expect(opened).toEqual([]);
  });

  it('welcome 后先到的实时确认不会被迟到的初始 none 快照回滚', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');

    sock.send(serializeHookMessage(makeProviderBindUpdate(TELEGRAM_CONFIRMED)));
    await expect
      .poll(() => manager.snapshot().telegram.binding?.state, { timeout: 3000 })
      .toBe('confirmed');
    sock.send(
      serializeHookMessage(
        makeProviderBindState({
          ...TELEGRAM_PENDING,
          state: 'none',
          attemptId: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          expiresAt: null,
          actions: [],
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(manager.snapshot().telegram.binding).toMatchObject({
      state: 'confirmed',
      bindingId: 'binding-telegram-1',
    });
    expect(store.get().telegramBindingCache).toMatchObject({
      bindingId: 'binding-telegram-1',
    });
  });

  it('本地绑定缓存写失败时仍保留并广播服务端确认态', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    store.setProviderBindingCache = () => {
      throw new Error('disk full');
    };
    const warnings: string[] = [];
    const manager = makeManager(store, {
      log: { info: () => {}, warn: (message) => warnings.push(message) },
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');

    sock.send(serializeHookMessage(makeProviderBindUpdate(TELEGRAM_CONFIRMED)));

    await expect
      .poll(() => manager.snapshot().telegram.binding?.state, { timeout: 3000 })
      .toBe('confirmed');
    expect(manager.snapshot().telegram.binding).toMatchObject({
      bindingId: 'binding-telegram-1',
      principalId: 'telegram-user-1',
    });
    expect(warnings).toContain('persist Telegram binding cache failed (Error)');
  });

  it('丢弃旧 start/cancel/revoke 与旧 binding 状态，不覆盖最新 Telegram 绑定', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: false });
    const opened: string[] = [];
    const manager = makeManager(store, {
      openTelegramUrl: (value) => {
        opened.push(value);
      },
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.setProviderEnabled('telegram', true);
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    sock.send(
      serializeHookMessage(
        makeProviderBindState({
          ...TELEGRAM_PENDING,
          state: 'none',
          attemptId: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          expiresAt: null,
          actions: [],
        }),
      ),
    );
    await expect
      .poll(() => server.frames.filter((frame) => frame.type === 'provider.bind.start').length)
      .toBe(1);
    const firstStart = server.frames.find((frame) => frame.type === 'provider.bind.start');
    if (firstStart?.type !== 'provider.bind.start') throw new Error('unreachable');

    expect(manager.providerBindStart('telegram')).toBe(true);
    await expect
      .poll(() => server.frames.filter((frame) => frame.type === 'provider.bind.start').length)
      .toBe(2);
    const secondStart = server.frames.filter((frame) => frame.type === 'provider.bind.start')[1];
    if (secondStart?.type !== 'provider.bind.start') throw new Error('unreachable');

    sock.send(
      serializeHookMessage(
        makeProviderBindUpdate({
          ...TELEGRAM_PENDING,
          replyTo: firstStart.payload.requestId,
          attemptId: 'attempt-old-start',
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(manager.snapshot().telegram.binding).toMatchObject({
      state: 'pending',
      attemptId: null,
    });
    expect(opened).toEqual([]);

    sock.send(
      serializeHookMessage(
        makeProviderBindUpdate({
          ...TELEGRAM_PENDING,
          replyTo: secondStart.payload.requestId,
          attemptId: 'attempt-current',
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.binding?.attemptId, { timeout: 3000 })
      .toBe('attempt-current');
    expect(opened).toHaveLength(1);

    expect(manager.providerBindCancel('telegram')).toBe(true);
    await expect
      .poll(() => server.frames.filter((frame) => frame.type === 'provider.bind.cancel').length)
      .toBe(1);
    const cancel = server.frames.find((frame) => frame.type === 'provider.bind.cancel');
    if (cancel?.type !== 'provider.bind.cancel') throw new Error('unreachable');
    expect(manager.providerBindStart('telegram')).toBe(true);
    await expect
      .poll(() => server.frames.filter((frame) => frame.type === 'provider.bind.start').length)
      .toBe(3);
    const retry = server.frames.filter((frame) => frame.type === 'provider.bind.start')[2];
    if (retry?.type !== 'provider.bind.start') throw new Error('unreachable');

    sock.send(
      serializeHookMessage(
        makeProviderBindUpdate({
          ...TELEGRAM_PENDING,
          replyTo: cancel.payload.requestId,
          state: 'failed',
          attemptId: 'attempt-current',
          connectUrl: null,
          expiresAt: null,
          reason: 'cancelled',
          actions: ['retry'],
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(manager.snapshot().telegram.binding).toMatchObject({
      state: 'pending',
      attemptId: null,
    });

    sock.send(
      serializeHookMessage(
        makeProviderBindUpdate({
          ...TELEGRAM_PENDING,
          replyTo: retry.payload.requestId,
          attemptId: 'attempt-retry',
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.binding?.attemptId, { timeout: 3000 })
      .toBe('attempt-retry');

    const confirmed = {
      ...TELEGRAM_CONFIRMED,
      bindingId: 'binding-current',
      principalId: 'telegram-user-current',
    };
    sock.send(serializeHookMessage(makeProviderBindUpdate(confirmed)));
    await expect
      .poll(() => manager.snapshot().telegram.binding?.bindingId, { timeout: 3000 })
      .toBe('binding-current');

    sock.send(
      serializeHookMessage(
        makeProviderBindUpdate({
          ...confirmed,
          state: 'revoked',
          bindingId: 'binding-old',
          reason: 'user-revoked',
          actions: ['retry'],
        }),
      ),
    );
    sock.send(
      serializeHookMessage(
        makeProviderBindState({
          ...TELEGRAM_PENDING,
          state: 'none',
          attemptId: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          expiresAt: null,
          actions: [],
        }),
      ),
    );
    sock.send(
      serializeHookMessage(
        makeProviderBindUpdate({ ...TELEGRAM_CONFIRMED, bindingId: 'binding-old' }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(manager.snapshot().telegram.binding).toMatchObject({
      state: 'confirmed',
      bindingId: 'binding-current',
      principalId: 'telegram-user-current',
    });
    expect(store.get().telegramBindingCache).toMatchObject({ bindingId: 'binding-current' });

    expect(manager.providerBindRevoke('telegram')).toBe(true);
    await expect
      .poll(() => server.frames.filter((frame) => frame.type === 'provider.bind.revoke').length)
      .toBe(1);
    const revoke = server.frames.find((frame) => frame.type === 'provider.bind.revoke');
    if (revoke?.type !== 'provider.bind.revoke') throw new Error('unreachable');
    sock.send(
      serializeHookMessage(
        makeProviderBindUpdate({
          ...TELEGRAM_PENDING,
          replyTo: revoke.payload.requestId,
          state: 'failed',
          attemptId: revoke.payload.requestId,
          connectUrl: null,
          expiresAt: null,
          reason: 'binding-not-found',
          actions: ['retry'],
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(manager.snapshot().telegram.binding).toMatchObject({
      state: 'confirmed',
      bindingId: 'binding-current',
    });
  });

  it('hello 声明完整 Telegram 能力，confirmed 绑定持久化、偏好隔离读写并可显式解绑', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    const notified: unknown[] = [];
    const behaviorNotified: unknown[] = [];
    const opened: string[] = [];
    let rejectOpen = false;
    const manager = makeManager(store, {
      notifyProviderPrefs: (view) => notified.push(view),
      notifyTelegramBehavior: (view) => behaviorNotified.push(view),
      openTelegramUrl: async (value) => {
        if (rejectOpen) throw new Error('no system URL handler');
        opened.push(value);
      },
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    const hello = await server.waitFor('hello');
    if (hello.type !== 'hello') throw new Error('unreachable');
    expect(hello.payload.features).toEqual(expect.arrayContaining(TELEGRAM_FEATURES));
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    sock.send(serializeHookMessage(makeProviderBindState(TELEGRAM_CONFIRMED)));
    await expect
      .poll(() => manager.snapshot().telegram.binding?.state, { timeout: 3000 })
      .toBe('confirmed');
    const startsBeforeDuplicate = server.frames.filter(
      (frame) => frame.type === 'provider.bind.start',
    ).length;
    expect(manager.providerBindStart('telegram')).toBe(false);
    expect(server.frames.filter((frame) => frame.type === 'provider.bind.start')).toHaveLength(
      startsBeforeDuplicate,
    );
    expect(store.get().telegramBindingCache).toMatchObject({
      bindingId: 'binding-telegram-1',
      principalId: 'telegram-user-1',
      scopeId: 'bot-1',
    });
    await expect(manager.openProviderAction('telegram', 'connect')).resolves.toBe(false);
    await expect(manager.openProviderAction('telegram', 'provider')).resolves.toBe(true);
    await expect(manager.openProviderAction('telegram', 'add-to-group')).resolves.toBe(true);
    expect(opened).toEqual([
      'https://t.me/cindy_example_bot',
      'https://t.me/cindy_example_bot?startgroup=true',
    ]);
    rejectOpen = true;
    await expect(manager.openProviderAction('telegram', 'provider')).rejects.toThrow(
      'no system URL handler',
    );

    const prefs = {
      provider: 'telegram' as const,
      bindingId: 'binding-telegram-1',
      scopeId: null,
      bound: true,
      prefs: [
        {
          workspace: 'xdmaker',
          model: 'gpt-5.6',
          effort: 'high',
          agentKind: 'codex',
          permissionMode: 'full-access',
        },
      ],
    };
    const readPromise = manager.getProviderWorkspacePrefs('telegram');
    const get = await server.waitFor('provider.prefs.get');
    if (get.type !== 'provider.prefs.get') throw new Error('unreachable');
    expect(get.payload).toMatchObject({
      provider: 'telegram',
      bindingId: 'binding-telegram-1',
      scopeId: null,
    });
    sock.send(
      serializeHookMessage(makeProviderPrefsState({ ...prefs, replyTo: get.payload.requestId })),
    );
    await expect(readPromise).resolves.toEqual(prefs);

    const writePromise = manager.setProviderWorkspacePrefs('telegram', 'xdmaker', {
      effort: 'low',
      permissionMode: null,
    });
    const set = await server.waitFor('provider.prefs.set');
    if (set.type !== 'provider.prefs.set') throw new Error('unreachable');
    expect(set.payload).toMatchObject({
      provider: 'telegram',
      bindingId: 'binding-telegram-1',
      scopeId: null,
      workspace: 'xdmaker',
      effort: 'low',
      permissionMode: null,
    });
    expect('model' in set.payload).toBe(false);
    sock.send(
      serializeHookMessage(makeProviderPrefsState({ ...prefs, replyTo: set.payload.requestId })),
    );
    await expect(writePromise).resolves.toEqual(prefs);
    expect(notified).toEqual([]);

    const behavior = {
      provider: 'telegram' as const,
      bindingId: 'binding-telegram-1',
      bound: true,
      emojiReactions: 'minimal' as const,
      replyQuoteDm: 'off' as const,
      replyQuoteGroup: 'first' as const,
      groupActivation: { '-1001': 'always' as const },
    };
    await expect(manager.getTelegramBehavior('stale-binding')).rejects.toBeInstanceOf(
      HookNotConnectedError,
    );
    expect(
      server.frames
        .filter((frame) => frame.type === 'provider.behavior.get')
        .every((frame) => frame.payload.bindingId !== 'stale-binding'),
    ).toBe(true);

    const behaviorGetsBefore = server.frames.filter(
      (frame) => frame.type === 'provider.behavior.get',
    ).length;
    const behaviorRead = manager.getTelegramBehavior('binding-telegram-1');
    await vi.waitFor(() =>
      expect(
        server.frames.filter((frame) => frame.type === 'provider.behavior.get').length,
      ).toBeGreaterThan(behaviorGetsBefore),
    );
    const behaviorGet = server.frames
      .filter((frame) => frame.type === 'provider.behavior.get')
      .at(-1)!;
    if (behaviorGet.type !== 'provider.behavior.get') throw new Error('unreachable');
    sock.send(
      serializeHookMessage(
        makeProviderBehaviorState({ ...behavior, replyTo: behaviorGet.payload.requestId }),
      ),
    );
    await expect(behaviorRead).resolves.toEqual({
      bindingId: 'binding-telegram-1',
      bound: true,
      emojiReactions: 'minimal',
      replyQuoteDm: 'off',
      replyQuoteGroup: 'first',
      groupActivation: { '-1001': 'always' },
    });

    const behaviorWrite = manager.setTelegramBehavior('binding-telegram-1', {
      emojiReactions: 'expressive',
      replyQuoteGroup: 'all',
    });
    const behaviorSet = await server.waitFor('provider.behavior.set');
    if (behaviorSet.type !== 'provider.behavior.set') throw new Error('unreachable');
    expect(behaviorSet.payload).toMatchObject({
      bindingId: 'binding-telegram-1',
      emojiReactions: 'expressive',
      replyQuoteGroup: 'all',
    });
    expect('replyQuoteDm' in behaviorSet.payload).toBe(false);
    sock.send(
      serializeHookMessage(
        makeProviderBehaviorState({ ...behavior, replyTo: behaviorSet.payload.requestId }),
      ),
    );
    await expect(behaviorWrite).resolves.toMatchObject({ bindingId: 'binding-telegram-1' });

    const groupWrite = manager.setTelegramGroupActivation('binding-telegram-1', '-1002', 'mention');
    await expect
      .poll(() => server.frames.filter((frame) => frame.type === 'provider.behavior.set').length)
      .toBe(2);
    const groupSet = server.frames.filter((frame) => frame.type === 'provider.behavior.set').at(-1);
    if (!groupSet || groupSet.type !== 'provider.behavior.set') throw new Error('unreachable');
    expect(groupSet.payload.groupActivation).toEqual({ chatId: '-1002', value: null });
    sock.send(
      serializeHookMessage(
        makeProviderBehaviorState({ ...behavior, replyTo: groupSet.payload.requestId }),
      ),
    );
    await expect(groupWrite).resolves.toMatchObject({ bindingId: 'binding-telegram-1' });
    expect(behaviorNotified).toHaveLength(3);

    expect(manager.providerBindRevoke('telegram')).toBe(true);
    await expect
      .poll(() => server.frames.some((frame) => frame.type === 'provider.bind.revoke'), {
        timeout: 3000,
      })
      .toBe(true);
    const revoke = server.frames.find((frame) => frame.type === 'provider.bind.revoke');
    if (revoke?.type !== 'provider.bind.revoke') throw new Error('unreachable');
    expect(revoke.payload).toMatchObject({
      provider: 'telegram',
      bindingId: 'binding-telegram-1',
    });
    const closed = once(sock, 'close');
    sock.send(serializeHookMessage(makeProviderBindUpdate({
      ...TELEGRAM_CONFIRMED, replyTo: revoke.payload.requestId, state: 'revoked', reason: 'user-revoked', actions: ['retry'],
    })));
    await closed;
    expect(store.get().telegramEnabled).toBe(false);
    expect(wss.clients.size).toBe(0);
  });

  it('provider prefs 回执 bindingId 不匹配时立即拒绝，旧绑定迟到帧不能串入', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    const notified: unknown[] = [];
    const manager = makeManager(store, {
      prefsTimeoutMs: 60_000,
      notifyProviderPrefs: (view) => notified.push(view),
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    sock.send(serializeHookMessage(makeProviderBindState(TELEGRAM_CONFIRMED)));
    await expect
      .poll(() => manager.snapshot().telegram.binding?.state, { timeout: 3000 })
      .toBe('confirmed');

    const promise = manager.getProviderWorkspacePrefs('telegram');
    const get = await server.waitFor('provider.prefs.get');
    if (get.type !== 'provider.prefs.get') throw new Error('unreachable');
    sock.send(
      serializeHookMessage(
        makeProviderPrefsState({
          provider: 'telegram',
          bindingId: 'binding-from-old-generation',
          scopeId: null,
          replyTo: get.payload.requestId,
          bound: true,
          prefs: [],
        }),
      ),
    );
    await expect(promise).rejects.toBeInstanceOf(HookNotConnectedError);
    expect(notified).toEqual([]);

    sock.send(
      serializeHookMessage(
        makeProviderPrefsState({
          provider: 'telegram',
          bindingId: 'binding-telegram-1',
          scopeId: null,
          replyTo: get.payload.requestId,
          bound: true,
          prefs: [],
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(notified).toEqual([]);
  });

  it('provider prefs 请求期间绑定被替换时，旧绑定回执立即拒绝且不广播', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: false, telegramEnabled: true });
    const notified: unknown[] = [];
    const manager = makeManager(store, {
      prefsTimeoutMs: 60_000,
      notifyProviderPrefs: (view) => notified.push(view),
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server', features: TELEGRAM_FEATURES }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.status, { timeout: 3000 })
      .toBe('connected');
    sock.send(serializeHookMessage(makeProviderBindState(TELEGRAM_CONFIRMED)));
    await expect
      .poll(() => manager.snapshot().telegram.binding?.bindingId, { timeout: 3000 })
      .toBe('binding-telegram-1');

    const promise = manager.getProviderWorkspacePrefs('telegram');
    const rejection = promise.catch((error: unknown) => error);
    const get = await server.waitFor('provider.prefs.get');
    if (get.type !== 'provider.prefs.get') throw new Error('unreachable');

    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'telegram-server-2', features: TELEGRAM_FEATURES }),
      ),
    );
    sock.send(
      serializeHookMessage(
        makeProviderBindState({
          ...TELEGRAM_CONFIRMED,
          bindingId: 'binding-telegram-2',
          principalId: 'telegram-user-2',
          principalName: 'New User',
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().telegram.binding?.bindingId, { timeout: 3000 })
      .toBe('binding-telegram-2');
    expect(await rejection).toBeInstanceOf(HookNotConnectedError);

    sock.send(
      serializeHookMessage(
        makeProviderPrefsState({
          provider: 'telegram',
          bindingId: 'binding-telegram-1',
          scopeId: null,
          replyTo: get.payload.requestId,
          bound: true,
          prefs: [],
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notified).toEqual([]);
  });

  it('sessions 查询只在 session-picker-v1 协商后读取最小化数据源', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, enabled: true });
    const rows = [
      {
        id: 'session-1',
        title: 'Release task',
        workspace: 'xdmaker',
        lastActiveAt: 1_800_000_000_000,
      },
    ];
    let reads = 0;
    const manager = makeManager(store, {
      listRecentSessions: () => {
        reads += 1;
        return rows;
      },
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'old-server', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(
      serializeHookMessage(makeQueryRequest({ queryId: 'sessions-old', kind: 'sessions' })),
    );
    await expect
      .poll(
        () =>
          server.frames.find(
            (frame) => frame.type === 'query.response' && frame.payload.queryId === 'sessions-old',
          ),
        { timeout: 3000 },
      )
      .toMatchObject({ payload: { ok: false } });
    expect(reads).toBe(0);

    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'new-server', features: [HOOK_FEATURE_SESSION_PICKER] }),
      ),
    );
    sock.send(
      serializeHookMessage(makeQueryRequest({ queryId: 'sessions-new', kind: 'sessions' })),
    );
    await expect
      .poll(
        () =>
          server.frames.find(
            (frame) => frame.type === 'query.response' && frame.payload.queryId === 'sessions-new',
          ),
        { timeout: 3000 },
      )
      .toMatchObject({ payload: { ok: true, sessions: rows } });
    expect(reads).toBe(1);
  });
});

const FEISHU_FEATURES = [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_FEISHU];

const FEISHU_CONNECT_URL =
  'https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=cli_a000000000000001&redirect_uri=http%3A%2F%2Flocalhost%3A8794%2Ffeishu%2Foauth%2Fcallback&state=state-1';

const FEISHU_PENDING: ProviderBindStatusPayload = {
  provider: 'feishu',
  replyTo: null,
  state: 'pending',
  attemptId: 'attempt-feishu-1',
  bindingId: null,
  principalId: null,
  principalName: null,
  scopeId: 'cli_a000000000000001',
  scopeName: 'Cindy',
  connectUrl: FEISHU_CONNECT_URL,
  bindCode: '7KQ4-M2XD',
  expiresAt: Date.now() + 60_000,
  reason: null,
  remediationUrl: null,
  actions: ['open_connect_url', 'copy_connect_url', 'copy_bind_code', 'cancel'],
};

const FEISHU_CONFIRMED: ProviderBindStatusPayload = {
  ...FEISHU_PENDING,
  state: 'confirmed',
  attemptId: null,
  bindingId: 'binding-feishu-1',
  principalId: 'ou_user',
  principalName: 'Cindy User',
  connectUrl: null,
  bindCode: null,
  expiresAt: null,
  actions: ['revoke', 'open_provider'],
};

function stubDispatcher(): NonNullable<HookControlManagerDeps['dispatcher']> {
  return {
    handleDispatch: vi.fn(),
    createSession: vi.fn(),
    onConnected: vi.fn(),
    onDisconnected: vi.fn(),
    onMessageOpResult: vi.fn(),
    setEmojiReactionsMode: vi.fn(),
    settleAckReactions: vi.fn(),
    cancel: vi.fn(),
    handleSessionArchive: vi.fn(),
    handleInteractionDecision: vi.fn(),
    handleTurnDelivery: vi.fn(),
    handleXMediaResult: vi.fn(),
    activateAccount: vi.fn(),
    deactivateAccount: vi.fn(async () => undefined),
    dispose: vi.fn(),
  } as NonNullable<HookControlManagerDeps['dispatcher']>;
}

function feishuLaneHarness(
  overrides: Partial<HookControlManagerDeps> = {},
  storeInit: Partial<SlackHookConfigState> = {},
) {
  const transports: HookTransportOpts[] = [];
  const sent: HookMessage[] = [];
  const dispose = vi.fn();
  const store = memoryStore({ url: 'wss://slack-hook.example.test', enabled: false, ...storeInit });
  const manager = makeManager(
    store,
    {
      getFeishuUrl: () => 'ws://127.0.0.1:8794',
      createTransport: (opts) => {
        transports.push(opts);
        return {
          send: (message) => {
            sent.push(message);
            return true;
          },
          dispose,
        };
      },
      ...overrides,
    },
  );
  cleanups.push(() => manager.dispose());
  return { manager, transports, sent, dispose, store };
}

describe('官方 IM 解绑与连接释放', () => {
  it.each(['none', 'none-at-startup', 'superseded'] as const)('服务端确认绑定已不存在（%s）时释放连接', (state) => {
    const { manager, transports, dispose } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu', features: FEISHU_FEATURES });
    opts.onStatus('connected', null);
    if (state !== 'none-at-startup') opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    if (state !== 'superseded') {
      opts.onWelcome?.({ serverName: 'feishu', features: FEISHU_FEATURES });
      opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, state: 'none', bindingId: null, principalId: null, principalName: null, actions: [] }), () => true);
    } else {
      opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, state, reason: 'superseded', actions: ['retry'] }), () => true);
    }
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(manager.snapshot().feishu.enabled).toBe(false);
    manager.sync();
    expect(transports).toHaveLength(1);
  });

  it.each(['telegram', 'x', 'feishu'] as const)('%s 解绑确认后释放连接，重新开启才建连，旧连接回调不能污染新关联', (provider) => {
    const store = memoryStore({ url: 'wss://slack.test', enabled: false, telegramEnabled: true, xEnabled: true, feishuEnabled: true });
    const connections: Array<{ opts: HookTransportOpts; dispose: ReturnType<typeof vi.fn>; frames: HookMessage[] }> = [];
    const manager = makeManager(store, {
      getTelegramUrl: () => 'wss://telegram.test', getXUrl: () => 'wss://x.test', getFeishuUrl: () => 'wss://feishu.test',
      createTransport: (opts) => {
        const frames: HookMessage[] = [];
        const dispose = vi.fn();
        connections.push({ opts, dispose, frames });
        return { send: (message) => { frames.push(message); return true; }, dispose };
      },
    });
    cleanups.push(() => manager.dispose());
    manager.sync();
    const current = connections.find(({ opts }) => opts.url === `wss://${provider}.test`)!;
    const features = [...(current.opts.buildHello().features ?? []).filter((feature) => feature !== HOOK_FEATURE_FEISHU_STORE_MULTI_BIND && feature !== HOOK_FEATURE_FEISHU_MULTI_APP), `provider:${provider}`];
    const confirmed = { ...FEISHU_CONFIRMED, provider };
    current.opts.onWelcome?.({ serverName: provider, features });
    current.opts.onStatus('connected', null);
    current.opts.onMessage(makeProviderBindState(confirmed), () => true);
    expect(manager.providerBindRevoke(provider)).toBe(true);
    expect(current.dispose).not.toHaveBeenCalled();
    const revoke = current.frames.findLast((frame) => frame.type === 'provider.bind.revoke');
    if (revoke?.type !== 'provider.bind.revoke') throw new Error('revoke missing');
    current.opts.onMessage(makeProviderBindUpdate({ ...confirmed, replyTo: revoke.payload.requestId, state: 'revoked', reason: 'user-revoked', actions: ['retry'] }), () => true);
    expect(current.dispose).toHaveBeenCalledTimes(1);
    expect(manager.snapshot()[provider]).toMatchObject({ enabled: false, status: 'disabled', binding: { state: 'revoked' } });
    expect(store.get()[`${provider}BindingCache`]).toBeNull();
    expect(store.get()[`${provider}Enabled`]).toBe(false);
    expect(connections.filter((connection) => connection !== current).every(({ dispose }) => dispose.mock.calls.length === 0)).toBe(true);
    manager.sync();
    expect(connections.filter(({ opts }) => opts.url === current.opts.url)).toHaveLength(1);

    manager.setProviderEnabled(provider, true);
    const next = connections.at(-1)!;
    expect(connections.filter(({ opts }) => opts.url === current.opts.url)).toHaveLength(2);
    next.opts.onWelcome?.({ serverName: provider, features });
    next.opts.onStatus('connected', null);
    next.opts.onMessage(makeProviderBindState({ ...confirmed, state: 'none', bindingId: null, principalId: null, principalName: null, actions: [] }), () => true);
    const start = next.frames.find((frame) => frame.type === 'provider.bind.start');
    if (start?.type !== 'provider.bind.start') throw new Error('new bind missing');
    next.opts.onMessage(makeProviderBindUpdate({ ...confirmed, replyTo: start.payload.requestId }), () => true);
    current.opts.onMessage(makeProviderBindUpdate({ ...confirmed, state: 'revoked', reason: 'user-revoked', actions: ['retry'] }), () => true);
    current.opts.onStatus('connecting', null);
    expect(manager.snapshot()[provider]).toMatchObject({ enabled: true, status: 'connected', binding: { state: 'confirmed' } });
    expect(next.dispose).not.toHaveBeenCalled();
  });

});

describe('官方飞书 / Lark provider lane', () => {
  it.each(['disconnect', 'unlink'] as const)('selects this linked computer after acknowledgment, cancelling on %s', async (cancel) => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: FEISHU_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    await expect(manager.providerBindSelect('feishu')).rejects.toThrow();
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, actions: ['revoke', 'select_device'] }), () => true);
    const selecting = manager.providerBindSelect('feishu');
    const request = sent.findLast((frame) => frame.type === 'provider.bind.select');
    if (request?.type !== 'provider.bind.select') throw new Error('selection request missing');
    const settled = vi.fn();
    void selecting.then(settled);
    opts.onMessage(makeProviderBindSelection({ ...request.payload, provider: 'x', ok: true }), () => true);
    opts.onMessage(makeProviderBindSelection({ ...request.payload, bindingId: 'other-device', ok: true }), () => true);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    opts.onMessage(makeProviderBindSelection({ ...request.payload, ok: true }), () => true);
    await selecting;
    expect(manager.snapshot().feishu.binding?.bindingId).toBe(FEISHU_CONFIRMED.bindingId);
    const disconnected = manager.providerBindSelect('feishu');
    const failure = expect(disconnected).rejects.toThrow();
    if (cancel === 'disconnect') opts.onStatus('connecting', null);
    else {
      expect(manager.providerBindRevoke('feishu')).toBe(true);
      expect(manager.snapshot().feishu.binding?.actions).not.toContain('select_device');
      await expect(manager.providerBindSelect('feishu')).rejects.toThrow();
      const late = sent.findLast((frame) => frame.type === 'provider.bind.select')!;
      if (late.type !== 'provider.bind.select') throw new Error('selection missing');
      opts.onMessage(makeProviderBindSelection({ ...late.payload, ok: true }), () => true);
    }
    await failure;
  });

  it('hides a cached selection action until this connection supplies its binding snapshot', async () => {
    const { manager, transports } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: FEISHU_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, actions: ['revoke', 'select_device'] }), () => true);
    expect(manager.snapshot().feishu.binding?.actions).toContain('select_device');
    opts.onStatus('connecting', null);
    opts.onWelcome?.({ serverName: 'feishu-hook', features: FEISHU_FEATURES });
    opts.onStatus('connected', null);
    expect(manager.snapshot().feishu.binding?.actions).not.toContain('select_device');
    await expect(manager.providerBindSelect('feishu')).rejects.toThrow();
    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    expect(manager.snapshot().feishu.binding?.actions).not.toContain('select_device');
  });

  it('hello 声明基础能力与电脑排版; 服务端未宣告 provider:feishu 时显示不可用并拒收派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = feishuLaneHarness({ dispatcher }, { feishuEnabled: true });
    manager.sync();
    const opts = transports[0];
    if (opts === undefined) throw new Error('Feishu transport was not created');
    expect(opts.url).toBe('ws://127.0.0.1:8794');
    expect(opts.buildHello().features).toEqual([
      ...FEISHU_FEATURES,
      'attachment-upload-v1',
      HOOK_FEATURE_FEISHU_STORE_MULTI_BIND,
      HOOK_FEATURE_FEISHU_MULTI_APP,
      HOOK_FEATURE_FEISHU_GROUP_SETTINGS,
      HOOK_FEATURE_FEISHU_GROUP_VALIDATION,
      HOOK_FEATURE_MESSAGE_OPS,
      'feishu-progress-ops-v1',
      'feishu-final-ops-v1',
      'feishu-cards-v1',
      'im-outbound-v1',
      'feishu-bound-card-v1',
      HOOK_FEATURE_IM_QUESTIONS,
      HOOK_FEATURE_IM_OUTBOUND,
      HOOK_FEATURE_IM_OUTBOUND_V2,
    ]);
    expect((opts.buildHello().features ?? []).some((feature) => feature.startsWith('telegram-'))).toBe(false);

    expect(opts.buildHello().statusReactions).toBeUndefined();

    const dispatch = makeTaskDispatch({
      requestId: 'feishu-task-1',
      externalKey: 'feishu:topic:cli_a000000000000001:oc_chat:om_root:ou_user:g0',
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'feishu' },
    });
    opts.onWelcome?.({
      serverName: 'feishu-hook',
      features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS],
    });
    opts.onStatus('connected', null);
    expect(manager.snapshot().feishu).toMatchObject({
      enabled: true,
      status: 'connected',
      available: false,
      capabilityPending: false,
    });
    const replies: HookMessage[] = [];
    opts.onMessage(dispatch, (message) => {
      replies.push(message);
      return true;
    });
    expect(replies).toEqual([
      expect.objectContaining({
        type: 'task.ack',
        payload: expect.objectContaining({ requestId: 'feishu-task-1', result: 'rejected', reason: 'invalid' }),
      }),
    ]);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();

    opts.onWelcome?.({ serverName: 'feishu-hook', features: FEISHU_FEATURES });
    expect(manager.snapshot().feishu.available).toBe(true);
    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    opts.onMessage(dispatch, () => true);
    expect(dispatcher.handleDispatch).toHaveBeenCalledWith(
      expect.stringMatching(/:feishu$/),
      dispatch.payload,
      expect.any(Function),
      undefined, undefined,
    );
  });

  it('冷启动沿用缓存的绑定时, 等这条连接上服务端的绑定快照到了才接派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = feishuLaneHarness(
      { dispatcher },
      {
        feishuEnabled: true,
        feishuBindingCache: {
          bindingId: 'binding-feishu-1',
          principalId: 'ou_user',
          principalName: 'Cindy User',
          scopeId: 'cli_a000000000000001',
          scopeName: 'Cindy',
        },
      },
    );
    manager.sync();
    const opts = transports[0];
    if (opts === undefined) throw new Error('Feishu transport was not created');
    expect(manager.snapshot().feishu.binding?.state).toBe('confirmed');
    opts.onWelcome?.({ serverName: 'feishu-hook', features: FEISHU_FEATURES });
    opts.onStatus('connected', null);

    const dispatch = makeTaskDispatch({
      requestId: 'feishu-early',
      externalKey: 'feishu:dm:cli_a000000000000001:ou_user:g1',
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'feishu' },
    });
    const replies: HookMessage[] = [];
    opts.onMessage(dispatch, (message) => {
      replies.push(message);
      return true;
    });
    expect(replies).toEqual([
      expect.objectContaining({ type: 'task.ack', payload: expect.objectContaining({ result: 'rejected' }) }),
    ]);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();

    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    opts.onMessage(dispatch, () => true);
    expect(dispatcher.handleDispatch).toHaveBeenCalledOnce();
  });

  it('任何绑定状态下「打开飞书机器人」都只认飞书 / Lark AppLink, 不合规时连按钮一起去掉', () => {
    const { manager, transports } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync();
    const opts = transports[0];
    if (opts === undefined) throw new Error('Feishu transport was not created');
    opts.onWelcome?.({ serverName: 'feishu-hook', features: FEISHU_FEATURES });
    opts.onStatus('connected', null);

    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, remediationUrl: 'https://bot.example.com/cindy' }), () => true);
    expect(manager.snapshot().feishu.binding).toMatchObject({ remediationUrl: null, actions: ['revoke'] });

    const otherApp = 'https://applink.feishu.cn/client/bot/open?appId=cli_a000000000000003';
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, remediationUrl: otherApp }), () => true);
    expect(manager.snapshot().feishu.binding).toMatchObject({ remediationUrl: null, actions: ['revoke'] });

    const appLink = `https://applink.feishu.cn/client/bot/open?appId=${FEISHU_CONFIRMED.scopeId}`;
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, remediationUrl: appLink }), () => true);
    expect(manager.snapshot().feishu.binding).toMatchObject({
      remediationUrl: appLink,
      actions: ['revoke', 'open_provider'],
    });
  });

  it('只回答本机已确认绑定的查询, 且不交出任务列表: 飞书服务多组织共用', async () => {
    const listRecentSessions = vi.fn(() => [
      { id: 'session-1', title: 'Release task', workspace: 'xdmaker', lastActiveAt: 1_800_000_000_000 },
    ]);
    const { manager, transports } = feishuLaneHarness({ listRecentSessions }, { feishuEnabled: true });
    manager.sync();
    const opts = transports[0];
    if (opts === undefined) throw new Error('Feishu transport was not created');
    opts.onWelcome?.({ serverName: 'feishu-hook', features: [...FEISHU_FEATURES, HOOK_FEATURE_SESSION_PICKER] });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    const ask = async (
      queryId: string,
      kind: 'workspaces' | 'sessions',
      recipient?: { scopeId: string; principalId: string },
    ): Promise<HookMessage> => {
      const replies: HookMessage[] = [];
      opts.onMessage(makeQueryRequest({ queryId, kind, ...(recipient ? { recipient } : {}) }), (message) => {
        replies.push(message);
        return true;
      });
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      return replies[0]!;
    };
    const mine = { scopeId: 'cli_a000000000000001', principalId: 'ou_user' };

    expect(await ask('q-none', 'workspaces')).toMatchObject({ payload: { ok: false } });
    expect(await ask('q-other-app', 'workspaces', { ...mine, scopeId: 'cli_a000000000000003' })).toMatchObject({
      payload: { ok: false },
    });
    expect(await ask('q-other-user', 'workspaces', { ...mine, principalId: 'ou_someone_else' })).toMatchObject({
      payload: { ok: false },
    });
    expect(await ask('q-mine', 'workspaces', mine)).toMatchObject({ payload: { ok: true } });
    expect(await ask('q-sessions', 'sessions', mine)).toMatchObject({ payload: { ok: false } });
    expect(listRecentSessions).not.toHaveBeenCalled();
  });

  it('只接本机已确认绑定的飞书应用与账号的派发; 解绑后忽略旧连接的重投', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = feishuLaneHarness({ dispatcher }, { feishuEnabled: true });
    manager.sync();
    const opts = transports[0];
    if (opts === undefined) throw new Error('Feishu transport was not created');
    opts.onWelcome?.({ serverName: 'feishu-hook', features: FEISHU_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);

    const ackOf = (externalKey: string): HookMessage[] => {
      const replies: HookMessage[] = [];
      opts.onMessage(
        makeTaskDispatch({
          requestId: `task-${externalKey}`,
          externalKey,
          workspace: 'chat',
          prompt: 'hello',
          source: { im: 'feishu' },
        }),
        (message) => {
          replies.push(message);
          return true;
        },
      );
      return replies;
    };
    const rejected = (externalKey: string) => [
      expect.objectContaining({
        type: 'task.ack',
        payload: expect.objectContaining({ requestId: `task-${externalKey}`, result: 'rejected', reason: 'invalid' }),
      }),
    ];

    for (const externalKey of [
      'feishu:dm:cli_a000000000000003:ou_user:g0',
      'feishu:topic:cli_a000000000000003:oc_chat:om_root:ou_user:g0',
      'feishu:dm:cli_a000000000000001:ou_someone_else:g0',
      'feishu:topic:cli_a000000000000001:oc_chat:om_root:ou_someone_else:g0',
      'feishu:dm:cli_a000000000000001:ou_user',
      'feishu:group:cli_a000000000000001:oc_chat:ou_user:g0',
    ]) {
      expect(ackOf(externalKey), externalKey).toEqual(rejected(externalKey));
    }
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();

    expect(ackOf('feishu:dm:cli_a000000000000001:ou_user:g2')).toEqual([]);
    expect(ackOf('feishu:topic:cli_a000000000000001:oc_chat:om_root:ou_user:g0')).toEqual([]);
    expect(dispatcher.handleDispatch).toHaveBeenCalledTimes(2);

    opts.onMessage(
      makeProviderBindUpdate({
        ...FEISHU_CONFIRMED,
        state: 'revoked',
        reason: 'user-revoked',
        actions: ['retry'],
      }),
      () => true,
    );
    expect(ackOf('feishu:dm:cli_a000000000000001:ou_user:g2')).toEqual([]);
    expect(dispatcher.handleDispatch).toHaveBeenCalledTimes(2);
  });

  it('同一公用飞书应用中已绑定的 A/B 私聊分别派发，解绑 B 不影响 A', () => {
    const actors = ['a', 'b'].map((id) => {
      const dispatcher = stubDispatcher();
      const { manager, transports } = feishuLaneHarness({
        dispatcher,
        getAccountFingerprint: () => `account-${id}`,
        deviceInfo: () => ({ deviceId: `device-${id}`, deviceName: `Device ${id}` }),
      }, { feishuEnabled: true });
      manager.sync();
      const transport = transports[0]!;
      transport.onWelcome?.({ serverName: 'feishu-hook', features: FEISHU_FEATURES });
      transport.onStatus('connected', null);
      const binding = {
        ...FEISHU_CONFIRMED,
        bindingId: `binding-${id}`,
        principalId: `ou_${id}`,
      };
      transport.onMessage(makeProviderBindState(binding), () => true);
      return { id, dispatcher, manager, transport, binding };
    });
    const [a, b] = actors;
    const deliver = (actor: typeof a, principalId: string, requestId: string): HookMessage[] => {
      const replies: HookMessage[] = [];
      actor.transport.onMessage(makeTaskDispatch({
        requestId,
        externalKey: `feishu:dm:cli_a000000000000001:${principalId}:g0`,
        workspace: 'chat',
        prompt: requestId,
        source: { im: 'feishu' },
      }), (reply) => { replies.push(reply); return true; });
      return replies;
    };

    for (const actor of actors) {
      expect(deliver(actor, actor.binding.principalId, `own-${actor.id}`)).toEqual([]);
      expect(actor.dispatcher.handleDispatch).toHaveBeenCalledWith(
        expect.stringContaining(`account-${actor.id}:feishu`),
        expect.objectContaining({
          requestId: `own-${actor.id}`,
          externalKey: `feishu:dm:cli_a000000000000001:ou_${actor.id}:g0`,
        }),
        expect.any(Function),
        undefined, undefined,
      );
    }
    for (const [recipient, sender] of [[a, b], [b, a]]) {
      const requestId = `cross-${sender.id}-to-${recipient.id}`;
      expect(deliver(recipient, sender.binding.principalId, requestId)).toEqual([
        expect.objectContaining({
          type: 'task.ack',
          payload: expect.objectContaining({ requestId, result: 'rejected', reason: 'invalid' }),
        }),
      ]);
      expect(recipient.dispatcher.handleDispatch).toHaveBeenCalledTimes(1);
    }

    b.transport.onMessage(makeProviderBindUpdate({
      ...b.binding,
      state: 'revoked',
      reason: 'user-revoked',
      actions: ['retry'],
    }), () => true);
    expect(deliver(b, b.binding.principalId, 'revoked-b')).toEqual([]);
    expect(b.dispatcher.handleDispatch).toHaveBeenCalledTimes(1);
    expect(deliver(a, a.binding.principalId, 'still-active-a')).toEqual([]);
    expect(a.dispatcher.handleDispatch).toHaveBeenCalledTimes(2);
    expect(a.manager.snapshot().feishu.binding?.bindingId).toBe(a.binding.bindingId);
  });

  it.each([
    [
      'Feishu authorize page',
      FEISHU_CONNECT_URL,
      { state: 'pending', bindCode: '7KQ4-M2XD', connectUrl: FEISHU_CONNECT_URL, reason: null },
      [FEISHU_CONNECT_URL],
    ],
    [
      'another app on the allowed host',
      FEISHU_CONNECT_URL.replace('client_id=cli_a000000000000001', 'client_id=cli_a000000000000003'),
      { state: 'failed', bindCode: null, connectUrl: null, reason: 'invalid-connect-url' },
      [],
    ],
    [
      'lookalike host',
      FEISHU_CONNECT_URL.replace('accounts.feishu.cn', 'accounts.feishu.cn.evil.example'),
      { state: 'failed', bindCode: null, connectUrl: null, reason: 'invalid-connect-url' },
      [],
    ],
  ] as const)(
    '本机发起的绑定(%s): 关联码只随校验通过的链接进入快照, 并只自动打开那一次',
    async (_label, connectUrl, expectedBinding, expectedOpened) => {
      const opened: string[] = [];
      const { manager, transports, sent } = feishuLaneHarness({
        openFeishuUrl: (url) => {
          opened.push(url);
        },
      });
      manager.setProviderEnabled('feishu', true);
      const opts = transports[0];
      if (opts === undefined) throw new Error('Feishu transport was not created');
      opts.onWelcome?.({ serverName: 'feishu-hook', features: FEISHU_FEATURES });
      opts.onStatus('connected', null);
      opts.onMessage(
        makeProviderBindState({
          ...FEISHU_PENDING,
          state: 'none',
          attemptId: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          bindCode: null,
          expiresAt: null,
          actions: [],
        }),
        () => true,
      );
      const start = sent.find((message) => message.type === 'provider.bind.start');
      if (start?.type !== 'provider.bind.start') throw new Error('bind start was not sent');
      expect(start.payload.provider).toBe('feishu');

      opts.onMessage(
        makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, connectUrl }),
        () => true,
      );
      expect(manager.snapshot().feishu.binding).toMatchObject({ provider: 'feishu', ...expectedBinding });
      await expect.poll(() => opened).toEqual(expectedOpened);
    },
  );

  it('未配置端点时不建连; 离线缓存的绑定只给解绑(打开机器人的链接要等服务端快照)', () => {
    const createTransport = vi.fn(() => {
      throw new Error('transport must not be created without a Feishu endpoint');
    }) as unknown as HookControlManagerDeps['createTransport'];
    const manager = makeManager(
      memoryStore({
        url: 'wss://slack-hook.example.test',
        enabled: false,
        feishuBindingCache: {
          bindingId: 'binding-feishu-1',
          principalId: 'ou_user',
          principalName: 'Cindy User',
          scopeId: 'cli_a000000000000001',
          scopeName: 'Cindy',
        },
      }),
      { createTransport },
    );
    cleanups.push(() => manager.dispose());
    expect(manager.snapshot().feishu.binding).toMatchObject({
      provider: 'feishu',
      state: 'confirmed',
      bindCode: null,
      remediationUrl: null,
      actions: ['revoke'],
    });

    manager.setProviderEnabled('feishu', true);
    expect(manager.snapshot().feishu).toMatchObject({
      enabled: true,
      url: '',
      status: 'error',
      available: false,
      lastError: 'Feishu service endpoint is not configured',
    });
    expect(createTransport).not.toHaveBeenCalled();
  });
});

const DISCORD_FEATURES = [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_DISCORD];
const DISCORD_APP_ID = '100000000000000001';
const DISCORD_USER_ID = '200000000000000002';
const DISCORD_CONNECT_URL = `https://discord.com/oauth2/authorize?client_id=${DISCORD_APP_ID}`;

const DISCORD_PENDING: ProviderBindStatusPayload = {
  provider: 'discord',
  replyTo: null,
  state: 'pending',
  attemptId: 'attempt-discord-1',
  bindingId: null,
  principalId: null,
  principalName: null,
  scopeId: DISCORD_APP_ID,
  scopeName: null,
  connectUrl: DISCORD_CONNECT_URL,
  bindCode: 'K7Q4-M2XD',
  expiresAt: Date.now() + 60_000,
  reason: null,
  remediationUrl: null,
  actions: ['copy_bind_code', 'open_connect_url', 'copy_connect_url', 'cancel'],
};

const DISCORD_CONFIRMED: ProviderBindStatusPayload = {
  ...DISCORD_PENDING,
  state: 'confirmed',
  attemptId: null,
  bindingId: 'binding-discord-1',
  principalId: DISCORD_USER_ID,
  principalName: 'cindy_user',
  connectUrl: null,
  bindCode: null,
  expiresAt: null,
  actions: ['revoke', 'open_provider', 'add_to_group'],
};

function discordLaneHarness(
  overrides: Partial<HookControlManagerDeps> = {},
  storeInit: Partial<SlackHookConfigState> = {},
) {
  const transports: HookTransportOpts[] = [];
  const sent: HookMessage[] = [];
  const opened: string[] = [];
  const store = memoryStore({ url: 'wss://slack-hook.example.test', enabled: false, ...storeInit });
  const manager = makeManager(store, {
    getDiscordUrl: () => 'wss://telegram-hook.example.test/discord',
    openDiscordUrl: (url) => {
      opened.push(url);
    },
    createTransport: (opts) => {
      transports.push(opts);
      return {
        send: (message) => {
          sent.push(message);
          return true;
        },
        dispose: vi.fn(),
      };
    },
    ...overrides,
  });
  cleanups.push(() => manager.dispose());
  return { manager, transports, sent, opened, store };
}

describe('官方 Discord provider lane', () => {
  it('网络断开与主动停用分开通知 dispatcher', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = discordLaneHarness({ dispatcher }, { enabled: true, discordEnabled: true });
    manager.sync();
    expect(transports).toHaveLength(2);
    vi.mocked(dispatcher.onDisconnected).mockClear();
    for (const opts of transports) opts.onStatus('connecting', null);
    expect(vi.mocked(dispatcher.onDisconnected).mock.calls.map(([, retired]) => retired)).toEqual([undefined, undefined]);
    vi.mocked(dispatcher.onDisconnected).mockClear();
    manager.setProviderEnabled('slack', false);
    manager.setProviderEnabled('discord', false);
    expect(vi.mocked(dispatcher.onDisconnected).mock.calls.map(([, retired]) => retired)).toEqual([true, true]);
  });

  it.each(['connecting', 'error', 'standby'] as const)('失租后的 %s 只清理连接，不推进绑定', (status) => {
    let admitted = true;
    const dispatcher = stubDispatcher();
    const notifyStatus = vi.fn();
    const { manager, transports, sent } = discordLaneHarness({
      dispatcher, notifyStatus, explicitDiscordBinding: true, hasRuntimeAdmission: () => admitted,
    }, { discordEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'discord-hook', features: DISCORD_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState(DISCORD_PENDING), () => true);
    const before = manager.snapshot().discord.binding;
    expect(before?.state).toBe('pending');
    vi.mocked(dispatcher.onDisconnected).mockClear();
    notifyStatus.mockClear();
    const sentBefore = sent.length;

    admitted = false;
    opts.onStatus(status, null);
    opts.onStatus('connected', null);

    expect(manager.snapshot().discord.status).not.toBe('connected');
    expect(manager.snapshot().discord.binding).toEqual(before);
    expect(notifyStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      discord: expect.objectContaining({ status, binding: before }),
    }));
    expect(dispatcher.onDisconnected).toHaveBeenCalledOnce();
    expect(dispatcher.onConnected).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(sentBefore);
  });

  it.each(['pending', 'awaiting_confirmation'] as const)('官方 Discord 绑定 %s 在租约恢复后继续处理过期', (state) => {
    vi.useFakeTimers();
    try {
      let admitted = true;
      const { manager, transports } = discordLaneHarness({
        explicitDiscordBinding: true, hasRuntimeAdmission: () => admitted,
      }, { discordEnabled: true });
      manager.sync();
      const opts = transports[0]!;
      opts.onWelcome?.({ serverName: 'discord-hook', features: DISCORD_FEATURES });
      opts.onStatus('connected', null);
      opts.onMessage(makeProviderBindState({ ...DISCORD_PENDING, state, expiresAt: Date.now() + 100 }), () => true);
      expect(manager.snapshot().discord.binding?.state).toBe(state);

      admitted = false;
      vi.advanceTimersByTime(100);

      expect(manager.snapshot().discord.binding).toMatchObject({ state, connectUrl: DISCORD_CONNECT_URL });

      admitted = true;
      vi.runOnlyPendingTimers();
      expect(manager.snapshot().discord.binding).toMatchObject({
        state: 'expired', connectUrl: null, bindCode: null, expiresAt: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('hello 声明 Discord 基础能力、分块上传和主动外发; 服务端未宣告 provider:discord 时显示不可用并拒收派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = discordLaneHarness({ dispatcher }, { discordEnabled: true });
    manager.sync();
    const opts = transports[0];
    if (opts === undefined) throw new Error('Discord transport was not created');
    expect(opts.url).toBe('wss://telegram-hook.example.test/discord');
    expect(opts.buildHello().features).toEqual([
      ...DISCORD_FEATURES,
      'attachment-upload-v1',
      'discord-upload-25m-v1',
      HOOK_FEATURE_IM_OUTBOUND,
      HOOK_FEATURE_IM_OUTBOUND_V2,
    ]);
    expect(opts.buildHello().statusReactions).toBeUndefined();

    const dispatch = makeTaskDispatch({
      requestId: 'discord-task-1',
      externalKey: `discord:dm:${DISCORD_APP_ID}:${DISCORD_USER_ID}:g0`,
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'discord' },
    });
    opts.onWelcome?.({ serverName: 'telegram-hook', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS] });
    opts.onStatus('connected', null);
    expect(manager.snapshot().discord).toMatchObject({ enabled: true, status: 'connected', available: false });
    const replies: HookMessage[] = [];
    opts.onMessage(dispatch, (message) => {
      replies.push(message);
      return true;
    });
    expect(replies).toEqual([
      expect.objectContaining({ type: 'task.ack', payload: expect.objectContaining({ result: 'rejected', reason: 'invalid' }) }),
    ]);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();
  });

  it.each([
    [
      'canonical add-app link',
      DISCORD_CONNECT_URL,
      { state: 'pending', bindCode: 'K7Q4-M2XD', connectUrl: DISCORD_CONNECT_URL },
    ],
    [
      'link for another application',
      DISCORD_CONNECT_URL.replace(DISCORD_APP_ID, '100000000000000009'),
      { state: 'failed', bindCode: null, connectUrl: null, reason: 'invalid-connect-url' },
    ],
    [
      'link with a smuggled parameter',
      `${DISCORD_CONNECT_URL}&redirect_uri=https%3A%2F%2Fevil.example`,
      { state: 'failed', bindCode: null, connectUrl: null, reason: 'invalid-connect-url' },
    ],
  ] as const)('开关即关联(%s): 关联码只随校验通过的链接进入快照, 且不自动打开浏览器', async (_label, connectUrl, expectedBinding) => {
    const { manager, transports, sent, opened } = discordLaneHarness();
    manager.setProviderEnabled('discord', true);
    const opts = transports[0];
    if (opts === undefined) throw new Error('Discord transport was not created');
    opts.onWelcome?.({ serverName: 'telegram-hook', features: DISCORD_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(
      makeProviderBindState({ ...DISCORD_PENDING, state: 'none', attemptId: null, connectUrl: null, bindCode: null, expiresAt: null, actions: [] }),
      () => true,
    );
    const start = sent.find((message) => message.type === 'provider.bind.start');
    if (start?.type !== 'provider.bind.start') throw new Error('bind start was not sent');
    expect(start.payload.provider).toBe('discord');

    opts.onMessage(makeProviderBindUpdate({ ...DISCORD_PENDING, replyTo: start.payload.requestId, connectUrl }), () => true);
    expect(manager.snapshot().discord.binding).toMatchObject({ provider: 'discord', ...expectedBinding });
    await Promise.resolve();
    expect(opened).toEqual([]);
    const openedByClick = await manager.openProviderAction('discord', 'connect');
    expect(openedByClick).toBe(expectedBinding.state === 'pending');
    expect(opened).toEqual(expectedBinding.state === 'pending' ? [DISCORD_CONNECT_URL] : []);
  });

  it('已关联: 打开机器人 / 添加到服务器的链接由应用 id 生成, 只接本机绑定的应用与用户的派发', async () => {
    const dispatcher = stubDispatcher();
    const { manager, transports, opened, store } = discordLaneHarness({ dispatcher }, { discordEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'telegram-hook', features: DISCORD_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...DISCORD_CONFIRMED, remediationUrl: 'https://evil.example/' }), () => true);
    expect(manager.snapshot().discord.binding).toMatchObject({
      state: 'confirmed',
      principalName: 'cindy_user',
      remediationUrl: null,
      actions: ['revoke', 'open_provider', 'add_to_group'],
    });
    expect(store.get().discordBindingCache).toEqual({
      bindingId: 'binding-discord-1',
      principalId: DISCORD_USER_ID,
      principalName: 'cindy_user',
      scopeId: DISCORD_APP_ID,
      scopeName: null,
    });

    await manager.openProviderAction('discord', 'provider');
    await manager.openProviderAction('discord', 'add-to-group');
    expect(opened).toEqual([
      `https://discord.com/users/${DISCORD_APP_ID}`,
      `https://discord.com/oauth2/authorize?client_id=${DISCORD_APP_ID}&scope=bot+applications.commands&permissions=274878024768&integration_type=0`,
    ]);

    const replies: HookMessage[] = [];
    const reply = (message: HookMessage) => {
      replies.push(message);
      return true;
    };
    for (const externalKey of [
      `discord:dm:${DISCORD_APP_ID}:300000000000000003:g0`,
      `discord:ch:100000000000000009:400000000000000004:${DISCORD_USER_ID}:g0`,
      `discord:dm:${DISCORD_APP_ID}:${DISCORD_USER_ID}`,
    ]) {
      opts.onMessage(makeTaskDispatch({ requestId: `reject-${externalKey}`, externalKey, workspace: 'chat', prompt: 'x', source: { im: 'discord' } }), reply);
    }
    expect(replies).toHaveLength(3);
    expect(replies.every((message) => message.type === 'task.ack' && message.payload.result === 'rejected')).toBe(true);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();

    const accepted = makeTaskDispatch({
      requestId: 'discord-channel-task',
      externalKey: `discord:ch:${DISCORD_APP_ID}:400000000000000004:${DISCORD_USER_ID}:g2`,
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'discord', channelName: 'general' },
    });
    opts.onMessage(accepted, reply);
    expect(dispatcher.handleDispatch).toHaveBeenCalledWith(expect.stringMatching(/:discord$/), accepted.payload, expect.any(Function), undefined, undefined);
  });

  it('冷启动沿用缓存的绑定时, 等这条连接上服务端的绑定快照到了才接派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = discordLaneHarness({ dispatcher }, {
      discordEnabled: true,
      discordBindingCache: {
        bindingId: 'binding-discord-1',
        principalId: DISCORD_USER_ID,
        principalName: 'cindy_user',
        scopeId: DISCORD_APP_ID,
        scopeName: null,
      },
    });
    expect(manager.snapshot().discord.binding).toMatchObject({
      state: 'confirmed',
      actions: ['revoke', 'open_provider', 'add_to_group'],
    });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'telegram-hook', features: DISCORD_FEATURES });
    opts.onStatus('connected', null);
    const dispatch = makeTaskDispatch({
      requestId: 'discord-early',
      externalKey: `discord:dm:${DISCORD_APP_ID}:${DISCORD_USER_ID}:g1`,
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'discord' },
    });
    const replies: HookMessage[] = [];
    opts.onMessage(dispatch, (message) => {
      replies.push(message);
      return true;
    });
    expect(replies).toEqual([expect.objectContaining({ type: 'task.ack', payload: expect.objectContaining({ result: 'rejected' }) })]);
    opts.onMessage(makeProviderBindState(DISCORD_CONFIRMED), () => true);
    opts.onMessage(dispatch, () => true);
    expect(dispatcher.handleDispatch).toHaveBeenCalledTimes(1);
  });
});

const WECOM_FEATURES = [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_WECOM];
const WECOM_BOT_ID = 'aib-bot-1';
const WECOM_USER_ID = 'member-1';

const WECOM_PENDING: ProviderBindStatusPayload = {
  provider: 'wecom',
  replyTo: null,
  state: 'pending',
  attemptId: 'attempt-wecom-1',
  bindingId: null,
  principalId: null,
  principalName: null,
  scopeId: WECOM_BOT_ID,
  scopeName: 'Org Bot',
  connectUrl: null,
  bindCode: 'K7Q4-M2XD',
  expiresAt: Date.now() + 60_000,
  reason: null,
  remediationUrl: null,
  actions: ['copy_bind_code', 'cancel'],
};

const WECOM_CONFIRMED: ProviderBindStatusPayload = {
  ...WECOM_PENDING,
  state: 'confirmed',
  attemptId: null,
  bindingId: 'binding-wecom-1',
  principalId: WECOM_USER_ID,
  principalName: null,
  bindCode: null,
  expiresAt: null,
  actions: ['revoke'],
};

function wecomLaneHarness(
  overrides: Partial<HookControlManagerDeps> = {},
  storeInit: Partial<SlackHookConfigState> = {},
) {
  const transports: HookTransportOpts[] = [];
  const sent: HookMessage[] = [];
  const store = memoryStore({ url: 'wss://slack-hook.example.test', enabled: false, ...storeInit });
  const manager = makeManager(store, {
    getWecomUrl: () => 'wss://feishu-hook.example.test/wecom',
    createTransport: (opts) => {
      transports.push(opts);
      return {
        send: (message) => {
          sent.push(message);
          return true;
        },
        dispose: vi.fn(),
      };
    },
    ...overrides,
  });
  cleanups.push(() => manager.dispose());
  return { manager, transports, sent, store };
}

describe('官方企业微信(组织) provider lane', () => {
  it('清单地址为空时不建连接, 未开启的用户看不到入口所需的状态', () => {
    const createTransport = vi.fn();
    const store = memoryStore({ url: 'wss://slack-hook.example.test', enabled: false });
    const manager = makeManager(store, { createTransport });
    cleanups.push(() => manager.dispose());
    manager.sync();
    expect(manager.snapshot().wecom).toMatchObject({
      enabled: false, url: '', status: 'disabled', available: false, capabilityPending: false, binding: null,
    });
    manager.setProviderEnabled('wecom', true);
    expect(manager.snapshot().wecom).toMatchObject({
      enabled: true, url: '', status: 'error', lastError: 'WeCom service endpoint is not configured',
    });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('hello 声明基础能力和附件分块, 不声明主动外发; 服务端未宣告 provider:wecom 时拒收派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = wecomLaneHarness({ dispatcher }, { wecomEnabled: true });
    manager.sync();
    const opts = transports[0];
    if (opts === undefined) throw new Error('WeCom transport was not created');
    expect(opts.url).toBe('wss://feishu-hook.example.test/wecom');
    expect(opts.buildHello().features).toEqual([...WECOM_FEATURES, 'attachment-upload-v1']);
    opts.onWelcome?.({ serverName: 'feishu-hook', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS] });
    opts.onStatus('connected', null);
    expect(manager.snapshot().wecom).toMatchObject({ enabled: true, status: 'connected', available: false });
    const replies: HookMessage[] = [];
    opts.onMessage(makeTaskDispatch({
      requestId: 'wecom-task-1',
      externalKey: `wecom:dm:${WECOM_BOT_ID}:${WECOM_USER_ID}:g0`,
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'wecom' },
    }), (message) => {
      replies.push(message);
      return true;
    });
    expect(replies).toEqual([
      expect.objectContaining({ type: 'task.ack', payload: expect.objectContaining({ result: 'rejected', reason: 'invalid' }) }),
    ]);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();
  });

  it('开关即关联: 只有关联码的 pending 进入快照, 链接类动作一律剔除', () => {
    const { manager, transports, sent } = wecomLaneHarness();
    manager.setProviderEnabled('wecom', true);
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: WECOM_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(
      makeProviderBindState({ ...WECOM_PENDING, state: 'none', attemptId: null, bindCode: null, expiresAt: null, actions: [] }),
      () => true,
    );
    const start = sent.find((message) => message.type === 'provider.bind.start');
    if (start?.type !== 'provider.bind.start') throw new Error('bind start was not sent');
    expect(start.payload.provider).toBe('wecom');
    opts.onMessage(makeProviderBindUpdate({
      ...WECOM_PENDING,
      replyTo: start.payload.requestId,
      actions: ['copy_bind_code', 'open_connect_url', 'cancel'],
    }), () => true);
    expect(manager.snapshot().wecom.binding).toMatchObject({
      provider: 'wecom', state: 'pending', bindCode: 'K7Q4-M2XD', connectUrl: null, actions: ['copy_bind_code', 'cancel'],
    });
    expect(manager.providerActionUrl('wecom', 'connect')).toBeNull();
  });

  it('个人身份或组织未配置机器人: failed 原样保留 wecom_bot_not_configured 供设置页解释', () => {
    const { manager, transports, sent } = wecomLaneHarness();
    manager.setProviderEnabled('wecom', true);
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: WECOM_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(
      makeProviderBindState({ ...WECOM_PENDING, state: 'none', attemptId: null, scopeId: null, scopeName: null, bindCode: null, expiresAt: null, actions: [] }),
      () => true,
    );
    const start = sent.find((message) => message.type === 'provider.bind.start');
    if (start?.type !== 'provider.bind.start') throw new Error('bind start was not sent');
    opts.onMessage(makeProviderBindUpdate({
      ...WECOM_PENDING,
      replyTo: start.payload.requestId,
      state: 'failed',
      scopeId: null,
      scopeName: null,
      bindCode: null,
      expiresAt: null,
      reason: 'wecom_bot_not_configured',
      actions: ['retry'],
    }), () => true);
    expect(manager.snapshot().wecom.binding).toMatchObject({
      state: 'failed', reason: 'wecom_bot_not_configured', bindCode: null,
    });
  });

  it('已关联: 缓存不要求显示名, 只接本机绑定的机器人与成员的派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports, store } = wecomLaneHarness({ dispatcher }, { wecomEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: WECOM_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({
      ...WECOM_CONFIRMED,
      scopeName: null,
      remediationUrl: 'https://evil.example/',
      actions: ['revoke', 'open_provider'],
    }), () => true);
    expect(manager.snapshot().wecom.binding).toMatchObject({
      state: 'confirmed', remediationUrl: null, actions: ['revoke'],
    });
    expect(store.get().wecomBindingCache).toEqual({
      bindingId: 'binding-wecom-1',
      principalId: WECOM_USER_ID,
      principalName: null,
      scopeId: WECOM_BOT_ID,
      scopeName: null,
    });
    expect(store.get().discordBindingCache).toBeNull();

    const replies: HookMessage[] = [];
    const reply = (message: HookMessage) => {
      replies.push(message);
      return true;
    };
    for (const externalKey of [
      `wecom:dm:${WECOM_BOT_ID}:member-2:g0`,
      `wecom:grp:aib-bot-9:wrchat-1:${WECOM_USER_ID}:g0`,
      `wecom:dm:${WECOM_BOT_ID}:${WECOM_USER_ID}`,
    ]) {
      opts.onMessage(makeTaskDispatch({ requestId: `reject-${externalKey}`, externalKey, workspace: 'chat', prompt: 'x', source: { im: 'wecom' } }), reply);
    }
    opts.onMessage(makeTaskDispatch({
      requestId: 'reject-source',
      externalKey: `wecom:dm:${WECOM_BOT_ID}:${WECOM_USER_ID}:g0`,
      workspace: 'chat',
      prompt: 'x',
      source: { im: 'discord' },
    }), reply);
    expect(replies).toHaveLength(4);
    expect(replies.every((message) => message.type === 'task.ack' && message.payload.result === 'rejected')).toBe(true);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();

    const accepted = makeTaskDispatch({
      requestId: 'wecom-group-task',
      externalKey: `wecom:grp:${WECOM_BOT_ID}:wrchat-1:${WECOM_USER_ID}:g2`,
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'wecom', channelName: 'Eng' },
    });
    opts.onMessage(accepted, reply);
    expect(dispatcher.handleDispatch).toHaveBeenCalledWith(expect.stringMatching(/:wecom$/), accepted.payload, expect.any(Function), undefined, undefined);
  });

  it('Host 显式关联: 连接断开时关联码作废, 不自动重发', () => {
    const { manager, transports, sent } = wecomLaneHarness({ explicitWecomBinding: true }, { wecomEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: WECOM_FEATURES });
    opts.onStatus('connected', null);
    expect(sent.some((message) => message.type === 'provider.bind.start')).toBe(false);
    opts.onMessage(makeProviderBindState(WECOM_PENDING), () => true);
    expect(manager.snapshot().wecom.binding?.state).toBe('pending');
    opts.onStatus('connecting', 'socket closed');
    expect(manager.snapshot().wecom.binding).toMatchObject({
      state: 'failed', reason: 'connection-changed', bindCode: null, actions: ['retry'],
    });
  });
});

const DINGTALK_FEATURES = [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_DINGTALK];
const DINGTALK_ROBOT_CODE = 'dingrobot1';
const DINGTALK_STAFF_ID = 'staff-1';

const DINGTALK_PENDING: ProviderBindStatusPayload = {
  provider: 'dingtalk',
  replyTo: null,
  state: 'pending',
  attemptId: 'attempt-dingtalk-1',
  bindingId: null,
  principalId: null,
  principalName: null,
  scopeId: DINGTALK_ROBOT_CODE,
  scopeName: 'Org Robot',
  connectUrl: null,
  bindCode: 'H3KD7QXA',
  expiresAt: Date.now() + 60_000,
  reason: null,
  remediationUrl: null,
  actions: ['copy_bind_code', 'cancel'],
};

const DINGTALK_CONFIRMED: ProviderBindStatusPayload = {
  ...DINGTALK_PENDING,
  state: 'confirmed',
  attemptId: null,
  bindingId: 'binding-dingtalk-1',
  principalId: DINGTALK_STAFF_ID,
  principalName: null,
  bindCode: null,
  expiresAt: null,
  actions: ['revoke'],
};

function dingtalkLaneHarness(
  overrides: Partial<HookControlManagerDeps> = {},
  storeInit: Partial<SlackHookConfigState> = {},
) {
  const transports: HookTransportOpts[] = [];
  const sent: HookMessage[] = [];
  const store = memoryStore({ url: 'wss://slack-hook.example.test', enabled: false, ...storeInit });
  const manager = makeManager(store, {
    getWecomUrl: () => 'wss://feishu-hook.example.test/wecom',
    getDingtalkUrl: () => 'wss://feishu-hook.example.test/dingtalk',
    createTransport: (opts) => {
      transports.push(opts);
      return {
        send: (message) => {
          sent.push(message);
          return true;
        },
        dispose: vi.fn(),
      };
    },
    ...overrides,
  });
  cleanups.push(() => manager.dispose());
  return { manager, transports, sent, store };
}

describe('官方钉钉(组织) provider lane', () => {
  it('清单地址为空时不建连接, 默认不开启也不显示入口', () => {
    const createTransport = vi.fn();
    const store = memoryStore({ url: 'wss://slack-hook.example.test', enabled: false });
    const manager = makeManager(store, { createTransport });
    cleanups.push(() => manager.dispose());
    manager.sync();
    expect(manager.snapshot().dingtalk).toMatchObject({
      enabled: false, url: '', status: 'disabled', available: false, capabilityPending: false, binding: null,
    });
    manager.setProviderEnabled('dingtalk', true);
    expect(manager.snapshot().dingtalk).toMatchObject({
      enabled: true, url: '', status: 'error', lastError: 'DingTalk service endpoint is not configured',
    });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('hello 声明基础能力和附件分块, 与企微车道各用各的连接; 服务端未宣告 provider:dingtalk 时拒收派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = dingtalkLaneHarness({ dispatcher }, { dingtalkEnabled: true });
    manager.sync();
    expect(transports).toHaveLength(1);
    const opts = transports[0]!;
    expect(opts.url).toBe('wss://feishu-hook.example.test/dingtalk');
    expect(opts.buildHello().features).toEqual([...DINGTALK_FEATURES, 'attachment-upload-v1']);
    expect(manager.snapshot().wecom).toMatchObject({ enabled: false, status: 'disabled' });
    opts.onWelcome?.({ serverName: 'feishu-hook', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS] });
    opts.onStatus('connected', null);
    expect(manager.snapshot().dingtalk).toMatchObject({ enabled: true, status: 'connected', available: false });
    const replies: HookMessage[] = [];
    opts.onMessage(makeTaskDispatch({
      requestId: 'dingtalk-task-1',
      externalKey: `dingtalk:dm:${DINGTALK_ROBOT_CODE}:${DINGTALK_STAFF_ID}:g0`,
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'dingtalk' },
    }), (message) => {
      replies.push(message);
      return true;
    });
    expect(replies).toEqual([
      expect.objectContaining({ type: 'task.ack', payload: expect.objectContaining({ result: 'rejected', reason: 'invalid' }) }),
    ]);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();
  });

  it('开关即关联: 只认关联码, 链接类动作一律剔除', () => {
    const { manager, transports, sent } = dingtalkLaneHarness();
    manager.setProviderEnabled('dingtalk', true);
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: DINGTALK_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(
      makeProviderBindState({ ...DINGTALK_PENDING, state: 'none', attemptId: null, bindCode: null, expiresAt: null, actions: [] }),
      () => true,
    );
    const start = sent.find((message) => message.type === 'provider.bind.start');
    if (start?.type !== 'provider.bind.start') throw new Error('bind start was not sent');
    expect(start.payload.provider).toBe('dingtalk');
    opts.onMessage(makeProviderBindUpdate({
      ...DINGTALK_PENDING,
      replyTo: start.payload.requestId,
      connectUrl: 'https://evil.example/connect',
      actions: ['copy_bind_code', 'open_connect_url', 'add_to_group', 'cancel'],
    }), () => true);
    expect(manager.snapshot().dingtalk.binding).toMatchObject({
      provider: 'dingtalk', state: 'pending', bindCode: 'H3KD7QXA', connectUrl: null, actions: ['copy_bind_code', 'cancel'],
    });
    expect(manager.providerActionUrl('dingtalk', 'connect')).toBeNull();
  });

  it('组织未配置机器人: failed 原样保留 dingtalk_bot_not_configured 供设置页解释', () => {
    const { manager, transports, sent } = dingtalkLaneHarness();
    manager.setProviderEnabled('dingtalk', true);
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: DINGTALK_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(
      makeProviderBindState({ ...DINGTALK_PENDING, state: 'none', attemptId: null, scopeId: null, scopeName: null, bindCode: null, expiresAt: null, actions: [] }),
      () => true,
    );
    const start = sent.find((message) => message.type === 'provider.bind.start');
    if (start?.type !== 'provider.bind.start') throw new Error('bind start was not sent');
    opts.onMessage(makeProviderBindUpdate({
      ...DINGTALK_PENDING,
      replyTo: start.payload.requestId,
      state: 'failed',
      scopeId: null,
      scopeName: null,
      bindCode: null,
      expiresAt: null,
      reason: 'dingtalk_bot_not_configured',
      actions: ['retry'],
    }), () => true);
    expect(manager.snapshot().dingtalk.binding).toMatchObject({
      state: 'failed', reason: 'dingtalk_bot_not_configured', bindCode: null,
    });
  });

  it('已关联组织机器人: 缓存不要求显示名, 只接本机绑定的机器人与成员的派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports, store } = dingtalkLaneHarness({ dispatcher }, { dingtalkEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: DINGTALK_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({
      ...DINGTALK_CONFIRMED,
      scopeName: null,
      remediationUrl: 'https://evil.example/',
      actions: ['revoke', 'open_provider'],
    }), () => true);
    expect(manager.snapshot().dingtalk.binding).toMatchObject({
      state: 'confirmed', remediationUrl: null, actions: ['revoke'],
    });
    expect(store.get().dingtalkBindingCache).toEqual({
      bindingId: 'binding-dingtalk-1',
      principalId: DINGTALK_STAFF_ID,
      principalName: null,
      scopeId: DINGTALK_ROBOT_CODE,
      scopeName: null,
    });
    expect(store.get().wecomBindingCache).toBeNull();

    const replies: HookMessage[] = [];
    const reply = (message: HookMessage) => {
      replies.push(message);
      return true;
    };
    for (const externalKey of [
      `dingtalk:dm:${DINGTALK_ROBOT_CODE}:staff-2:g0`,
      `dingtalk:grp:dingrobot9:cid1:${DINGTALK_STAFF_ID}:g0`,
      `dingtalk:dm:official:${DINGTALK_ROBOT_CODE}:${DINGTALK_STAFF_ID}:g0`,
      `dingtalk:dm:${DINGTALK_ROBOT_CODE}:${DINGTALK_STAFF_ID}`,
    ]) {
      opts.onMessage(makeTaskDispatch({ requestId: `reject-${externalKey}`, externalKey, workspace: 'chat', prompt: 'x', source: { im: 'dingtalk' } }), reply);
    }
    opts.onMessage(makeTaskDispatch({
      requestId: 'reject-source',
      externalKey: `dingtalk:dm:${DINGTALK_ROBOT_CODE}:${DINGTALK_STAFF_ID}:g0`,
      workspace: 'chat',
      prompt: 'x',
      source: { im: 'wecom' },
    }), reply);
    expect(replies).toHaveLength(5);
    expect(replies.every((message) => message.type === 'task.ack' && message.payload.result === 'rejected')).toBe(true);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();

    const accepted = makeTaskDispatch({
      requestId: 'dingtalk-group-task',
      externalKey: `dingtalk:grp:${DINGTALK_ROBOT_CODE}:cidAbC+/x==:${DINGTALK_STAFF_ID}:g2`,
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'dingtalk', channelName: 'Eng' },
    });
    opts.onMessage(accepted, reply);
    expect(dispatcher.handleDispatch).toHaveBeenCalledWith(expect.stringMatching(/:dingtalk$/), accepted.payload, expect.any(Function), undefined, undefined);
  });

  it('已关联官方应用: scopeId 带 official: 前缀时按企业 + 成员核对派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = dingtalkLaneHarness({ dispatcher }, { dingtalkEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: DINGTALK_FEATURES });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({
      ...DINGTALK_CONFIRMED,
      scopeId: 'official:corp-1',
      scopeName: 'Acme',
    }), () => true);
    const replies: HookMessage[] = [];
    opts.onMessage(makeTaskDispatch({
      requestId: 'reject-other-corp',
      externalKey: `dingtalk:dm:official:corp-2:${DINGTALK_STAFF_ID}:g0`,
      workspace: 'chat',
      prompt: 'x',
      source: { im: 'dingtalk' },
    }), (message) => {
      replies.push(message);
      return true;
    });
    expect(replies).toEqual([
      expect.objectContaining({ type: 'task.ack', payload: expect.objectContaining({ result: 'rejected' }) }),
    ]);
    const accepted = makeTaskDispatch({
      requestId: 'dingtalk-official-task',
      externalKey: `dingtalk:dm:official:corp-1:${DINGTALK_STAFF_ID}:g1`,
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'dingtalk' },
    });
    opts.onMessage(accepted, () => true);
    expect(dispatcher.handleDispatch).toHaveBeenCalledWith(expect.stringMatching(/:dingtalk$/), accepted.payload, expect.any(Function), undefined, undefined);
  });

  it('Host 显式关联: 连接断开时关联码作废, 不自动重发', () => {
    const { manager, transports, sent } = dingtalkLaneHarness({ explicitDingtalkBinding: true }, { dingtalkEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: DINGTALK_FEATURES });
    opts.onStatus('connected', null);
    expect(sent.some((message) => message.type === 'provider.bind.start')).toBe(false);
    opts.onMessage(makeProviderBindState(DINGTALK_PENDING), () => true);
    expect(manager.snapshot().dingtalk.binding?.state).toBe('pending');
    opts.onStatus('connecting', 'socket closed');
    expect(manager.snapshot().dingtalk.binding).toMatchObject({
      state: 'failed', reason: 'connection-changed', bindCode: null, actions: ['retry'],
    });
  });
});

const TAPTAP_FEATURES = [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_TAPTAP];
const TAPTAP_BOT_ID = '9001';
const TAPTAP_USER_ID = '10001';
const TAPTAP_ATTEMPT_ID = 'attempt-taptap-1';

const TAPTAP_NONE: ProviderBindStatusPayload = {
  provider: 'taptap',
  replyTo: null,
  state: 'none',
  attemptId: null,
  bindingId: null,
  principalId: null,
  principalName: null,
  scopeId: TAPTAP_BOT_ID,
  scopeName: null,
  connectUrl: null,
  bindCode: null,
  expiresAt: null,
  reason: null,
  remediationUrl: null,
  actions: [],
};

const TAPTAP_PENDING: ProviderBindStatusPayload = {
  ...TAPTAP_NONE,
  state: 'pending',
  attemptId: TAPTAP_ATTEMPT_ID,
  bindCode: 'H3KD-7QXA',
  expiresAt: Date.now() + 600_000,
  actions: ['copy_bind_code', 'cancel'],
};

const TAPTAP_AWAITING: ProviderBindStatusPayload = {
  ...TAPTAP_NONE,
  state: 'awaiting_confirmation',
  attemptId: TAPTAP_ATTEMPT_ID,
  principalId: TAPTAP_USER_ID,
  principalName: 'Player One',
  expiresAt: Date.now() + 600_000,
  actions: ['confirm', 'cancel'],
};

const TAPTAP_CONFIRMED: ProviderBindStatusPayload = {
  ...TAPTAP_NONE,
  state: 'confirmed',
  bindingId: 'binding-taptap-1',
  principalId: TAPTAP_USER_ID,
  principalName: 'Player One',
  actions: ['revoke'],
};

function taptapLaneHarness(
  overrides: Partial<HookControlManagerDeps> = {},
  storeInit: Partial<SlackHookConfigState> = { taptapEnabled: true },
) {
  const transports: HookTransportOpts[] = [];
  const sent: HookMessage[] = [];
  const store = memoryStore({ url: 'wss://slack-hook.example.test', enabled: false, ...storeInit });
  const manager = makeManager(store, {
    getTaptapUrl: () => 'wss://feishu-hook.example.test/taptap',
    createTransport: (opts) => {
      transports.push(opts);
      return {
        send: (message) => {
          sent.push(message);
          return true;
        },
        dispose: vi.fn(),
      };
    },
    ...overrides,
  });
  cleanups.push(() => manager.dispose());
  const connect = (snapshot: ProviderBindStatusPayload | null = TAPTAP_NONE) => {
    if (transports.length === 0) manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu-hook', features: TAPTAP_FEATURES });
    opts.onStatus('connected', null);
    if (snapshot !== null) opts.onMessage(makeProviderBindState(snapshot), () => true);
    return opts;
  };
  const update = (payload: ProviderBindStatusPayload) =>
    transports[0]!.onMessage(makeProviderBindUpdate(payload), () => true);
  const requestIdOf = (type: 'provider.bind.start' | 'provider.bind.confirm' | 'provider.bind.cancel' | 'provider.bind.revoke') => {
    const message = sent.filter((frame) => frame.type === type).at(-1);
    if (message === undefined) throw new Error(`${type} was not sent`);
    return (message.payload as { requestId: string }).requestId;
  };
  const awaitConfirmation = () => {
    connect();
    expect(manager.providerBindStart('taptap')).toBe(true);
    update({ ...TAPTAP_PENDING, replyTo: requestIdOf('provider.bind.start') });
    update(TAPTAP_AWAITING);
  };
  return { manager, transports, sent, store, connect, update, requestIdOf, awaitConfirmation };
}

describe('官方 TapTap provider lane', () => {
  it('清单地址为空时不建连接, 打开开关只提示服务地址缺失', () => {
    const createTransport = vi.fn();
    const store = memoryStore({ url: 'wss://slack-hook.example.test', enabled: false });
    const manager = makeManager(store, { createTransport });
    cleanups.push(() => manager.dispose());
    manager.sync();
    expect(manager.snapshot().taptap).toMatchObject({
      enabled: false, url: '', status: 'disabled', available: false, capabilityPending: false, binding: null,
    });
    manager.setProviderEnabled('taptap', true);
    expect(manager.snapshot().taptap).toMatchObject({
      enabled: true, url: '', status: 'error', lastError: 'TapTap service endpoint is not configured',
    });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('hello 只声明关联、偏好和 TapTap 能力; 服务端未宣告 provider:taptap 时拒收派发', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports } = taptapLaneHarness({ dispatcher });
    manager.sync();
    expect(transports).toHaveLength(1);
    const opts = transports[0]!;
    expect(opts.url).toBe('wss://feishu-hook.example.test/taptap');
    expect(opts.buildHello().features).toEqual(TAPTAP_FEATURES);
    opts.onWelcome?.({ serverName: 'feishu-hook', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS] });
    opts.onStatus('connected', null);
    expect(manager.snapshot().taptap).toMatchObject({ enabled: true, status: 'connected', available: false });
    const replies: HookMessage[] = [];
    opts.onMessage(makeTaskDispatch({
      requestId: 'taptap-task-1',
      externalKey: `taptap:thr:${TAPTAP_BOT_ID}:${TAPTAP_USER_ID}:${TAPTAP_THREAD}:g0`,
      workspace: 'chat',
      prompt: 'hello',
      source: { im: 'taptap' },
    }), (message) => {
      replies.push(message);
      return true;
    });
    expect(replies).toEqual([
      expect.objectContaining({ type: 'task.ack', payload: expect.objectContaining({ result: 'rejected', reason: 'invalid' }) }),
    ]);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();
  });

  it('打开开关不自动关联; 点击关联后只显示关联码, 不接受任何链接', () => {
    const { manager, sent, connect, update, requestIdOf } = taptapLaneHarness({}, {});
    manager.setProviderEnabled('taptap', true);
    connect();
    expect(sent.some((message) => message.type === 'provider.bind.start')).toBe(false);
    expect(manager.snapshot().taptap.binding).toMatchObject({ state: 'none' });

    expect(manager.providerBindStart('taptap')).toBe(true);
    update({
      ...TAPTAP_PENDING,
      replyTo: requestIdOf('provider.bind.start'),
      connectUrl: 'https://evil.example/connect',
      remediationUrl: 'https://evil.example/help',
      actions: ['copy_bind_code', 'open_connect_url', 'open_provider', 'cancel'],
    });
    expect(manager.snapshot().taptap.binding).toMatchObject({
      provider: 'taptap', state: 'pending', bindCode: 'H3KD-7QXA', connectUrl: null, remediationUrl: null,
      actions: ['copy_bind_code', 'cancel'],
    });
    expect(manager.providerActionUrl('taptap', 'connect')).toBeNull();
  });

  it('服务端没有给出关联码: 按关联失败处理并允许重试', () => {
    const { manager, connect, update, requestIdOf } = taptapLaneHarness();
    connect();
    manager.providerBindStart('taptap');
    update({ ...TAPTAP_PENDING, replyTo: requestIdOf('provider.bind.start'), bindCode: null });
    expect(manager.snapshot().taptap.binding).toMatchObject({ state: 'failed', bindCode: null, actions: ['retry'] });
    expect(manager.providerBindStart('taptap')).toBe(true);
  });

  it('论坛里有人发出关联码后, 要在本机确认同一次关联和同一个账号才发送确认', () => {
    const { manager, sent, store, update, requestIdOf, awaitConfirmation } = taptapLaneHarness();
    awaitConfirmation();
    expect(manager.snapshot().taptap.binding).toMatchObject({
      state: 'awaiting_confirmation', principalId: TAPTAP_USER_ID, principalName: 'Player One', bindCode: null,
      actions: ['confirm', 'cancel'],
    });
    expect(store.get().taptapBindingCache).toBeNull();
    expect(manager.providerBindConfirm('taptap', 'attempt-taptap-0', TAPTAP_USER_ID)).toBe(false);
    expect(manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, '10002')).toBe(false);
    expect(manager.providerBindConfirm('dingtalk', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID)).toBe(false);
    expect(sent.some((message) => message.type === 'provider.bind.confirm')).toBe(false);

    expect(manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID)).toBe(true);
    expect(sent.at(-1)).toMatchObject({
      type: 'provider.bind.confirm',
      payload: { provider: 'taptap', attemptId: TAPTAP_ATTEMPT_ID, principalId: TAPTAP_USER_ID },
    });
    expect(manager.snapshot().taptap.binding?.state).toBe('awaiting_confirmation');

    update({ ...TAPTAP_CONFIRMED, replyTo: requestIdOf('provider.bind.confirm') });
    expect(manager.snapshot().taptap.binding).toMatchObject({
      state: 'confirmed', bindingId: 'binding-taptap-1', principalId: TAPTAP_USER_ID, actions: ['revoke'],
    });
    expect(store.get().taptapBindingCache).toEqual({
      bindingId: 'binding-taptap-1',
      principalId: TAPTAP_USER_ID,
      principalName: 'Player One',
      scopeId: TAPTAP_BOT_ID,
      scopeName: null,
    });
    expect(manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID)).toBe(false);
  });

  it('服务端没有开放确认时不发送确认', () => {
    const { manager, sent, connect } = taptapLaneHarness();
    connect({ ...TAPTAP_AWAITING, actions: ['cancel'] });
    expect(manager.snapshot().taptap.binding).toMatchObject({ state: 'awaiting_confirmation', principalId: TAPTAP_USER_ID });
    expect(manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID)).toBe(false);
    expect(sent.some((message) => message.type === 'provider.bind.confirm')).toBe(false);
  });

  it('没有回应时可以再次确认, 只认最后一次确认的回复', () => {
    const { manager, sent, update, requestIdOf, awaitConfirmation } = taptapLaneHarness();
    awaitConfirmation();
    expect(manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID)).toBe(true);
    const first = requestIdOf('provider.bind.confirm');
    expect(manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID)).toBe(true);
    const second = requestIdOf('provider.bind.confirm');
    expect(second).not.toBe(first);
    expect(sent.filter((message) => message.type === 'provider.bind.confirm')).toHaveLength(2);
    update({ ...TAPTAP_CONFIRMED, replyTo: first });
    expect(manager.snapshot().taptap.binding?.state).toBe('awaiting_confirmation');
    update({ ...TAPTAP_CONFIRMED, replyTo: second });
    expect(manager.snapshot().taptap.binding?.state).toBe('confirmed');
  });

  it('确认时已过期: 显示过期原因并允许重试', () => {
    const { manager, store, update, requestIdOf, awaitConfirmation } = taptapLaneHarness();
    awaitConfirmation();
    manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID);
    update({
      ...TAPTAP_NONE,
      replyTo: requestIdOf('provider.bind.confirm'),
      state: 'expired',
      attemptId: TAPTAP_ATTEMPT_ID,
      reason: 'taptap_bind_expired',
      actions: ['retry'],
    });
    expect(manager.snapshot().taptap.binding).toMatchObject({
      state: 'expired', reason: 'taptap_bind_expired', actions: ['retry'],
    });
    expect(store.get().taptapBindingCache).toBeNull();
    expect(manager.providerBindStart('taptap')).toBe(true);
  });

  it('两个账号使用同一个关联码: 作废原因不会被随后到达的过期回复覆盖', () => {
    const { manager, update, requestIdOf, awaitConfirmation } = taptapLaneHarness();
    awaitConfirmation();
    manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID);
    update({
      ...TAPTAP_NONE,
      state: 'failed',
      attemptId: TAPTAP_ATTEMPT_ID,
      reason: 'taptap_bind_code_contested',
      actions: ['retry'],
    });
    update({
      ...TAPTAP_NONE,
      replyTo: requestIdOf('provider.bind.confirm'),
      state: 'expired',
      attemptId: TAPTAP_ATTEMPT_ID,
      reason: 'taptap_bind_expired',
      actions: ['retry'],
    });
    expect(manager.snapshot().taptap.binding).toMatchObject({
      state: 'failed', reason: 'taptap_bind_code_contested',
    });
    expect(manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID)).toBe(false);
  });

  it('取消时确认已经生效: 按服务端回报显示已关联', () => {
    const { manager, update, requestIdOf, awaitConfirmation } = taptapLaneHarness();
    awaitConfirmation();
    manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID);
    const confirm = requestIdOf('provider.bind.confirm');
    expect(manager.providerBindCancel('taptap')).toBe(true);
    update({ ...TAPTAP_CONFIRMED, replyTo: confirm });
    expect(manager.snapshot().taptap.binding).toMatchObject({ state: 'failed', reason: 'cancelled' });
    update({ ...TAPTAP_CONFIRMED, replyTo: requestIdOf('provider.bind.cancel') });
    expect(manager.snapshot().taptap.binding?.state).toBe('confirmed');
  });

  it('断线重连后仍能确认断线期间发出的关联码', () => {
    const { manager, connect, update, requestIdOf } = taptapLaneHarness();
    const opts = connect();
    manager.providerBindStart('taptap');
    update({ ...TAPTAP_PENDING, replyTo: requestIdOf('provider.bind.start') });
    opts.onStatus('connecting', 'socket closed');
    expect(manager.snapshot().taptap.binding).toMatchObject({
      state: 'failed', reason: 'connection-changed', bindCode: null, actions: ['retry'],
    });
    connect();
    update(TAPTAP_AWAITING);
    expect(manager.snapshot().taptap.binding?.state).toBe('awaiting_confirmation');
    expect(manager.providerBindConfirm('taptap', TAPTAP_ATTEMPT_ID, TAPTAP_USER_ID)).toBe(true);

    opts.onStatus('connecting', 'socket closed');
    connect(TAPTAP_AWAITING);
    expect(manager.snapshot().taptap.binding).toMatchObject({
      state: 'awaiting_confirmation', attemptId: TAPTAP_ATTEMPT_ID, principalId: TAPTAP_USER_ID,
    });
  });

  it('正在进行另一次关联、已关联或刚取消时, 不接受别的确认请求', () => {
    const other: ProviderBindStatusPayload = { ...TAPTAP_AWAITING, attemptId: 'attempt-taptap-2', principalId: '10002' };
    const pending = taptapLaneHarness();
    pending.connect();
    pending.manager.providerBindStart('taptap');
    pending.update({ ...TAPTAP_PENDING, replyTo: pending.requestIdOf('provider.bind.start') });
    pending.update(other);
    expect(pending.manager.snapshot().taptap.binding).toMatchObject({ state: 'pending', attemptId: TAPTAP_ATTEMPT_ID });
    pending.update(TAPTAP_AWAITING);
    pending.update(other);
    expect(pending.manager.snapshot().taptap.binding).toMatchObject({
      state: 'awaiting_confirmation', attemptId: TAPTAP_ATTEMPT_ID, principalId: TAPTAP_USER_ID,
    });
    pending.manager.providerBindCancel('taptap');
    pending.update(TAPTAP_AWAITING);
    pending.update(other);
    expect(pending.manager.snapshot().taptap.binding).toMatchObject({ state: 'failed', reason: 'cancelled' });

    const linked = taptapLaneHarness();
    linked.connect(TAPTAP_CONFIRMED);
    linked.update(other);
    expect(linked.manager.snapshot().taptap.binding).toMatchObject({ state: 'confirmed', principalId: TAPTAP_USER_ID });
  });

  it.each([
    { state: 'superseded', reason: 'rebound' },
    { state: 'revoked', reason: 'revoked_by_desktop' },
  ] as const)('关联在别处失效($state)后开关保持打开, 也不自动重新关联', ({ state, reason }) => {
    const { manager, sent, store, connect, update } = taptapLaneHarness();
    connect(TAPTAP_CONFIRMED);
    expect(store.get().taptapBindingCache).not.toBeNull();
    update({ ...TAPTAP_CONFIRMED, state, reason, actions: [] });
    expect(manager.snapshot().taptap).toMatchObject({ enabled: true, status: 'connected' });
    expect(manager.snapshot().taptap.binding?.state).toBe(state);
    expect(store.get()).toMatchObject({ taptapEnabled: true, taptapBindingCache: null });
    expect(sent.some((message) => message.type === 'provider.bind.start')).toBe(false);
  });

  it('只执行发给本机已关联账号的任务', () => {
    const dispatcher = stubDispatcher();
    const { manager, connect, update } = taptapLaneHarness({ dispatcher });
    const opts = connect();
    const replies: HookMessage[] = [];
    const dispatch = (requestId: string, externalKey: string, im: 'taptap' | 'dingtalk' = 'taptap') => {
      const message = makeTaskDispatch({ requestId, externalKey, workspace: 'chat', prompt: 'hello', source: { im } });
      opts.onMessage(message, (reply) => {
        replies.push(reply);
        return true;
      });
      return message;
    };
    const own = `taptap:thr:${TAPTAP_BOT_ID}:${TAPTAP_USER_ID}:${TAPTAP_THREAD}:g0`;
    dispatch('before-link', own);
    opts.onStatus('connecting', 'socket closed');
    connect(TAPTAP_CONFIRMED);
    dispatch('other-player', `taptap:thr:${TAPTAP_BOT_ID}:10002:${TAPTAP_THREAD}:g0`);
    dispatch('other-bot', `taptap:thr:9002:${TAPTAP_USER_ID}:${TAPTAP_THREAD}:g0`);
    dispatch('malformed', `taptap:thr:${TAPTAP_BOT_ID}:${TAPTAP_USER_ID}:g0`);
    dispatch('other-source', own, 'dingtalk');
    opts.onStatus('connecting', 'socket closed');
    connect(null);
    expect(manager.snapshot().taptap.binding).toMatchObject({ state: 'confirmed', principalId: TAPTAP_USER_ID });
    dispatch('before-state', own);
    expect(replies.map((reply) => reply.type === 'task.ack' && [reply.payload.requestId, reply.payload.result])).toEqual([
      ['before-link', 'rejected'],
      ['other-player', 'rejected'],
      ['other-bot', 'rejected'],
      ['malformed', 'rejected'],
      ['other-source', 'rejected'],
      ['before-state', 'rejected'],
    ]);
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();
    opts.onMessage(makeProviderBindState(TAPTAP_CONFIRMED), () => true);

    const accepted = dispatch('own-task', own);
    expect(dispatcher.handleDispatch).toHaveBeenCalledOnce();
    expect(dispatcher.handleDispatch).toHaveBeenCalledWith(expect.stringMatching(/:taptap$/), accepted.payload, expect.any(Function), undefined, undefined);

    update({ ...TAPTAP_CONFIRMED, state: 'superseded', reason: 'rebound', actions: [] });
    dispatch('after-move', own);
    expect(dispatcher.handleDispatch).toHaveBeenCalledOnce();
    expect(manager.snapshot().taptap.binding?.state).toBe('superseded');
  });
});

describe('目录偏好远程读写(prefs.get / prefs.set / prefs.state 往返)', () => {
  async function connect(
    manager: ReturnType<typeof createHookControlManager>,
    wss: WebSocketServer,
  ): Promise<{ sock: ServerSocket; server: ReturnType<typeof collectFrames> }> {
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');
    return { sock, server };
  }

  const PREFS_VIEW = {
    bound: true,
    prefs: [
      {
        workspace: 'xdmaker',
        model: 'claude-opus-4-8',
        effort: 'high',
        agentKind: 'claude-code',
        permissionMode: 'ask',
      },
    ],
  };

  it('getWorkspacePrefs: 发 prefs.get(带 requestId), replyTo 配对 resolve 并广播', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const notified: unknown[] = [];
    const manager = makeManager(store, { notifyPrefs: (v) => notified.push(v) });
    cleanups.push(() => manager.dispose());
    const { sock, server } = await connect(manager, wss);

    const promise = manager.getWorkspacePrefs();
    const get = await server.waitFor('prefs.get');
    if (get.type !== 'prefs.get') throw new Error('unreachable');
    expect(get.payload.requestId.length).toBeGreaterThan(0);
    sock.send(
      serializeHookMessage(makePrefsState({ replyTo: get.payload.requestId, ...PREFS_VIEW })),
    );
    await expect(promise).resolves.toEqual(PREFS_VIEW);
    expect(notified).toEqual([]);
  });

  it('setWorkspacePrefs: 帧只含已定义 patch 字段(undefined 不进帧, null 保留)', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());
    const { sock, server } = await connect(manager, wss);

    const promise = manager.setWorkspacePrefs('xdmaker', { effort: 'low', permissionMode: null });
    const set = await server.waitFor('prefs.set');
    if (set.type !== 'prefs.set') throw new Error('unreachable');
    expect(set.payload.workspace).toBe('xdmaker');
    expect(set.payload.effort).toBe('low');
    expect(set.payload.permissionMode).toBeNull();
    expect('model' in set.payload).toBe(false);
    expect('agentKind' in set.payload).toBe(false);
    sock.send(
      serializeHookMessage(makePrefsState({ replyTo: set.payload.requestId, ...PREFS_VIEW })),
    );
    await expect(promise).resolves.toEqual(PREFS_VIEW);
  });

  it('server 静默(旧版本丢 prefs 帧): 按注入的短超时拒绝 HookPrefsTimeoutError', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store, { prefsTimeoutMs: 100 });
    cleanups.push(() => manager.dispose());
    await connect(manager, wss);

    await expect(manager.getWorkspacePrefs()).rejects.toBeInstanceOf(HookPrefsTimeoutError);
  });

  it('未连接: 立即拒绝 HookNotConnectedError(provider=slack)', async () => {
    const store = memoryStore({ url: 'ws://127.0.0.1:1', enabled: false });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());
    const rejection = await manager.getWorkspacePrefs().catch((err: unknown) => err);
    expect(rejection).toBeInstanceOf(HookNotConnectedError);
    expect((rejection as HookNotConnectedError).provider).toBe('slack');
  });

  it('主动推送(replyTo null): 只广播, 不惊动在途请求', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const notified: unknown[] = [];
    const manager = makeManager(store, {
      notifyPrefs: (v) => notified.push(v),
      prefsTimeoutMs: 300,
    });
    cleanups.push(() => manager.dispose());
    const { sock, server } = await connect(manager, wss);

    const promise = manager.getWorkspacePrefs();
    await server.waitFor('prefs.get');
    sock.send(serializeHookMessage(makePrefsState({ replyTo: null, ...PREFS_VIEW })));
    await expect.poll(() => notified.length, { timeout: 2000 }).toBe(1);
    await expect(promise).rejects.toBeInstanceOf(HookPrefsTimeoutError);
  });

  it('断线在途请求快速失败(不挂满超时)', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store, { prefsTimeoutMs: 60_000 });
    cleanups.push(() => manager.dispose());
    const { sock, server } = await connect(manager, wss);

    const promise = manager.getWorkspacePrefs();
    await server.waitFor('prefs.get');
    sock.close();
    await expect(promise).rejects.toBeInstanceOf(HookNotConnectedError);
  });

  it('Slack welcome 未绑定不触发镜像；bind.update(confirmed) 才触发', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const mirrored: string[] = [];
    const manager = makeManager(store, {
      onHookReadyForPrefsMirror: (provider) => mirrored.push(provider),
    });
    cleanups.push(() => manager.dispose());
    const { sock } = await connect(manager, wss);
    expect(mirrored).toEqual([]);

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'tester',
          message: null,
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().binding?.state, { timeout: 3000 }).toBe('confirmed');
    expect(mirrored).toEqual(['slack']);
  });

  it('Slack 重连 welcome 不抢跑；等 bind.update 再镜像', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const mirrored: string[] = [];
    const manager = makeManager(store, {
      onHookReadyForPrefsMirror: (provider) => mirrored.push(provider),
    });
    cleanups.push(() => manager.dispose());
    const { sock } = await connect(manager, wss);
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'tester',
          message: null,
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().binding?.state, { timeout: 3000 }).toBe('confirmed');
    expect(mirrored).toEqual(['slack']);

    sock.close();
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).not.toBe('connected');
    const [sock2] = await connPromise;
    sock2.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');
    expect(mirrored).toEqual(['slack']);
    sock2.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'tester',
          message: null,
        }),
      ),
    );
    await expect.poll(() => mirrored.length, { timeout: 3000 }).toBe(2);
    expect(mirrored).toEqual(['slack', 'slack']);
  });
});

describe('provider-specific not-connected 映射(issue #279)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  it('IPC 文案随 provider 区分: Telegram 不再复用 Slack 文案', () => {
    expect(hookNotConnectedIpcMessage('telegram')).toBe('Telegram provider is not connected');
    expect(hookNotConnectedIpcMessage('slack')).toBe('slack hook is not connected');
    expect(hookNotConnectedIpcMessage(null)).toBe('hook is not connected');
  });

  it('Telegram 未启用: getProviderWorkspacePrefs 拒绝 HookNotConnectedError(provider=telegram)', async () => {
    const store = memoryStore({
      url: 'ws://127.0.0.1:1',
      enabled: true,
      telegramEnabled: false,
    });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());
    const rejection = await manager
      .getProviderWorkspacePrefs('telegram')
      .catch((err: unknown) => err);
    expect(rejection).toBeInstanceOf(HookNotConnectedError);
    expect((rejection as HookNotConnectedError).provider).toBe('telegram');
    expect(hookNotConnectedIpcMessage((rejection as HookNotConnectedError).provider)).toBe(
      'Telegram provider is not connected',
    );
  });
});

describe('refreshHello(工作目录变更在线重报, 不重建连接)', () => {
  it('已连接: 原连接上重发 hello 携带最新别名清单; 连接不断', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, workspaces: { xdmaker: 'E:\\AIWork\\Lizi' } });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    let closed = false;
    sock.on('close', () => (closed = true));
    store.setWorkspaces({ xdmaker: 'E:\\AIWork\\Lizi', blog: 'D:\\repos\\blog' });
    expect(manager.refreshHello()).toBe(true);

    await expect
      .poll(() => server.frames.filter((f) => f.type === 'hello').length, { timeout: 3000 })
      .toBe(2);
    const second = server.frames.filter((f) => f.type === 'hello').at(-1);
    if (second?.type !== 'hello') throw new Error('unreachable');
    expect([...second.payload.workspaces].sort()).toEqual(['blog', 'chat', 'xdmaker']);
    expect(second.payload.features).toContain(HOOK_FEATURE_SLACK_SEND_APPROVAL);
    expect(closed).toBe(false);
    expect(manager.snapshot().status).toBe('connected');
  });

  it('未连接: 返回 false(调用方回退 sync)', async () => {
    const store = memoryStore({ url: 'ws://127.0.0.1:1', enabled: false });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());
    expect(manager.refreshHello()).toBe(false);
  });
});

describe('内置 chat 伪目录的清单注入', () => {
  it('workspaces 只在 Slack 当前交给伙伴时携带 replyTarget，不改变目录清单', async () => {
    const store = memoryStore({ url: 'wss://slack.test', telegramEnabled: true, workspaces: WORKSPACES });
    const transports: HookTransportOpts[] = [];
    const manager = makeManager(store, {
      getTelegramUrl: () => 'wss://telegram.test',
      createTransport: (opts) => {
        transports.push(opts);
        return { send: () => true, dispose: () => {} };
      },
    });
    cleanups.push(() => manager.dispose());
    manager.sync();
    const slack = transports.find((opts) => opts.url === 'wss://slack.test')!;
    const telegram = transports.find((opts) => opts.url === 'wss://telegram.test')!;
    slack.onWelcome?.({ serverName: 'mock', features: [] });
    slack.onStatus('connected', null);
    telegram.onWelcome?.({ serverName: 'mock', features: TELEGRAM_FEATURES });
    telegram.onStatus('connected', null);

    const query = (transport: HookTransportOpts, queryId: string) => new Promise<HookMessage>((resolve) => {
      transport.onMessage(makeQueryRequest({ queryId, kind: 'workspaces' }), (frame) => {
        resolve(frame);
        return true;
      });
    });
    const expected = { kind: 'workspaces', ok: true, error: null, workspaces: ['chat', ...Object.keys(WORKSPACES)] };

    store.setCompanionBotId('telegram', 'bot-other');
    const ordinary = await query(slack, 'ordinary');
    expect(ordinary.type).toBe('query.response');
    expect(ordinary.payload).toEqual({ ...expected, queryId: 'ordinary' });

    store.setCompanionBotId('slack', 'bot-slack');
    const assigned = await query(slack, 'assigned');
    expect(assigned.payload).toEqual({ ...expected, queryId: 'assigned', replyTarget: 'companion' });
    expect((await query(telegram, 'other-channel')).payload).toEqual({ ...expected, queryId: 'other-channel' });

    store.setCompanionBotId('slack', null);
    expect((await query(slack, 'unassigned')).payload).toEqual({ ...expected, queryId: 'unassigned' });
  });

  it("query 'workspaces' 应答含 chat 且排第一; 与真实别名去重", async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, workspaces: WORKSPACES });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(serializeHookMessage(makeQueryRequest({ queryId: 'q-ws', kind: 'workspaces' })));
    const resp = await server.waitFor('query.response');
    if (resp.type !== 'query.response') throw new Error('unreachable');
    expect(resp.payload.workspaces?.[0]).toBe('chat');
    expect([...(resp.payload.workspaces ?? [])].sort()).toEqual(['blog', 'chat', 'xdmaker']);
    expect(resp.payload.workspaces?.filter((w) => w === 'chat')).toHaveLength(1);
  });
});

describe('Slack 本机通讯与 Bot 设备分离', () => {
  function communicationsHarness(
    features = ['slack-tools', 'multi-team', 'slack-communications'],
    overrides: Partial<HookControlManagerDeps> = {},
  ) {
    const frames: HookMessage[] = [];
    const transports: HookTransportOpts[] = [];
    const store = memoryStore({ url: 'wss://hook.example.test' });
    const dispose = vi.fn();
    const manager = makeManager(store, {
      createTransport: (opts) => {
        transports.push(opts);
        return { send: (msg) => { frames.push(msg); return true; }, dispose };
      },
      ...overrides,
    });
    cleanups.push(() => manager.dispose());
    manager.sync();
    const opts = transports[0];
    opts.onWelcome?.({ serverName: 'mock', features });
    opts.onStatus('connected', null);
    const receive = (msg: HookMessage) => opts.onMessage(msg, () => true);
    return { manager, frames, receive, store, dispose, transports };
  }
  const row = { teamId: 'T1', teamName: 'Workspace', slackUserId: 'U1', slackUserName: 'tester' };

  it.each(['none', 'bot', 'communications-on', 'communications-off'] as const)('解绑后等权威快照再决定是否释放 Slack：保留 %s', (retained) => {
    const { manager, receive, store, dispose, transports } = communicationsHarness();
    const other = { ...row, teamId: 'T2' };
    const bindings = retained === 'bot' ? [other] : [];
    const communications = retained.startsWith('communications') ? [{ ...other, enabled: retained === 'communications-on' }] : [];
    receive(makeBindState({ bindings: [row, ...bindings], communications }));
    expect(manager.revokeTeam('T1')).toBe(true);
    expect(dispose).not.toHaveBeenCalled();
    receive(makeBindState({ bindings, communications }));
    expect(store.get().enabled).toBe(retained !== 'none');
    expect(dispose).toHaveBeenCalledTimes(retained === 'none' ? 1 : 0);
    manager.sync();
    expect(transports).toHaveLength(retained === 'none' ? 1 : 2);
  });

  it('最后一项通讯授权删除后释放连接，快照先到时仍等待工具回执', async () => {
    const { manager, receive, frames, dispose, store } = communicationsHarness();
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled: true }] }));
    const removed = manager.revokeTeam('T1');
    const request = frames.at(-1)!;
    if (request.type !== 'tool.request') throw new Error('remove missing');
    receive(makeBindState({ bindings: [], communications: [] }));
    expect(dispose).not.toHaveBeenCalled();
    receive(makeToolResponse({ replyTo: request.payload.requestId, ok: true, result: { removed: true } }));
    expect(await removed).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(store.get().enabled).toBe(false);
  });

  it.each(['denied', 'none'] as const)('解绑最后一个 workspace 时保留进行中的授权，%s 后释放', (ending) => {
    const { manager, receive, dispose } = communicationsHarness();
    receive(makeBindState({ bindings: [row] }));
    expect(manager.addBinding()).toBe(true);
    expect(manager.revokeTeam('T1')).toBe(true);
    receive(makeBindState({ bindings: [] }));
    expect(manager.snapshot().enabled).toBe(true);
    expect(dispose).not.toHaveBeenCalled();
    receive(makeBindUpdate({ state: ending, slackUserId: null, slackUserName: null, message: null }));
    expect(manager.snapshot().enabled).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each(['snapshot', 'connected'] as const)('旧 multi-team 的缓存行不阻断自动绑定：%s', async (entry) => {
    const { manager, frames, receive } = communicationsHarness(['slack-tools', 'multi-team']);
    receive(makeBindState({ bindings: [row] }));
    if (entry === 'snapshot') manager.armAutoBind();
    receive(makeBindState({ bindings: [] }));
    expect(manager.snapshot().bindings).toEqual([expect.objectContaining({ displaced: true })]);
    if (entry === 'connected') {
      manager.armAutoBind();
      manager.setProviderEnabled('slack', true);
    }
    await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'bind.start')).toHaveLength(1));
  });

  it('旧 multi-team 只剩缓存行时，首次授权失败仍关闭总连接', () => {
    const { manager, receive } = communicationsHarness(['slack-tools', 'multi-team']);
    receive(makeBindState({ bindings: [row] }));
    receive(makeBindState({ bindings: [] }));
    receive(makeBindUpdate({ state: 'denied', slackUserId: null, slackUserName: null, message: null }));
    expect(manager.snapshot().enabled).toBe(false);
  });

  it.each([true, false])('权威通讯授权 enabled=%s 时，自动恢复与重复开启均不抢 Bot', async (enabled) => {
    const { manager, frames, receive } = communicationsHarness();
    manager.armAutoBind();
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled }] }));
    manager.armAutoBind();
    manager.setProviderEnabled('slack', true);
    receive(makeBindUpdate({ state: 'denied', slackUserId: null, slackUserName: null, message: null }));
    expect(manager.snapshot().enabled).toBe(true);
    expect(frames.some((frame) => frame.type === 'bind.start')).toBe(false);
  });

  it('does not remove a displaced Slack binding when admission lapses during the remote revocation', async () => {
    const { manager, store, frames, receive } = communicationsHarness();
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled: true }] }));
    const before = store.get().bindingsCache;
    expect(before).toEqual([row]);
    expect(manager.snapshot().bindings).toEqual([expect.objectContaining({ teamId: 'T1', displaced: true })]);
    let admitted = true;
    const revoked = manager.revokeTeam('T1', () => {
      if (!admitted) throw new Error('Writer admission lost');
    });
    const request = frames.at(-1)!;
    expect(request).toMatchObject({ type: 'tool.request', payload: { tool: 'communications.remove', teamId: 'T1' } });
    if (request.type !== 'tool.request') throw new Error('unreachable');
    admitted = false;
    receive(makeToolResponse({ replyTo: request.payload.requestId, ok: true, result: {} }));
    await expect(revoked).rejects.toThrow('Writer admission lost');
    expect(store.get().bindingsCache).toEqual(before);
    expect(manager.snapshot().bindings).toEqual([expect.objectContaining({ teamId: 'T1', displaced: true })]);
  });

  it('同 workspace 的异常跨身份快照不得把 U2 通讯权限授予 U1 Bot 卡片', () => {
    const { manager, receive } = communicationsHarness();
    receive(makeBindState({ bindings: [row], communications: [{ ...row, slackUserId: 'U2', enabled: true }] }));
    expect(manager.snapshot().bindings).toEqual([expect.objectContaining({ slackUserId: 'U1', displaced: false, communicationsEnabled: undefined })]);
    expect(manager.getSlackToolAvailability().bound).toBe(false);
  });

  it('权威快照恢复被顶设备通讯；关闭再开启只发通讯请求，不发换绑', async () => {
    const { manager, frames, receive } = communicationsHarness();
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled: true }] }));
    expect(manager.snapshot().bindings).toEqual([expect.objectContaining({ displaced: true, communicationsEnabled: true })]);
    expect(manager.getSlackToolAvailability().bound).toBe(true);
    manager.setProviderEnabled('slack', true);
    const off = manager.setSlackCommunications('T1', false);
    const request = frames.at(-1)!;
    expect(request).toMatchObject({ type: 'tool.request', payload: { tool: 'communications.set', teamId: 'T1', args: { enabled: false } } });
    if (request.type !== 'tool.request') throw new Error('unreachable');
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled: false }] }));
    receive(makeToolResponse({ replyTo: request.payload.requestId, ok: true, result: { enabled: false } }));
    expect((await off).ok).toBe(true);
    expect(manager.getSlackToolAvailability().bound).toBe(false);
    const on = manager.setSlackCommunications('T1', true);
    const enable = frames.at(-1)!;
    if (enable.type !== 'tool.request') throw new Error('unreachable');
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled: true }] }));
    receive(makeToolResponse({ replyTo: enable.payload.requestId, ok: true, result: { enabled: true } }));
    expect((await on).ok).toBe(true);
    expect(manager.getSlackToolAvailability().bound).toBe(true);
    expect(frames.some((f) => f.type === 'bind.start' || f.type === 'bind.revoke')).toBe(false);
    receive(makeBindState({ bindings: [], communications: [] }));
    expect(manager.getSlackToolAvailability().bound).toBe(false);
  });

  it('授权链接续期后重新计时，到期时撤回并通知授权方', () => {
    vi.useFakeTimers();
    try {
      const updates: BindUpdatePayload[] = [];
      const { manager, frames, receive } = communicationsHarness(undefined, {
        bindPendingTimeoutMs: 1_000,
        onSlackBindUpdate: (payload) => updates.push(payload),
      });
      receive(makeBindState({ bindings: [row], communications: [{ ...row, enabled: true }] }));
      const authorizeUrl = 'https://example.test/oauth';
      receive(makeBindUpdate({ state: 'pending', purpose: 'communications', teamId: 'T1', authorizeUrl, slackUserId: null, slackUserName: null, message: null }));
      vi.advanceTimersByTime(900);
      expect(manager.renewPendingBind('https://example.test/other')).toBe(false);
      expect(manager.renewPendingBind(authorizeUrl)).toBe(true);
      vi.advanceTimersByTime(900);
      expect(manager.snapshot().pendingBind?.authorizeUrl).toBe(authorizeUrl);
      expect(updates).toHaveLength(1);
      vi.advanceTimersByTime(100);
      expect(manager.snapshot().pendingBind).toBeNull();
      expect(frames.at(-1)).toMatchObject({ type: 'bind.revoke', payload: { pendingOnly: true } });
      expect(updates.at(-1)).toMatchObject({ state: 'expired', purpose: 'communications', teamId: 'T1' });
      expect(manager.renewPendingBind(authorizeUrl)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('存量被顶设备需重新 OAuth 时显式只授权通讯，confirmed 不恢复 Bot 绑定', async () => {
    const { manager, frames, receive } = communicationsHarness();
    receive(makeBindState({ bindings: [row], communications: [] }));
    receive(makeBindState({ bindings: [], communications: [] }));
    const enable = manager.setSlackCommunications('T1', true);
    const request = frames.at(-1)!;
    if (request.type !== 'tool.request') throw new Error('unreachable');
    receive(makeToolResponse({ replyTo: request.payload.requestId, ok: false, error: { code: 'NOT_BOUND', message: 'no grant' } }));
    expect((await enable).ok).toBe(true);
    expect(frames.at(-1)).toMatchObject({ type: 'bind.start', payload: { teamId: 'T1', purpose: 'communications' } });
    receive(makeBindUpdate({ state: 'pending', purpose: 'communications', authorizeUrl: 'https://example.test/oauth', slackUserId: null, slackUserName: null, message: null }));
    expect(manager.snapshot().pendingBind?.purpose).toBe('communications');
    receive(makeBindUpdate({ ...row, state: 'confirmed', purpose: 'communications', message: null }));
    expect(manager.snapshot().bindings[0].displaced).toBe(true);
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled: true }] }));
    expect(manager.getSlackToolAvailability().bound).toBe(true);
  });

  it('迟到的删除回包不能移除已经恢复的 Bot 接收行', async () => {
    const { manager, frames, receive } = communicationsHarness();
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled: true }] }));
    const removal = manager.revokeTeam('T1');
    const request = frames.at(-1)!;
    if (request.type !== 'tool.request') throw new Error('unreachable');
    receive(makeBindState({ bindings: [row], communications: [{ ...row, enabled: true }] }));
    receive(makeToolResponse({ replyTo: request.payload.requestId, ok: true, result: { removed: true } }));
    expect(await removal).toBe(true);
    expect(manager.snapshot().bindings[0]).toMatchObject({ ...row, displaced: false });
  });

  it('旧身份的迟到失败不能给新身份打开 OAuth', async () => {
    const { manager, frames, receive } = communicationsHarness();
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled: false }] }));
    const enabling = manager.setSlackCommunications('T1', true);
    const request = frames.at(-1)!;
    if (request.type !== 'tool.request') throw new Error('unreachable');
    receive(makeBindState({ bindings: [], communications: [{ ...row, slackUserId: 'U2', enabled: true }] }));
    receive(makeToolResponse({ replyTo: request.payload.requestId, ok: false, error: { code: 'NOT_BOUND', message: 'changed' } }));
    expect((await enabling).ok).toBe(false);
    expect(frames.some((f) => f.type === 'bind.start')).toBe(false);
  });

  it('旧 server 不可开启通讯模式，也不相信多余的通讯快照字段', async () => {
    const { manager, frames, receive } = communicationsHarness(['slack-tools', 'multi-team']);
    receive(makeBindState({ bindings: [], communications: [{ ...row, enabled: true }] }));
    expect(manager.getSlackToolAvailability().bound).toBe(false);
    expect(await manager.setSlackCommunications('T1', true)).toMatchObject({ ok: false, error: { code: 'SERVER_TOO_OLD' } });
    expect(frames.some((f) => f.type === 'bind.start')).toBe(false);
  });
});

describe('Slack 网关工具代理(tool.request/tool.response)', () => {
  async function connectWithTools(opts: {
    features?: string[];
    confirmed?: boolean;
    toolTimeoutMs?: number;
  }) {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, workspaces: WORKSPACES });
    const manager = makeManager(store, {
      ...(opts.toolTimeoutMs !== undefined ? { toolTimeoutMs: opts.toolTimeoutMs } : {}),
    });
    cleanups.push(() => manager.dispose());

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'mock', features: opts.features ?? [HOOK_FEATURE_SLACK_TOOLS] }),
      ),
    );
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');
    if (opts.confirmed !== false) {
      sock.send(
        serializeHookMessage(
          makeBindUpdate({
            state: 'confirmed',
            slackUserId: 'U1',
            slackUserName: 'tester',
            message: null,
          }),
        ),
      );
      await expect
        .poll(() => manager.snapshot().binding?.state, { timeout: 3000 })
        .toBe('confirmed');
    }
    return { manager, sock, server };
  }

  it('成功往返: tool.request 携带 tool/args, replyTo 配对 resolve 结果', async () => {
    const { manager, sock, server } = await connectWithTools({});
    const pending = manager.callSlackTool('callTool', { name: 'search', arguments: { q: 'x' } });
    const req = await server.waitFor('tool.request');
    if (req.type !== 'tool.request') throw new Error('unreachable');
    expect(req.payload.tool).toBe('callTool');
    expect(req.payload.args).toEqual({ name: 'search', arguments: { q: 'x' } });
    sock.send(
      serializeHookMessage(
        makeToolResponse({ replyTo: req.payload.requestId, ok: true, result: { hit: 1 } }),
      ),
    );
    expect(await pending).toEqual({ ok: true, result: { hit: 1 } });
    expect(manager.getSlackToolAvailability()).toMatchObject({
      connected: true,
      bound: true,
      serverSupportsTools: true,
    });
  });

  it('server 侧结构化错误透传(code/message 原样)', async () => {
    const { manager, sock, server } = await connectWithTools({});
    const pending = manager.callSlackTool('listTools');
    const req = await server.waitFor('tool.request');
    if (req.type !== 'tool.request') throw new Error('unreachable');
    sock.send(
      serializeHookMessage(
        makeToolResponse({
          replyTo: req.payload.requestId,
          ok: false,
          error: { code: 'NO_USER_TOKEN', message: '需重新授权' },
        }),
      ),
    );
    const r = await pending;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toEqual({ code: 'NO_USER_TOKEN', message: '需重新授权' });
  });

  it('SERVER_TOO_OLD: welcome 未宣告 slack-tools 时短路, 不发帧', async () => {
    const { manager, server } = await connectWithTools({ features: [] });
    const r = await manager.callSlackTool('status');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('SERVER_TOO_OLD');
    expect(server.frames.some((f) => f.type === 'tool.request')).toBe(false);
  });

  it('NOT_BOUND: 未绑定时短路, 不发帧', async () => {
    const { manager, server } = await connectWithTools({ confirmed: false });
    const r = await manager.callSlackTool('status');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_BOUND');
    expect(server.frames.some((f) => f.type === 'tool.request')).toBe(false);
  });

  it('HOOK_NOT_CONNECTED: 未连接时短路', async () => {
    const store = memoryStore({ url: 'ws://127.0.0.1:1', enabled: false });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());
    const r = await manager.callSlackTool('status');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('HOOK_NOT_CONNECTED');
  });

  it('TIMEOUT: server 不应答时按注入超时收口; 迟到应答静默丢弃', async () => {
    const { manager, sock, server } = await connectWithTools({ toolTimeoutMs: 60 });
    const pending = manager.callSlackTool('listTools');
    const req = await server.waitFor('tool.request');
    if (req.type !== 'tool.request') throw new Error('unreachable');
    const r = await pending;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('TIMEOUT');
    sock.send(
      serializeHookMessage(
        makeToolResponse({ replyTo: req.payload.requestId, ok: true, result: 1 }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it('断线 drain: 在途请求 resolve HOOK_NOT_CONNECTED; 能力保留到下一次 welcome 覆盖', async () => {
    const { manager, sock, server } = await connectWithTools({});
    const pending = manager.callSlackTool('listTools');
    await server.waitFor('tool.request');
    sock.close();
    const r = await pending;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('HOOK_NOT_CONNECTED');
    expect(manager.getSlackToolAvailability()).toMatchObject({
      connected: false,
      serverSupportsTools: true,
    });
  });
});

describe('多 workspace 绑定(multi-team)', () => {
  const T1 = { teamId: 'T1', teamName: 'acme', slackUserId: 'U1', slackUserName: 'devuser' };
  const T2 = { teamId: 'T2', teamName: 'sideproj', slackUserId: 'U2', slackUserName: 'lizi2' };

  async function connectMulti(opts?: {
    managerOverrides?: Partial<HookControlManagerDeps>;
    features?: string[];
  }) {
    const { wss, url } = await startServer();
    const store = memoryStore({ url });
    const manager = makeManager(store, opts?.managerOverrides ?? {});
    cleanups.push(() => manager.dispose());
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({
          serverName: 'mock-multi',
          features: opts?.features ?? [HOOK_FEATURE_MULTI_TEAM],
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');
    return { manager, store, sock, server, wss, url };
  }

  it('hello 声明 multi-team 能力; bind.state 快照整体对齐 + 写本地缓存 + legacy binding 映射', async () => {
    const { manager, store, sock, server } = await connectMulti();
    const hello = server.frames.find((f) => f.type === 'hello');
    if (hello?.type !== 'hello') throw new Error('unreachable');
    expect(hello.payload.features).toContain(HOOK_FEATURE_MULTI_TEAM);

    sock.send(serializeHookMessage(makeBindState({ bindings: [T1, T2] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(2);
    const snap = manager.snapshot();
    expect(snap.serverMultiTeam).toBe(true);
    expect(snap.bindings).toEqual([
      { ...T1, displaced: false },
      { ...T2, displaced: false },
    ]);
    expect(snap.binding).toMatchObject({
      state: 'confirmed',
      slackUserId: 'U1',
      teamName: 'acme',
    });
    expect(store.get().bindingsCache).toEqual([T1, T2]);
  });

  it('multi-team welcome 未绑定不镜像；bind.state 出现活跃行才镜像', async () => {
    const mirrored: string[] = [];
    const { sock } = await connectMulti({
      managerOverrides: {
        onHookReadyForPrefsMirror: (provider) => mirrored.push(provider),
      },
    });
    expect(mirrored).toEqual([]);
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1] })));
    await expect.poll(() => mirrored.length, { timeout: 3000 }).toBe(1);
    expect(mirrored).toEqual(['slack']);
  });

  it('addBinding: 发空 bind.start, pending 落 pendingBind 并弹浏览器; confirmed(teamId) upsert 行 + 清 pendingBind', async () => {
    const opened: string[] = [];
    const { manager, sock, server } = await connectMulti({
      managerOverrides: { openExternalUrl: (u) => opened.push(u) },
    });
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(1);

    expect(manager.addBinding()).toBe(true);
    const bind = await server.waitFor('bind.start');
    if (bind.type !== 'bind.start') throw new Error('unreachable');
    expect(bind.payload.teamId).toBeUndefined();
    expect(manager.snapshot().pendingBind?.state).toBe('pending');

    const authorizeUrl = 'https://slack.example.com/authorize?state=add';
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'pending',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl,
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().pendingBind?.authorizeUrl, { timeout: 3000 })
      .toBe(authorizeUrl);
    expect(opened).toEqual([authorizeUrl]);
    expect(manager.addBinding()).toBe(true);
    expect(server.frames.filter((f) => f.type === 'bind.start')).toHaveLength(1);

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U2',
          slackUserName: 'lizi2',
          message: null,
          teamId: 'T2',
          teamName: 'sideproj',
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(2);
    expect(manager.snapshot().pendingBind).toBeNull();
    expect(manager.snapshot().bindings[1]).toEqual({ ...T2, displaced: false });
  });

  it('rebindTeam: bind.start 带 teamId(pin 授权页)', async () => {
    const { manager, sock, server } = await connectMulti();
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(1);
    expect(manager.rebindTeam('T1')).toBe(true);
    const bind = await server.waitFor('bind.start');
    if (bind.type !== 'bind.start') throw new Error('unreachable');
    expect(bind.payload.teamId).toBe('T1');
    expect(manager.snapshot().pendingBind).toMatchObject({ state: 'pending', teamId: 'T1' });
  });

  it('重连/重启后回放带 teamId 的终止态: intent 回退为 add, 不被误判为定向重绑', async () => {
    const { manager, sock } = await connectMulti();
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(1);
    expect(manager.snapshot().pendingBind).toBeNull();

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'denied',
          slackUserId: null,
          slackUserName: null,
          message: 'user cancelled',
          teamId: 'T1',
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().pendingBind?.state, { timeout: 3000 })
      .toBe('denied');
    expect(manager.snapshot().pendingBind?.intent).toBe('add');
    expect(manager.snapshot().pendingBind?.teamId).toBe('T1');
  });

  it('revoked(teamId, reason=superseded): 行保留标注 displaced, 不弹开关不掉线', async () => {
    const { manager, store, sock } = await connectMulti();
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1, T2] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(2);

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'revoked',
          slackUserId: null,
          slackUserName: null,
          message: '已在另一台设备绑定',
          teamId: 'T1',
          reason: 'superseded',
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().bindings.find((b) => b.teamId === 'T1')?.displaced, {
        timeout: 3000,
      })
      .toBe(true);
    expect(manager.snapshot().bindings.find((b) => b.teamId === 'T2')?.displaced).toBe(false);
    expect(store.get().enabled).toBe(true);
    expect(manager.snapshot().status).toBe('connected');
  });

  it('revoked(teamId, 无 reason): 行直接移除', async () => {
    const { manager, sock } = await connectMulti();
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1, T2] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(2);
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'revoked',
          slackUserId: null,
          slackUserName: null,
          message: null,
          teamId: 'T1',
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(1);
    expect(manager.snapshot().bindings[0].teamId).toBe('T2');
  });

  it('revokeTeam: 发 bind.revoke{teamId} 并乐观移除; displaced 行删除 = 仅清本地', async () => {
    const { manager, store, sock, server } = await connectMulti();
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1, T2] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(2);

    expect(manager.revokeTeam('T1')).toBe(true);
    const revoke = await server.waitFor('bind.revoke');
    if (revoke.type !== 'bind.revoke') throw new Error('unreachable');
    expect(revoke.payload.teamId).toBe('T1');
    expect(manager.snapshot().bindings.map((b) => b.teamId)).toEqual(['T2']);
    expect(store.get().bindingsCache.map((b) => b.teamId)).toEqual(['T2']);

    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'revoked',
          slackUserId: null,
          slackUserName: null,
          message: null,
          teamId: 'T2',
          reason: 'superseded',
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().bindings.find((b) => b.teamId === 'T2')?.displaced, {
        timeout: 3000,
      })
      .toBe(true);
    const framesBefore = server.frames.filter((f) => f.type === 'bind.revoke').length;
    expect(manager.revokeTeam('T2')).toBe(true);
    expect(manager.snapshot().bindings).toEqual([]);
    expect(store.get().bindingsCache).toEqual([]);
    await new Promise((r) => setTimeout(r, 30));
    expect(server.frames.filter((f) => f.type === 'bind.revoke')).toHaveLength(framesBefore);
  });

  it('cancelPendingBind: 本地清 pendingBind + 发 bind.revoke{pendingOnly}', async () => {
    const { manager, sock, server } = await connectMulti({
      managerOverrides: { openExternalUrl: () => {} },
    });
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(1);
    manager.addBinding();
    await server.waitFor('bind.start');
    expect(manager.snapshot().pendingBind?.state).toBe('pending');

    expect(manager.cancelPendingBind()).toBe(true);
    expect(manager.snapshot().pendingBind).toBeNull();
    const revoke = await server.waitFor('bind.revoke');
    if (revoke.type !== 'bind.revoke') throw new Error('unreachable');
    expect(revoke.payload.pendingOnly).toBe(true);
    expect(revoke.payload.teamId ?? null).toBeNull();
  });

  it('关开关(multi-team): 不发全量 bind.revoke, 绑定保留, 重开秒恢复', async () => {
    const gateChanges: boolean[] = [];
    const { manager, store, sock, server } = await connectMulti({
      features: [HOOK_FEATURE_MULTI_TEAM, HOOK_FEATURE_SLACK_TOOLS],
      managerOverrides: {
        onSlackToolProviderEnabledChanged: (enabled) => gateChanges.push(enabled),
      },
    });
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1, T2] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(2);
    expect(gateChanges).toEqual([true]);

    manager.revokeAndDisconnect();
    manager.setProviderEnabled('slack', false);
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('disabled');
    expect(gateChanges).toEqual([true, false]);
    expect(server.frames.some((f) => f.type === 'bind.revoke')).toBe(false);
    expect(manager.snapshot().bindings).toHaveLength(2);
    expect(store.get().bindingsCache).toHaveLength(2);
  });

  it('本地缓存 diff: 服务端快照缺失的 team 生成 displaced 行(离线期间被顶)', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, bindingsCache: [T1, T2] });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());
    expect(manager.snapshot().bindings).toHaveLength(2);

    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(
      serializeHookMessage(
        makeWelcome({ serverName: 'mock', features: [HOOK_FEATURE_MULTI_TEAM] }),
      ),
    );
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    sock.send(serializeHookMessage(makeBindState({ bindings: [T2] })));
    await expect
      .poll(() => manager.snapshot().bindings.find((b) => b.teamId === 'T1')?.displaced, {
        timeout: 3000,
      })
      .toBe(true);
    expect(manager.snapshot().bindings.find((b) => b.teamId === 'T2')?.displaced).toBe(false);
    expect(
      store
        .get()
        .bindingsCache.map((b) => b.teamId)
        .sort(),
    ).toEqual(['T1', 'T2']);
  });

  it('老 server 回落: welcome 无 multi-team 时清掉缓存行, 多绑定动作全部拒绝', async () => {
    const { wss, url } = await startServer();
    const store = memoryStore({ url, bindingsCache: [T1] });
    const manager = makeManager(store);
    cleanups.push(() => manager.dispose());
    const connPromise = once(wss, 'connection') as Promise<[ServerSocket]>;
    manager.sync();
    const [sock] = await connPromise;
    const server = collectFrames(sock);
    await server.waitFor('hello');
    sock.send(serializeHookMessage(makeWelcome({ serverName: 'mock-old', features: [] })));
    await expect.poll(() => manager.snapshot().status, { timeout: 3000 }).toBe('connected');

    expect(manager.snapshot().serverMultiTeam).toBe(false);
    expect(manager.snapshot().bindings).toEqual([]);
    expect(store.get().bindingsCache).toEqual([]);
    expect(manager.addBinding()).toBe(false);
    expect(manager.rebindTeam('T1')).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(server.frames.some((f) => f.type === 'bind.start')).toBe(false);
  });

  it('armAutoBind + 空 bind.state: 延迟窗后自动发起首绑(server 无 pending 回放)', async () => {
    const opened: string[] = [];
    const { manager, sock, server } = await connectMulti({
      managerOverrides: { openExternalUrl: (u) => opened.push(u) },
    });
    manager.armAutoBind();
    sock.send(serializeHookMessage(makeBindState({ bindings: [] })));
    const bind = await server.waitFor('bind.start');
    expect(bind.type).toBe('bind.start');
    const authorizeUrl = 'https://slack.example.com/authorize?state=first';
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'pending',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl,
        }),
      ),
    );
    await expect.poll(() => opened, { timeout: 3000 }).toEqual([authorizeUrl]);
  });

  it('armAutoBind + 空 bind.state 后紧跟 pending 回放: 重新发起换新链接, 不用旧链接弹浏览器', async () => {
    const opened: string[] = [];
    let resolveOpened!: () => void;
    const openedPromise = new Promise<void>((resolve) => {
      resolveOpened = resolve;
    });
    const { manager, sock, server } = await connectMulti({
      managerOverrides: {
        openExternalUrl: (u) => {
          opened.push(u);
          resolveOpened();
        },
      },
    });
    vi.useFakeTimers();
    try {
      manager.armAutoBind();
      sock.send(serializeHookMessage(makeBindState({ bindings: [] })));
      sock.send(
        serializeHookMessage(
          makeBindUpdate({
            state: 'pending',
            slackUserId: null,
            slackUserName: null,
            message: null,
            authorizeUrl: 'https://slack.example.com/authorize?state=stale',
          }),
        ),
      );
      await server.waitFor('bind.start');
      expect(opened).toEqual([]);
      const freshUrl = 'https://slack.example.com/authorize?state=fresh';
      sock.send(
        serializeHookMessage(
          makeBindUpdate({
            state: 'pending',
            slackUserId: null,
            slackUserName: null,
            message: null,
            authorizeUrl: freshUrl,
          }),
        ),
      );
      await openedPromise;
      expect(opened).toEqual([freshUrl]);
      await vi.advanceTimersByTimeAsync(5);
      expect(server.frames.filter((f) => f.type === 'bind.start')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('首绑终止态(denied): 开关弹回后快照保留 pendingBind 终止态(设置页兜底行数据源)', async () => {
    const { manager, store, sock, server } = await connectMulti();
    manager.armAutoBind();
    sock.send(serializeHookMessage(makeBindState({ bindings: [] })));
    await server.waitFor('bind.start');
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'pending',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: 'https://slack.example.com/authorize?state=x',
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().pendingBind?.state, { timeout: 3000 })
      .toBe('pending');
    sock.send(
      serializeHookMessage(
        makeBindUpdate({ state: 'denied', slackUserId: null, slackUserName: null, message: null }),
      ),
    );
    await expect.poll(() => store.get().enabled, { timeout: 3000 }).toBe(false);
    const snap = manager.snapshot();
    expect(snap.pendingBind?.state).toBe('denied');
    expect(snap.bindings).toEqual([]);
  });

  it('添加流授权落在已绑定 team: 合成 already-bound 终止态提示; 指定 team 重绑不提示', async () => {
    const { manager, sock, server } = await connectMulti();
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(1);

    expect(manager.addBinding()).toBe(true);
    await server.waitFor('bind.start');
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'devuser',
          message: null,
          teamId: 'T1',
          teamName: 'acme',
        }),
      ),
    );
    await expect
      .poll(() => manager.snapshot().pendingBind?.reason, { timeout: 3000 })
      .toBe('already-bound');
    const snap = manager.snapshot();
    expect(snap.pendingBind?.state).toBe('failed');
    expect(snap.pendingBind?.teamId).toBe('T1');
    expect(snap.bindings).toHaveLength(1);

    expect(manager.cancelPendingBind()).toBe(true);
    expect(manager.rebindTeam('T1')).toBe(true);
    await expect
      .poll(() => server.frames.filter((f) => f.type === 'bind.start').length, { timeout: 3000 })
      .toBe(2);
    sock.send(
      serializeHookMessage(
        makeBindUpdate({
          state: 'confirmed',
          slackUserId: 'U1',
          slackUserName: 'devuser',
          message: null,
          teamId: 'T1',
          teamName: 'acme',
        }),
      ),
    );
    await expect.poll(() => manager.snapshot().pendingBind, { timeout: 3000 }).toBeNull();
    expect(manager.snapshot().bindings).toHaveLength(1);
  });

  it('tool.request 携带 teamId; bound 判据 = 存在可用绑定(无需 legacy confirmed)', async () => {
    const { manager, sock, server } = await connectMulti({
      features: [HOOK_FEATURE_MULTI_TEAM, HOOK_FEATURE_SLACK_TOOLS],
    });
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1, T2] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(2);
    expect(manager.getSlackToolAvailability()).toMatchObject({
      bound: true,
      multiTeam: true,
      bindings: [
        { teamId: 'T1', teamName: 'acme' },
        { teamId: 'T2', teamName: 'sideproj' },
      ],
    });

    const pending = manager.callSlackTool('callTool', { name: 'search' }, 'T2');
    const req = await server.waitFor('tool.request');
    if (req.type !== 'tool.request') throw new Error('unreachable');
    expect(req.payload.teamId).toBe('T2');
    sock.send(
      serializeHookMessage(
        makeToolResponse({ replyTo: req.payload.requestId, ok: true, result: 1 }),
      ),
    );
    expect(await pending).toEqual({ ok: true, result: 1 });

    const pending2 = manager.callSlackTool('status');
    const req2 = await new Promise<HookMessage>((resolve) => {
      const check = (): void => {
        const hits = server.frames.filter((f) => f.type === 'tool.request');
        if (hits.length >= 2) resolve(hits[1]);
        else setTimeout(check, 10);
      };
      check();
    });
    if (req2.type !== 'tool.request') throw new Error('unreachable');
    expect('teamId' in req2.payload).toBe(false);
    sock.send(
      serializeHookMessage(
        makeToolResponse({ replyTo: req2.payload.requestId, ok: true, result: 2 }),
      ),
    );
    expect(await pending2).toEqual({ ok: true, result: 2 });
  });

  it('prefs.set 携带 teamId(multi-team 下偏好归属)', async () => {
    const { manager, sock, server } = await connectMulti();
    sock.send(serializeHookMessage(makeBindState({ bindings: [T1] })));
    await expect.poll(() => manager.snapshot().bindings.length, { timeout: 3000 }).toBe(1);

    const promise = manager.setWorkspacePrefs('xdmaker', { effort: 'low' }, 'T1');
    const set = await server.waitFor('prefs.set');
    if (set.type !== 'prefs.set') throw new Error('unreachable');
    expect(set.payload.teamId).toBe('T1');
    expect(set.payload.effort).toBe('low');
    sock.send(
      serializeHookMessage(
        makePrefsState({ replyTo: set.payload.requestId, bound: true, prefs: [] }),
      ),
    );
    await expect(promise).resolves.toEqual({ bound: true, prefs: [] });
  });
});


describe('store Feishu multi-account manager', () => {
  const second: ProviderBindStatusPayload = { ...FEISHU_CONFIRMED, bindingId: 'binding-feishu-2', principalId: 'ou_second',
    principalName: 'Second User', tenantKey: 'tenant-b', actions: ['revoke', 'select_device'] };
  const features = [...FEISHU_FEATURES, HOOK_FEATURE_FEISHU_STORE_MULTI_BIND];
  it('updates only known working computer display while an additional account authorizes', () => {
    const mirror = vi.fn();
    const { manager, transports, sent } = feishuLaneHarness({ onHookReadyForPrefsMirror: mirror }, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    const first = { ...FEISHU_CONFIRMED, workingDevice: { name: 'Office PC', isCurrent: false },
      appInfo: { appId: FEISHU_CONFIRMED.scopeId!, brand: 'feishu' as const, appType: 'store' as const,
        botName: 'Cindy', organization: null, tenantName: 'Feishu Acme' } };
    opts.onMessage(makeProviderBindState({ ...first, bindings: [first, second] }), () => true);
    expect(manager.snapshot().feishu.bindings?.[0]?.workingDevice).toEqual(first.workingDevice);
    expect(manager.snapshot().feishu.bindings?.[0]?.tenantName).toBe('Feishu Acme');
    manager.providerBindStart('feishu');
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('start missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'new-auth' }), () => true);
    mirror.mockClear(); const count = sent.length;
    const update = { requestId: 'other-computer-changed', provider: 'feishu' as const, bindingId: first.bindingId!, ok: true,
      workingDevice: { name: 'This PC', isCurrent: true } };
    opts.onMessage(makeProviderBindSelection(update), () => true);
    opts.onMessage(makeProviderBindSelection({ ...update, bindingId: 'foreign-binding' }), () => true);
    expect(manager.snapshot().feishu.binding).toMatchObject({ state: 'pending', attemptId: 'new-auth' });
    expect(manager.snapshot().feishu.bindings?.[0]?.workingDevice).toEqual(update.workingDevice);
    expect(manager.snapshot().feishu.bindings).toHaveLength(2);
    expect(manager.snapshot().feishu.bindings?.[1]?.workingDevice).toBeUndefined();
    expect(sent).toHaveLength(count); expect(mirror).not.toHaveBeenCalled();
  });

  it('keeps nameless confirmed bindings in the cache and preserves their first-account position', () => {
    const { manager, transports, store } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    const nameless = { ...FEISHU_CONFIRMED, scopeName: null };
    opts.onMessage(makeProviderBindState({ ...nameless, bindings: [nameless, second] }), () => true);
    expect(store.get().feishuBindingsCache?.map((row) => row.bindingId)).toEqual([nameless.bindingId, second.bindingId]);
    expect(store.get().feishuBindingCache).toMatchObject({ bindingId: nameless.bindingId, scopeName: null });
  });

  it('accepts a re-linked identity only with the exact current attempt and clears its tombstone', () => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, second] }), () => true);
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, state: 'revoked', reason: 'user-revoked' }), () => true);
    expect(manager.providerBindStart('feishu')).toBe(true);
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('start missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'relink' }), () => true);
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, completedAttemptId: 'older' }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.bindingId)).toEqual([second.bindingId]);
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, completedAttemptId: 'relink' }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.bindingId)).toEqual([second.bindingId, FEISHU_CONFIRMED.bindingId]);
    opts.onWelcome?.({ serverName: 'store', features });
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, second] }), () => true);
    expect(manager.snapshot().feishu.bindings).toHaveLength(2);
  });

  it.each(['before-cancel-reply', 'after-cancel-reply', 'after-disconnect'] as const)('reconciles an exact authorization completion %s', (delivery) => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    manager.providerBindStart('feishu');
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('start missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'cancel-race' }), () => true);
    expect(manager.providerBindCancel('feishu')).toBe(true);
    const cancel = sent.findLast((frame) => frame.type === 'provider.bind.cancel')!;
    if (cancel.type !== 'provider.bind.cancel') throw new Error('cancel missing');
    if (delivery === 'after-cancel-reply') opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING,
      state: 'failed', reason: 'cancelled', replyTo: cancel.payload.requestId, attemptId: 'cancel-race',
      connectUrl: null, bindCode: null, expiresAt: null, actions: ['retry'] }), () => true);
    if (delivery === 'after-disconnect') {
      opts.onStatus('connecting', null);
      opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
      opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    }
    opts.onMessage(makeProviderBindUpdate({ ...second, completedAttemptId: 'older' }), () => true);
    expect(manager.snapshot().feishu.bindings).toHaveLength(1);
    opts.onMessage(makeProviderBindUpdate({ ...second, completedAttemptId: 'cancel-race' }), () => true);
    expect(manager.snapshot().feishu.bindings).toHaveLength(delivery === 'after-disconnect' ? 1 : 2);
    expect(manager.snapshot().feishu.enabled).toBe(true);
  });

  it('authorizes each identity, delegates shared defaults to the store server, and clears hot state at the Cindy account boundary', async () => {
    const notifyProviderPrefs = vi.fn();
    const { manager, transports, sent } = feishuLaneHarness({ notifyProviderPrefs }, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, second] }), () => true);
    for (const [principalId, expected] of [['ou_user', true], ['ou_second', true], ['ou_unlinked', false]] as const) {
      const replies: HookMessage[] = [];
      opts.onMessage(makeQueryRequest({ queryId: principalId, kind: 'workspaces', recipient: { scopeId: 'cli_a000000000000001', principalId } }),
        (frame) => { replies.push(frame); return true; });
      await vi.waitFor(() => expect(replies).toHaveLength(1), { interval: 1 });
      expect(replies[0]).toMatchObject({ type: 'query.response', payload: { ok: expected } });
    }
    const writing = manager.setProviderWorkspacePrefs('feishu', 'chat', { model: 'store-model' });
    const request = sent.findLast((frame) => frame.type === 'provider.prefs.set')!;
    if (request.type !== 'provider.prefs.set') throw new Error('prefs request missing');
    expect(request.payload.bindingId).toBe(FEISHU_CONFIRMED.bindingId);
    opts.onMessage(makeProviderPrefsState({ provider: 'feishu', bindingId: request.payload.bindingId, scopeId: null,
      replyTo: request.payload.requestId, bound: true, prefs: [] }), () => true);
    await writing;
    opts.onMessage(makeProviderPrefsState({ provider: 'feishu', bindingId: second.bindingId!, scopeId: null,
      replyTo: null, bound: true, prefs: [] }), () => true);
    expect(notifyProviderPrefs).not.toHaveBeenCalled();
    opts.onMessage(makeProviderPrefsState({ provider: 'feishu', bindingId: FEISHU_CONFIRMED.bindingId!, scopeId: null,
      replyTo: null, bound: true, prefs: [] }), () => true);
    expect(notifyProviderPrefs).toHaveBeenCalledOnce();
    await manager.deactivateAccount();
    expect(manager.snapshot().feishu.bindings).toEqual([]);
    expect(manager.snapshot().feishu.binding).toBeNull();
  });

  it('keeps revocations across repeated hello and stale snapshots of the same application', () => {
    const { manager, transports } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, second] }), () => true);
    opts.onMessage(makeProviderBindUpdate({ ...second, state: 'revoked', reason: 'user-revoked' }), () => true);
    opts.onWelcome?.({ serverName: 'store', features });
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    opts.onMessage(makeProviderBindUpdate(second), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user']);
  });

  it('keeps another account selection alive while unlinking one identity', async () => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, second] }), () => true);
    const selecting = manager.providerBindSelect('feishu', second.bindingId!);
    const result = selecting.then(() => 'selected', () => 'cancelled');
    const request = sent.findLast((frame) => frame.type === 'provider.bind.select')!;
    if (request.type !== 'provider.bind.select') throw new Error('selection missing');
    manager.providerBindRevoke('feishu', FEISHU_CONFIRMED.bindingId!);
    opts.onMessage(makeProviderBindSelection({ ...request.payload, ok: true }), () => true);
    expect(await result).toBe('selected');
  });

  it.each(['before', 'after'] as const)('rejects an offline-unlinked identity confirmed %s the reconnect snapshot without extra requests', (delivery) => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, second] }), () => true);
    manager.providerBindStart('feishu');
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('link missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'offline-attempt' }), () => true);
    opts.onStatus('connecting', null);
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    const frameCount = sent.length;
    const lateConfirmation = makeProviderBindUpdate({ ...second, completedAttemptId: 'offline-attempt' });
    if (delivery === 'before') opts.onMessage(lateConfirmation, () => true);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    opts.onMessage(lateConfirmation, () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user']);
    expect(sent).toHaveLength(frameCount);
    expect(manager.providerBindStart('feishu')).toBe(true);
  });

  it.each(['before', 'after'] as const)('invalidates an unseen authorization on active rebuild before its late confirmation arrives %s the snapshot', (delivery) => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const original = transports[0]!;
    original.onWelcome?.({ serverName: 'store', features }); original.onStatus('connected', null);
    original.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    manager.providerBindStart('feishu');
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('link missing');
    original.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'rebuild-attempt' }), () => true);
    manager.sync(); original.onStatus('stopped', null);
    const reconnected = transports[1]!;
    reconnected.onWelcome?.({ serverName: 'store', features }); reconnected.onStatus('connected', null);
    const frameCount = sent.length;
    const lateConfirmation = makeProviderBindUpdate({ ...second, completedAttemptId: 'rebuild-attempt' });
    if (delivery === 'before') reconnected.onMessage(lateConfirmation, () => true);
    reconnected.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    reconnected.onMessage(lateConfirmation, () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user']);
    expect(manager.snapshot().feishu.binding?.attemptId).not.toBe('rebuild-attempt');
    expect(sent).toHaveLength(frameCount);
    expect(manager.providerBindStart('feishu')).toBe(true);
  });

  it('retains an active authorization across hello but releases the channel after its cancelled attempt loses the last identity', () => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    manager.providerBindStart('feishu');
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('start missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'in-progress' }), () => true);
    opts.onWelcome?.({ serverName: 'store', features });
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    expect(manager.snapshot().feishu.binding?.attemptId).toBe('in-progress');
    expect(manager.providerBindCancel('feishu')).toBe(true);
    const cancel = sent.findLast((frame) => frame.type === 'provider.bind.cancel')!;
    if (cancel.type !== 'provider.bind.cancel') throw new Error('cancel missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: cancel.payload.requestId,
      state: 'failed', attemptId: 'in-progress', reason: 'cancelled', connectUrl: null, bindCode: null, expiresAt: null }), () => true);
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, state: 'revoked', reason: 'user-revoked' }), () => true);
    expect(manager.snapshot().feishu.bindings).toEqual([]);
    expect(manager.snapshot().feishu.enabled).toBe(false);
  });

  it.each([{ features: [] }, { features: FEISHU_FEATURES }])('invalidates store authorization when negotiated capabilities are lost: $features', ({ features: unavailableFeatures }) => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    manager.providerBindStart('feishu');
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('link missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'old-capability' }), () => true);
    opts.onWelcome?.({ serverName: 'store', features: unavailableFeatures });
    opts.onWelcome?.({ serverName: 'store', features });
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    opts.onMessage(makeProviderBindUpdate({ ...second, completedAttemptId: 'old-capability' }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user']);
    expect(manager.providerBindStart('feishu')).toBe(true);
  });

  it('records an unseen revocation so a delayed confirmation cannot restore that identity', () => {
    const { manager, transports } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    opts.onMessage(makeProviderBindUpdate({ ...second, state: 'revoked', reason: 'user-revoked' }), () => true);
    opts.onMessage(makeProviderBindUpdate({ ...second, completedAttemptId: 'old-append' }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user']);
  });

  it('accepts both durable revocations when account unlink requests overlap', () => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, second] }), () => true);
    for (const row of [FEISHU_CONFIRMED, second]) expect(manager.providerBindRevoke('feishu', row.bindingId!)).toBe(true);
    const requests = sent.filter((frame) => frame.type === 'provider.bind.revoke');
    for (const row of [FEISHU_CONFIRMED, second]) {
      const request = requests.find((frame) => frame.type === 'provider.bind.revoke' && frame.payload.bindingId === row.bindingId)!;
      if (request.type !== 'provider.bind.revoke') throw new Error('unlink missing');
      opts.onMessage(makeProviderBindUpdate({ ...row, replyTo: request.payload.requestId, state: 'revoked', reason: 'user-revoked' }), () => true);
    }
    expect(manager.snapshot().feishu.bindings).toEqual([]);
    expect(manager.snapshot().feishu.enabled).toBe(false);
  });

  it('keeps an optimistic new authorization when an older OAuth confirmation arrives first', () => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    expect(manager.providerBindStart('feishu')).toBe(true);
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('link missing');
    opts.onMessage(makeProviderBindUpdate({ ...second, completedAttemptId: 'previous-authorization' }), () => true);
    expect(manager.snapshot().feishu.binding?.state).toBe('pending');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'current-authorization' }), () => true);
    expect(manager.snapshot().feishu.binding).toMatchObject({ state: 'pending', attemptId: 'current-authorization' });
    expect(manager.snapshot().feishu.bindings).toHaveLength(1);
  });

  it('uses the existing link action to append, keeps both authorized, and revokes only the requested account', () => {
    const dispatcher = stubDispatcher();
    const { manager, transports, sent, dispose } = feishuLaneHarness({ dispatcher }, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED] }), () => true);
    expect(manager.providerBindStart('feishu')).toBe(true);
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('link request missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'append' }), () => true);
    opts.onMessage(makeTaskDispatch({ requestId: 'first-still-works', externalKey: 'feishu:dm:cli_a000000000000001:ou_user:g1',
      prompt: 'run', workspace: 'chat', source: { im: 'feishu' } }), () => true);
    expect(dispatcher.handleDispatch).toHaveBeenCalledOnce();
    opts.onMessage(makeProviderBindUpdate({ ...second, completedAttemptId: 'append' }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user', 'ou_second']);
    expect(manager.providerBindRevoke('feishu', second.bindingId!)).toBe(true);
    const revoke = sent.findLast((frame) => frame.type === 'provider.bind.revoke')!;
    if (revoke.type !== 'provider.bind.revoke') throw new Error('unlink missing');
    opts.onMessage(makeProviderBindUpdate({ ...second, replyTo: revoke.payload.requestId, state: 'revoked', reason: 'user-revoked' }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user']);
    expect(manager.snapshot().feishu.enabled).toBe(true);
    expect(dispose).not.toHaveBeenCalled();
    const rejected: HookMessage[] = [];
    opts.onMessage(makeTaskDispatch({ requestId: 'revoked-account', externalKey: 'feishu:dm:cli_a000000000000001:ou_second:g1',
      prompt: 'no', workspace: 'chat', source: { im: 'feishu' } }), (frame) => { rejected.push(frame); return true; });
    expect(rejected).toContainEqual(expect.objectContaining({ type: 'task.ack', payload: expect.objectContaining({ result: 'rejected' }) }));
  });

  it('merges early revocations and waits for a snapshot before granting an untracked identity', () => {
    const { manager, transports } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    const third = { ...second, bindingId: 'third', principalId: 'ou_third' };
    opts.onMessage(makeProviderBindUpdate({ ...second, state: 'revoked', reason: 'user-revoked' }), () => true);
    opts.onMessage(makeProviderBindUpdate(third), () => true);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, second] }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user']);
    opts.onMessage(makeProviderBindUpdate(second), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user']);
    opts.onWelcome?.({ serverName: 'store', features });
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, third] }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.principalId)).toEqual(['ou_user', 'ou_third']);
  });

  it('selects a specific account and keeps existing identities after cancelling another authorization', async () => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'store', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, bindings: [FEISHU_CONFIRMED, second] }), () => true);
    const selecting = manager.providerBindSelect('feishu', second.bindingId!);
    const select = sent.findLast((frame) => frame.type === 'provider.bind.select')!;
    if (select.type !== 'provider.bind.select') throw new Error('selection missing');
    expect(select.payload.bindingId).toBe(second.bindingId);
    opts.onMessage(makeProviderBindSelection({ ...select.payload, ok: true }), () => true); await selecting;
    expect(manager.providerBindStart('feishu')).toBe(true);
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('link missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'cancel-new' }), () => true);
    expect(manager.providerBindCancel('feishu')).toBe(true);
    const cancel = sent.findLast((frame) => frame.type === 'provider.bind.cancel')!;
    if (cancel.type !== 'provider.bind.cancel') throw new Error('cancel missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, connectUrl: null, bindCode: null, expiresAt: null,
      state: 'failed', reason: 'cancelled', replyTo: cancel.payload.requestId, attemptId: 'cancel-new' }), () => true);
    expect(manager.snapshot().feishu.bindings).toHaveLength(2);
    expect(manager.snapshot().feishu.enabled).toBe(true);
  });
});


describe('coexisting Feishu bot manager', () => {
  const features = [...FEISHU_FEATURES, HOOK_FEATURE_FEISHU_MULTI_APP];
  const org = { ...FEISHU_CONFIRMED, scopeId: 'cli_a000000000000002', bindingId: 'org-binding', principalId: 'org-user' };
  const app = { appId: 'cli_a000000000000001', brand: 'feishu' as const, appType: 'store' as const, botName: 'Cindy', organization: 'example' };
  const other = { ...app, appId: 'cli_a000000000000002', appType: 'self_built' as const, botName: 'Org Cindy' };
  const applications = [{ app, bindings: [FEISHU_CONFIRMED] }, { app: other, bindings: [org] }];
  it('withdraws every identity on an empty authoritative application snapshot', async () => {
    const dispatcher = stubDispatcher();
    const { manager, transports, sent } = feishuLaneHarness({ dispatcher }, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'coexist', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, applications }), () => true);
    const count = sent.length;
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, state: 'none', bindingId: null, principalId: null, principalName: null,
      scopeId: null, scopeName: null, remediationUrl: null, actions: [], applications: [], bindings: [] }), () => true);
    expect(manager.snapshot().feishu).toMatchObject({ available: false, applications: [], bindings: [], binding: { state: 'none' } });
    expect(manager.providerBindStart('feishu')).toBe(false); expect(sent).toHaveLength(count);
    const replies: HookMessage[] = [];
    opts.onMessage(makeQueryRequest({ queryId: 'empty-apps', kind: 'workspaces', recipient: { scopeId: 'cli_a000000000000001', principalId: 'ou_user' } }), (frame) => { replies.push(frame); return true; });
    await vi.waitFor(() => expect(replies).toHaveLength(1), { interval: 1 });
    expect(replies[0]).toMatchObject({ type: 'query.response', payload: { ok: false } });
    opts.onMessage(makeTaskDispatch({ requestId: 'empty-app-work', externalKey: 'feishu:dm:cli_a000000000000001:ou_user:g1', prompt: 'reject', workspace: 'chat', source: { im: 'feishu' } }), (frame) => { replies.push(frame); return true; });
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, applications }), () => true);
    expect(manager.snapshot().feishu).toMatchObject({ available: true, bindings: [{ bindingId: FEISHU_CONFIRMED.bindingId }, { bindingId: org.bindingId }] });
  });

  it('keeps permitted bots connected after the final identity is unlinked', () => {
    const { manager, transports, store } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'coexist', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, applications: [applications[0]!, { app: other, bindings: [] }] }), () => true);
    manager.providerBindRevoke('feishu', FEISHU_CONFIRMED.bindingId!);
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, state: 'revoked', reason: 'user-revoked' }), () => true);
    expect(store.get().feishuEnabled).toBe(true);
    expect(manager.snapshot().feishu).toMatchObject({ enabled: true, status: 'connected', bindings: [], applications: [app, other] });
    expect(manager.providerBindStart('feishu', 'cli_a000000000000002')).toBe(true);
  });

  it('keeps the projected app canonical when application ordering differs', async () => {
    const notifyProviderPrefs = vi.fn();
    const { manager, transports, sent, store } = feishuLaneHarness({ notifyProviderPrefs }, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'coexist', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, applications: [applications[1]!, applications[0]!] }), () => true);
    expect(manager.snapshot().feishu.applications).toEqual([other, app]);
    expect(manager.snapshot().feishu.binding?.bindingId).toBe(FEISHU_CONFIRMED.bindingId);
    expect(store.get().feishuBindingCache?.bindingId).toBe(FEISHU_CONFIRMED.bindingId);
    const reading = manager.getProviderWorkspacePrefs('feishu');
    const request = sent.findLast((frame) => frame.type === 'provider.prefs.get')!;
    if (request.type !== 'provider.prefs.get') throw new Error('prefs request missing');
    expect(request.payload.bindingId).toBe(FEISHU_CONFIRMED.bindingId);
    opts.onMessage(makeProviderPrefsState({ provider: 'feishu', bindingId: request.payload.bindingId, scopeId: null,
      replyTo: request.payload.requestId, bound: true, prefs: [] }), () => true);
    await reading;
    opts.onMessage(makeProviderBindState({ ...org, applications }), () => true);
    expect(manager.snapshot().feishu.binding?.bindingId).toBe(org.bindingId);
    expect(store.get().feishuBindingCache?.bindingId).toBe(org.bindingId);
    opts.onMessage(makeProviderPrefsState({ provider: 'feishu', bindingId: FEISHU_CONFIRMED.bindingId!, scopeId: null,
      replyTo: null, bound: true, prefs: [] }), () => true);
    expect(notifyProviderPrefs).not.toHaveBeenCalled();
    opts.onMessage(makeProviderPrefsState({ provider: 'feishu', bindingId: org.bindingId!, scopeId: null,
      replyTo: null, bound: true, prefs: [] }), () => true);
    expect(notifyProviderPrefs).toHaveBeenCalledOnce();
  });

  it('applies later app snapshots, preserves a live attempt and rejects removed app traffic', async () => {
    const dispatcher = stubDispatcher();
    const { manager, transports, sent } = feishuLaneHarness({ dispatcher }, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'coexist', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, applications }), () => true);
    expect(manager.providerBindStart('feishu', 'cli_a000000000000001')).toBe(true);
    const start = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (start.type !== 'provider.bind.start') throw new Error('start missing');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_PENDING, replyTo: start.payload.requestId, attemptId: 'kept-attempt' }), () => true);
    opts.onMessage(makeProviderBindState({ ...org, applications: [{ app, bindings: [] }, applications[1]!] }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.bindingId)).toEqual([org.bindingId]);
    expect(manager.snapshot().feishu.binding?.attemptId).toBe('kept-attempt');
    opts.onMessage(makeProviderBindState({ ...org, applications: [applications[1]!] }), () => true);
    expect(manager.snapshot().feishu.applications).toEqual([other]);
    expect(manager.snapshot().feishu.binding?.state).toBe('confirmed');
    opts.onMessage(makeProviderBindUpdate({ ...FEISHU_CONFIRMED, completedAttemptId: 'kept-attempt' }), () => true);
    const replies: HookMessage[] = [];
    opts.onMessage(makeQueryRequest({ queryId: 'removed-store', kind: 'workspaces', recipient: { scopeId: 'cli_a000000000000001', principalId: 'ou_user' } }),
      (frame) => { replies.push(frame); return true; });
    await vi.waitFor(() => expect(replies).toHaveLength(1), { interval: 1 });
    expect(replies[0]).toMatchObject({ type: 'query.response', payload: { ok: false } });
    opts.onMessage(makeTaskDispatch({ requestId: 'removed-app', externalKey: 'feishu:dm:cli_a000000000000001:ou_user:g1', prompt: 'reject',
      workspace: 'chat', source: { im: 'feishu' } }), (frame) => { replies.push(frame); return true; });
    expect(dispatcher.handleDispatch).not.toHaveBeenCalled();
    expect(replies).toContainEqual(expect.objectContaining({ type: 'task.ack', payload: expect.objectContaining({ result: 'rejected' }) }));
    expect(manager.providerBindStart('feishu', 'cli_a000000000000001')).toBe(false);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, applications }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.bindingId)).toEqual([FEISHU_CONFIRMED.bindingId, org.bindingId]);
    opts.onMessage(makeTaskDispatch({ requestId: 'restored-app', externalKey: 'feishu:dm:cli_a000000000000001:ou_user:g1', prompt: 'allow',
      workspace: 'chat', source: { im: 'feishu' } }), () => true);
    expect(dispatcher.handleDispatch).toHaveBeenCalledOnce();
  });

  it('authorizes both app identities and keeps the other bot active after one unlink', async () => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'coexist', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, applications }), () => true);
    expect(manager.snapshot().feishu.applications).toEqual([app, other]);
    for (const [scopeId, principalId, allowed] of [['cli_a000000000000001', 'ou_user', true], ['cli_a000000000000002', 'org-user', true], ['cli_a000000000000004', 'org-user', false]] as const) {
      const replies: HookMessage[] = [];
      opts.onMessage(makeQueryRequest({ queryId: scopeId, kind: 'workspaces', recipient: { scopeId, principalId } }),
        (frame) => { replies.push(frame); return true; });
      await vi.waitFor(() => expect(replies).toHaveLength(1), { interval: 1 });
      expect(replies[0]).toMatchObject({ type: 'query.response', payload: { ok: allowed } });
    }
    expect(manager.providerBindStart('feishu', 'cli_a000000000000002')).toBe(false);
    expect(manager.providerBindRevoke('feishu', org.bindingId!)).toBe(true);
    opts.onMessage(makeProviderBindUpdate({ ...org, state: 'revoked', reason: 'user-revoked' }), () => true);
    expect(manager.snapshot().feishu.bindings?.map((row) => row.bindingId)).toEqual([FEISHU_CONFIRMED.bindingId]);
    expect(manager.snapshot().feishu.enabled).toBe(true);
    expect(manager.providerBindStart('feishu', 'cli_a000000000000002')).toBe(true);
    const request = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (request.type !== 'provider.bind.start') throw new Error('start missing');
    expect(request.payload.scopeId).toBe('cli_a000000000000002');
    opts.onMessage(makeProviderBindUpdate({ ...org, bindingId: 'org-relinked', replyTo: request.payload.requestId }), () => true);
    expect(manager.snapshot().feishu.binding?.state).toBe('confirmed');
  });
  it('mirrors defaults when the legacy projection is unbound but another app is linked', () => {
    const ready = vi.fn();
    const { manager, transports } = feishuLaneHarness({ onHookReadyForPrefsMirror: ready }, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'coexist', features }); opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({ ...FEISHU_CONFIRMED, state: 'none', bindingId: null, principalId: null,
      principalName: null, actions: [], applications: [{ app, bindings: [] }, applications[1]!] }), () => true);
    expect(manager.snapshot().feishu.binding?.bindingId).toBe(org.bindingId);
    expect(ready).toHaveBeenCalledWith('feishu');
  });
  it('keeps a different bot authorization pending through snapshots and unrelated account updates', () => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync(); const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'coexist', features }); opts.onStatus('connected', null);
    const snapshot = { ...FEISHU_CONFIRMED, applications: [applications[0]!, { app: other, bindings: [] }] };
    opts.onMessage(makeProviderBindState(snapshot), () => true);
    manager.providerBindStart('feishu', 'cli_a000000000000002');
    const request = sent.findLast((frame) => frame.type === 'provider.bind.start')!;
    if (request.type !== 'provider.bind.start') throw new Error('start missing');
    const pending = { ...FEISHU_PENDING, scopeId: 'cli_a000000000000002', replyTo: request.payload.requestId, attemptId: 'org-attempt',
      connectUrl: FEISHU_PENDING.connectUrl!.replace('cli_a000000000000001', 'cli_a000000000000002') };
    opts.onMessage(makeProviderBindUpdate(pending), () => true);
    opts.onMessage(makeProviderBindUpdate(FEISHU_CONFIRMED), () => true);
    expect(manager.snapshot().feishu.binding?.attemptId).toBe('org-attempt');
    opts.onWelcome?.({ serverName: 'coexist', features });
    opts.onMessage(makeProviderBindState(snapshot), () => true);
    expect(manager.snapshot().feishu.binding?.attemptId).toBe('org-attempt');
    opts.onMessage(makeProviderBindUpdate({ ...org, completedAttemptId: 'org-attempt' }), () => true);
    expect(manager.snapshot().feishu.bindings).toHaveLength(2);
    expect(manager.snapshot().feishu.binding?.state).toBe('confirmed');
  });
});

describe('official Feishu group settings negotiation', () => {
  it.each([false, true])('coalesces list validation and keeps legacy lists (negotiated: %s)', async (supported) => {
    const { manager, transports, sent } = feishuLaneHarness({}, { feishuEnabled: true });
    manager.sync();
    const opts = transports[0]!;
    expect(opts.buildHello().features).toContain(HOOK_FEATURE_FEISHU_GROUP_VALIDATION);
    opts.onWelcome?.({ serverName: 'feishu', features: [
      ...FEISHU_FEATURES, HOOK_FEATURE_IM_OUTBOUND,
      ...(supported ? [HOOK_FEATURE_FEISHU_GROUP_VALIDATION] : []),
    ] });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    const appId = FEISHU_CONFIRMED.scopeId!;
    const validate = () => manager.validateFeishuGroups!(appId, 'ou_user', ['oc_gone', 'oc_kept']);
    const first = validate();
    const second = validate();
    const requests = sent.flatMap(frame =>
      frame.type === 'tool.request' && frame.payload.tool === FEISHU_GROUP_VALIDATE ? [frame.payload] : []);
    expect(requests).toHaveLength(supported ? 1 : 0);
    if (supported) {
      const request = requests[0]!;
      expect(request.args).toEqual({ scopeId: appId, principalId: 'ou_user', chatIds: ['oc_gone', 'oc_kept'] });
      opts.onMessage(makeToolResponse({
        replyTo: request.requestId, ok: true, result: { removedChatIds: ['oc_gone', 'oc_not_requested'] },
      }), () => true);
    }
    const expected = supported ? ['oc_gone'] : [];
    await expect(first).resolves.toEqual(expected);
    await expect(second).resolves.toEqual(expected);
    await expect(validate()).resolves.toEqual([]);
    expect(sent.filter(frame => frame.type === 'tool.request' && frame.payload.tool === FEISHU_GROUP_VALIDATE))
      .toHaveLength(supported ? 1 : 0);
  });

  it.each([false, true])('keeps default dispatch and tool routing (server supports settings: %s)', async (supported) => {
    const dispatcher = stubDispatcher();
    const { manager, transports, sent, store } = feishuLaneHarness({ dispatcher }, { feishuEnabled: true });
    store.observeFeishuGroup = vi.fn();
    manager.sync();
    const opts = transports[0]!;
    expect(opts.buildHello().features).toContain(HOOK_FEATURE_FEISHU_GROUP_SETTINGS);
    opts.onWelcome?.({ serverName: 'feishu', features: [
      ...FEISHU_FEATURES, HOOK_FEATURE_IM_OUTBOUND, HOOK_FEATURE_IM_OUTBOUND_V2,
      ...(supported ? [HOOK_FEATURE_FEISHU_GROUP_SETTINGS] : []),
    ] });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    const appId = FEISHU_CONFIRMED.scopeId!;
    for (const [index, group] of [
      { mentioned: true, repliedToBot: false, inThread: false },
      { mentioned: false, repliedToBot: true, inThread: false },
      { mentioned: false, repliedToBot: true, inThread: true },
    ].entries()) {
      const root = group.inThread ? 'om_root' : 'oc_group';
      const dispatch = makeTaskDispatch({
        requestId: 'message-' + index, externalKey: ['feishu', 'topic', appId, 'oc_group', root, 'ou_user', 'g1'].join(':'),
        prompt: 'Run task', workspace: 'chat',
        source: { im: 'feishu', ...(supported ? { feishuGroup: { ...group, chatId: 'oc_group', chatMode: 'group' } } : {}) },
      });
      opts.onMessage(dispatch, () => true);
      expect(dispatcher.handleDispatch).toHaveBeenLastCalledWith(expect.any(String), dispatch.payload, expect.any(Function), undefined, expect.any(Function));
    }
    expect(store.observeFeishuGroup).toHaveBeenCalledTimes(supported ? 3 : 0);
    expect(manager.snapshot().feishu.feishuGroupSettingsAvailable === true).toBe(supported);
    await Promise.resolve();
    const sync = sent.find(frame => frame.type === 'tool.request' && frame.payload.tool === FEISHU_GROUP_SETTINGS_SYNC);
    if (supported && sync?.type === 'tool.request') {
      expect(sync.payload.args).toEqual({ scopeId: appId, requireMention: false, allGroups: false, groupIds: [] });
      opts.onMessage(makeToolResponse({ replyTo: sync.payload.requestId, ok: true, result: {} }), () => true);
    } else {
      expect(sync !== undefined).toBe(supported);
    }
    const args = { bindingId: FEISHU_CONFIRMED.bindingId, chatId: 'oc_group', kind: 'group', threadId: 'om_other', replyToMessageId: 'om_chosen', text: 'hi' };
    const tool = manager.callOfficialImTool('feishu', IM_OUTBOUND_TOOL_SEND_MESSAGE, args);
    const outgoing = sent.findLast(frame => frame.type === 'tool.request')!;
    if (outgoing.type !== 'tool.request') throw new Error('Missing Feishu tool request');
    expect(outgoing.payload.args).toEqual(args);
    opts.onMessage(makeToolResponse({ replyTo: outgoing.payload.requestId, ok: true, result: {} }), () => true);
    expect(await tool).toMatchObject({ ok: true });
  });

  it('resends the local scope when this computer becomes the working computer', async () => {
    const appId = FEISHU_CONFIRMED.scopeId!;
    const { manager, transports, sent } = feishuLaneHarness({}, {
      feishuEnabled: true,
      feishuGroupSettings: { [appId]: { requireMention: true, alwaysUseThread: false, overrides: {} } },
    });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu', features: [...FEISHU_FEATURES, HOOK_FEATURE_FEISHU_GROUP_SETTINGS, HOOK_FEATURE_IM_OUTBOUND] });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    const checkSync = async () => {
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      const frame = sent.shift();
      if (frame?.type !== 'tool.request') throw new Error('Missing group settings sync');
      expect(frame.payload).toMatchObject({ tool: FEISHU_GROUP_SETTINGS_SYNC,
        args: { scopeId: appId, requireMention: true, allGroups: false, groupIds: [] } });
      opts.onMessage(makeToolResponse({ replyTo: frame.payload.requestId, ok: true, result: {} }), () => true);
    };
    await checkSync();
    opts.onMessage(makeProviderBindSelection({
      requestId: 'working-computer-changed', provider: 'feishu', bindingId: FEISHU_CONFIRMED.bindingId!,
      ok: true, workingDevice: { name: 'This computer', isCurrent: true },
    }), () => true);
    await checkSync();
  });

  it('keeps local Feishu group settings on a non-working computer until it becomes the working computer', async () => {
    const appId = FEISHU_CONFIRMED.scopeId!;
    const { manager, transports, sent } = feishuLaneHarness({}, {
      feishuEnabled: true,
      feishuGroupSettings: { [appId]: { requireMention: true, alwaysUseThread: false, overrides: {} } },
    });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu', features: [...FEISHU_FEATURES, HOOK_FEATURE_FEISHU_GROUP_SETTINGS, HOOK_FEATURE_IM_OUTBOUND] });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState({
      ...FEISHU_CONFIRMED,
      workingDevice: { name: 'Office PC', isCurrent: false },
    }), () => true);
    const syncFrames = () => sent.filter(frame => frame.type === 'tool.request' && frame.payload.tool === FEISHU_GROUP_SETTINGS_SYNC);
    await Promise.resolve();
    expect(syncFrames()).toHaveLength(0);
    await expect(manager.syncFeishuGroupSettings!(appId)).resolves.toMatchObject({ ok: true });
    expect(syncFrames()).toHaveLength(0);

    opts.onMessage(makeProviderBindSelection({
      requestId: 'working-computer-changed', provider: 'feishu', bindingId: FEISHU_CONFIRMED.bindingId!,
      ok: true, workingDevice: { name: 'This computer', isCurrent: true },
    }), () => true);
    await vi.waitFor(() => expect(syncFrames()).toHaveLength(1));
    const frame = syncFrames()[0]!;
    if (frame.type !== 'tool.request') throw new Error('Missing group settings sync');
    expect(frame.payload).toMatchObject({ tool: FEISHU_GROUP_SETTINGS_SYNC,
      args: { scopeId: appId, requireMention: true, allGroups: false, groupIds: [] } });
    opts.onMessage(makeToolResponse({ replyTo: frame.payload.requestId, ok: true, result: {} }), () => true);
  });

  it('answers group decisions only for a confirmed binding and applies explicit settings per app and group', () => {
    const appId = FEISHU_CONFIRMED.scopeId!;
    const { manager, transports } = feishuLaneHarness({}, {
      feishuEnabled: true,
      feishuGroupSettings: { [appId]: {
        requireMention: true, alwaysUseThread: true, overrides: { oc_group: 'origin' },
      } },
    });
    manager.sync();
    const opts = transports[0]!;
    opts.onWelcome?.({ serverName: 'feishu', features: [...FEISHU_FEATURES, HOOK_FEATURE_FEISHU_GROUP_SETTINGS, HOOK_FEATURE_IM_OUTBOUND] });
    opts.onStatus('connected', null);
    opts.onMessage(makeProviderBindState(FEISHU_CONFIRMED), () => true);
    for (const [queryId, recipient, mentioned, inThread, chatId, outcome, chatMode] of [
      ['skip', 'ou_user', false, true, 'oc_group', 'ignore'],
      ['main-reply-without-mention', 'ou_user', false, false, 'oc_group', 'ignore'],
      ['main-reply-with-mention', 'ou_user', true, false, 'oc_group', 'origin'],
      ['topic-mode-without-thread-id', 'ou_user', false, false, 'oc_group', 'ignore', 'topic'],
      ['mention', 'ou_user', true, true, 'oc_group', 'origin'],
      ['other', 'ou_user', true, false, 'oc_other', 'thread'],
      ['stranger', 'ou_other', true, false, 'oc_other', null],
    ] as const) {
      const frames: HookMessage[] = [];
      opts.onMessage(makeQueryRequest({
        queryId, kind: 'feishu-group-decision', recipient: { scopeId: appId, principalId: recipient },
        feishuGroup: { mentioned, inThread, chatId, repliedToBot: !mentioned, chatMode: chatMode ?? 'group' },
      }), frame => { frames.push(frame); return true; });
      expect(frames).toEqual([expect.objectContaining({ type: 'query.response', payload: expect.objectContaining({
        queryId, ok: outcome !== null, ...(outcome === null ? {} : { feishuGroupDecision: outcome }),
      }) })]);
    }
  });
});
