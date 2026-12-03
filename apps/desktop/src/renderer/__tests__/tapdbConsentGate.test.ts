// @vitest-environment jsdom

/**
 * tapdbConsentGate.test.ts
 * ---------------------------------------------------------------------------
 * TapDB 同意闸的 renderer 侧行为。这是本次改动的核心不变量:
 *
 *   用户没有明示同意《隐私政策》之前,TapDB SDK 的 init 一次都不能被调用。
 *
 * 之前的实现是主视图一挂载就无条件 init(并立刻上报 device_login + page_view),
 * 违反 TapTap 自己的合规要求。这里把「不许 init」钉成回归测试。
 */

import { createHash, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState, AuthStateSource } from '../lib/authService';

const tapdb = vi.hoisted(() => ({
  init: vi.fn(),
  initInstance: vi.fn(),
  setSuperProperties: vi.fn(),
  timeEvent: vi.fn(),
  track: vi.fn(),
  trackEvent: vi.fn(),
  setUser: vi.fn(),
  logout: vi.fn(),
  optInTracking: vi.fn(),
  optOutTracking: vi.fn(),
}));

const billingSdk = vi.hoisted(() => ({
  login: vi.fn(),
  track: vi.fn<(event: string, properties: object, time: undefined, onSuccess: () => void) => void>(),
  deviceUpdate: vi.fn(),
  logout: vi.fn(),
  setSuperProperties: vi.fn(),
}));
const workingStore = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, { isRunning: boolean }> = new Map();
  const subscribeAll = vi.fn((listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const getRunningSnapshot = vi.fn(() => snapshot);

  return {
    makerChatStore: { subscribeAll, getRunningSnapshot },
    setRunning(running: boolean): void {
      snapshot = running ? new Map([['session-working', { isRunning: true }]]) : new Map();
      for (const listener of listeners) listener();
    },
    reset(): void {
      listeners.clear();
      snapshot = new Map();
      subscribeAll.mockClear();
      getRunningSnapshot.mockClear();
    },
  };
});

vi.mock('@/vendor/tapdb/tapdb.esm.min.js', () => ({
  default: { ...tapdb, get billingRegistration() { return tapdb.initInstance.mock.calls.length ? billingSdk : undefined; } },
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
}));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: workingStore.makerChatStore }));
vi.mock('../../shared/endpoints', () => ({
  TAPDB_EVENT_URL_BY_REGION: {
    cn: 'https://example.invalid/event',
    global: 'https://example.invalid/event',
    dev: 'https://example.invalid/event',
  },
}));

type SettingsPayload = {
  privacyConsentAccepted: boolean;
  analyticsEnabled: boolean;
  allowed: boolean;
};

let settingsListener: ((payload: SettingsPayload) => void) | null = null;
let authListener: ((state: unknown) => void) | null = null;
let authSeed: AuthState | null = null;
const authObserver = {
  getSnapshot: () => authSeed,
  onAuthStateChange: (listener: (state: AuthState, source: AuthStateSource) => void) => {
    authListener = (state) => listener(state as AuthState, 'push');
    if (authSeed) listener(authSeed, 'snapshot');
    return () => { authListener = null; };
  },
};
let getAnalyticsSettings: () => Promise<SettingsPayload>;
/** 本文件内注册过的 visibilitychange 回调(见 hidePage)。 */
const visibilityHandlers: Array<() => void> = [];
/**
 * tapdbClient 挂在 window 上的交互监听(focus / keydown / pointerdown)。
 * 与 visibilityHandlers 同理,每个 importClient 都会重新注册,这里按事件类型
 * 只保留最新一个,fireWindowEvent 只打本用例的监听器。
 */
const windowHandlers = new Map<string, () => void>();
let originalNavigatorLocksDescriptor: PropertyDescriptor | undefined;

function fireWindowEvent(type: 'focus' | 'keydown' | 'pointerdown'): void {
  windowHandlers.get(type)?.();
}

function installElectronApi(initial: SettingsPayload): void {
  authSeed = null;
  getAnalyticsSettings = vi.fn(async () => initial);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    appVersion: '9.9.9',
    platform: 'darwin',
    getAnalyticsSettings,
    onAnalyticsSettingsChange: (cb: (payload: SettingsPayload) => void) => {
      settingsListener = cb;
      return () => {
        settingsListener = null;
      };
    },
    onAuthStateChange: (cb: (state: unknown) => void) => {
      authListener = cb;
      return () => {
        authListener = null;
      };
    },
  };
}

async function importClient() {
  vi.resetModules();
  return import('../analytics/tapdbClient');
}

/**
 * 模拟窗口被切到后台。
 *
 * 不用 dispatchEvent:jsdom 的 document 在用例之间共享,而每次 importClient 都会
 * 再注册一个 visibilitychange 监听器,广播会把前面用例残留的监听器一起打起来。
 * 这里只调用**本用例**注册的那一个。
 */
function hidePage(): void {
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  visibilityHandlers.at(-1)?.();
}

/** 让 initTapdb 内部那条 getAnalyticsSettings().then(...) 跑完。 */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/**
 * Chromium Web Locks 的最小测试替身:同名请求严格串行,让两个独立 module 实例
 * 能在同一 fake-timer tick 内竞争,再由第二个锁持有者重读 localStorage。
 */
function installSerializedWebLocks() {
  let tail = Promise.resolve();
  const request = vi.fn((name: string, callback: (lock: { name: string }) => void) => {
    const current = tail.then(() => callback({ name }));
    tail = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  });
  Object.defineProperty(window.navigator, 'locks', {
    configurable: true,
    value: { request },
  });
  return request;
}

function installDeferredWebLock() {
  let acquire: (() => void) | null = null;
  const request = vi.fn(
    (name: string, callback: (lock: { name: string }) => void) =>
      new Promise<void>((resolve, reject) => {
        acquire = () => {
          Promise.resolve(callback({ name })).then(resolve, reject);
        };
      }),
  );
  Object.defineProperty(window.navigator, 'locks', {
    configurable: true,
    value: { request },
  });
  return {
    request,
    acquire(): void {
      if (!acquire) throw new Error('Web Lock request was not queued');
      acquire();
    },
  };
}

const DENIED: SettingsPayload = {
  privacyConsentAccepted: false,
  analyticsEnabled: true,
  allowed: false,
};
const ALLOWED: SettingsPayload = {
  privacyConsentAccepted: true,
  analyticsEnabled: true,
  allowed: true,
};

beforeEach(() => {
  originalNavigatorLocksDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'locks');
  // 充值假名的本机登记记录与共享节流都存 localStorage,不随 resetModules 清空。
  window.localStorage.clear();
  settingsListener = null;
  authListener = null;
  visibilityHandlers.length = 0;
  windowHandlers.clear();
  workingStore.reset();
  Object.values(billingSdk).forEach((fn) => fn.mockReset());
  Object.values(tapdb).forEach((fn) => fn.mockReset());
  vi.spyOn(document, 'addEventListener').mockImplementation(((
    type: string,
    handler: EventListenerOrEventListenerObject,
  ) => {
    if (type === 'visibilitychange' && typeof handler === 'function') {
      visibilityHandlers.push(() => handler(new Event('visibilitychange')));
    }
  }) as typeof document.addEventListener);
  vi.spyOn(window, 'addEventListener').mockImplementation(((
    type: string,
    handler: EventListenerOrEventListenerObject,
  ) => {
    if (typeof handler === 'function') {
      windowHandlers.set(type, () => handler(new Event(type)));
    }
  }) as typeof window.addEventListener);
});

afterEach(() => {
  if (originalNavigatorLocksDescriptor) {
    Object.defineProperty(window.navigator, 'locks', originalNavigatorLocksDescriptor);
  } else {
    Reflect.deleteProperty(window.navigator, 'locks');
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TapDB consent gate', () => {
  it('does not initialize the SDK when consent has not been given', async () => {
    installElectronApi(DENIED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();

    expect(tapdb.init).not.toHaveBeenCalled();
    expect(tapdb.trackEvent).not.toHaveBeenCalled();
  });

  it('initializes and reports app_start once consent is present at startup', async () => {
    installElectronApi(ALLOWED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();

    expect(tapdb.init).toHaveBeenCalledTimes(1);
    expect(tapdb.trackEvent).toHaveBeenCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_start' });
  });

  it('stays silent on auth changes while unconsented', async () => {
    installElectronApi(DENIED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    authListener?.({ isAuthenticated: true, user: { id: 'user-1', tapdbChargeAlias: 'pay1_' + '1'.repeat(48) } });
    await client.registerTapdbChargeAliasForCheckout();

    expect(tapdb.init).not.toHaveBeenCalled();
    expect(billingSdk.login).not.toHaveBeenCalled();
  });

  it('initializes as soon as the user consents without registering the payment alias', async () => {
    installElectronApi(DENIED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    // 冷启动已登录:auth 事件早于同意到达,假名必须被记住而不是丢掉。
    authListener?.({ isAuthenticated: true, user: { id: 'user-1', tapdbChargeAlias: 'pay1_' + '1'.repeat(48) } });
    expect(tapdb.init).not.toHaveBeenCalled();

    settingsListener?.(ALLOWED);

    expect(tapdb.init).toHaveBeenCalledTimes(1);
    expect(billingSdk.login).not.toHaveBeenCalled();
    await client.registerTapdbChargeAliasForCheckout();
    expect(billingSdk.login).toHaveBeenCalledWith('pay1_' + '1'.repeat(48));
  });

  it('clears the legacy account before the first device event and never substitutes an account ID for a missing charge alias', async () => {
    installElectronApi(ALLOWED);
    const client = await importClient();
    client.initTapdb(authObserver);
    await flush();
    expect(tapdb.init).toHaveBeenCalledWith(expect.objectContaining({ isInitDeviceLogin: false, persistencePrefix: 'cindy_tapdb_pseudonymous_v1_' }));
    expect(tapdb.track.mock.calls[0]).toEqual(['device_login']);
    expect(tapdb.logout.mock.invocationCallOrder[0]).toBeLessThan(tapdb.track.mock.invocationCallOrder[0]!);
    authListener?.({ isAuthenticated: true, user: { id: 'legacy-member' } });
    fireWindowEvent('focus');
    expect(billingSdk.login).not.toHaveBeenCalled();
  });

  // unit · 2026-12-02 回归:登录/启动即用 pay1_ 登录,TapDB 每日活跃把每个账号多算一人。
  // 评审回归:结算请求失败时提前写入去重记录,之后的结算一直跳过 user_login。
  it('retries unconfirmed payment registration at checkout and remembers success across restarts', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const time = vi.spyOn(performance, 'now').mockReturnValue(0);
    installElectronApi(ALLOWED);
    let client = await importClient();
    client.initTapdb(authObserver);
    await flush();
    const usage = 'use1_' + 'a'.repeat(48);
    const payment = 'pay1_' + 'b'.repeat(48);
    const user = { id: 'original', tapdbUsageAlias: usage, tapdbChargeAlias: payment };
    authListener?.({ isAuthenticated: true, user });
    fireWindowEvent('focus');
    expect(tapdb.setUser.mock.calls).toEqual([[usage]]);
    expect(billingSdk.login).not.toHaveBeenCalled();

    await Promise.all([
      client.registerTapdbChargeAliasForCheckout(),
      client.registerTapdbChargeAliasForCheckout(),
    ]);
    const digest = createHash('sha256').update(payment).digest('hex');
    expect(Object.values(window.localStorage)).not.toContain(digest);
    expect(billingSdk.login.mock.calls).toEqual([[payment]]);
    expect(tapdb.initInstance).toHaveBeenCalledWith('billingRegistration', expect.objectContaining({
      persistenceEnabled: false, isInitDeviceLogin: false,
    }));
    expect(billingSdk.track).toHaveBeenCalledExactlyOnceWith('user_login', {}, undefined, expect.any(Function));
    expect(billingSdk.logout.mock.invocationCallOrder[0]).toBeGreaterThan(billingSdk.track.mock.invocationCallOrder[0]!);

    time.mockReturnValue(60_000);
    await client.registerTapdbChargeAliasForCheckout();
    expect(billingSdk.login.mock.calls).toEqual([[payment], [payment]]);
    const [, , , confirmRegistration] = billingSdk.track.mock.calls[1]!;
    confirmRegistration();
    expect(Object.values(window.localStorage)).toContain(digest);
    expect(Object.entries(window.localStorage).flat().join('')).not.toContain(payment);

    // 重启后再次结算:登录事件已有成功响应,不再产生 user_login。
    authSeed = { isAuthenticated: true, user } as AuthState;
    client = await importClient();
    client.initTapdb(authObserver);
    await flush();
    await client.registerTapdbChargeAliasForCheckout();
    expect(billingSdk.track).toHaveBeenCalledTimes(2);
  });

  it('does not register a checkout alias if consent is revoked while computing its digest', async () => {
    vi.stubGlobal('crypto', webcrypto);
    installElectronApi(ALLOWED);
    const client = await importClient();
    client.initTapdb(authObserver);
    await flush();
    authListener?.({ isAuthenticated: true, user: { id: 'user-1', tapdbChargeAlias: 'pay1_' + '1'.repeat(48) } });

    const registration = client.registerTapdbChargeAliasForCheckout();
    settingsListener?.({ privacyConsentAccepted: true, analyticsEnabled: false, allowed: false });
    await registration;

    expect(billingSdk.track).not.toHaveBeenCalled();
  });

  it('opts out of tracking when the user turns the toggle off', async () => {
    installElectronApi(ALLOWED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    expect(tapdb.init).toHaveBeenCalledTimes(1);

    settingsListener?.({ privacyConsentAccepted: true, analyticsEnabled: false, allowed: false });

    expect(tapdb.optOutTracking).toHaveBeenCalledTimes(1);
  });

  it('opts back in without re-initializing, restoring super properties', async () => {
    installElectronApi(ALLOWED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    tapdb.setSuperProperties.mockClear();

    settingsListener?.({ privacyConsentAccepted: true, analyticsEnabled: false, allowed: false });
    settingsListener?.(ALLOWED);

    // optOutTracking 会清空 superProperties,重新放行时必须补回来。
    expect(tapdb.init).toHaveBeenCalledTimes(1);
    expect(tapdb.optInTracking).toHaveBeenCalled();
    expect(tapdb.setSuperProperties).toHaveBeenCalledWith({
      '#utm': '{}',
      '#app_version': '9.9.9',
      '#platform': 'darwin',
    });
  });

  // ── page_hide 不能走 SDK 的 beacon 路径 ──────────────────────────────────
  //
  // vendored SDK 的 trackWithBeacon() 没有 _isCollectData() 闸,而 PageLifeCycle
  // 的 trackPageHideEvent() 正是用它。若开着 autoTrack.pageHide,用户关掉统计后
  // 每次切走窗口仍会发出一条带 deviceId 的 beacon。

  it('never enables the SDK-side auto page-hide beacon', async () => {
    installElectronApi(ALLOWED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();

    expect(tapdb.init).toHaveBeenCalledWith(
      expect.objectContaining({ autoTrack: { pageShow: false, pageHide: false } }),
    );
  });

  it('reports page_hide itself while allowed', async () => {
    installElectronApi(ALLOWED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    hidePage();

    expect(tapdb.track).toHaveBeenCalledWith('cindy_desktop_page_hide_v1', expect.any(Object));
  });

  it('does not report page_hide after opting out', async () => {
    installElectronApi(ALLOWED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    settingsListener?.({ privacyConsentAccepted: true, analyticsEnabled: false, allowed: false });
    tapdb.track.mockClear();

    hidePage();

    expect(tapdb.track).not.toHaveBeenCalled();
  });

  it('does not report page_hide while unconsented', async () => {
    installElectronApi(DENIED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    hidePage();

    expect(tapdb.track).not.toHaveBeenCalled();
  });

  it('discards an initial snapshot that lost the race to a newer broadcast', async () => {
    // getAnalyticsSettings 的 IPC 往返期间用户关掉了开关,关闭广播先到。那条广播
    // 比初始快照新,旧快照不能把 optInTracking() 又打开。
    let resolveRead: (payload: SettingsPayload) => void = () => {};
    installElectronApi(ALLOWED);
    (
      window as unknown as { electronAPI: { getAnalyticsSettings: unknown } }
    ).electronAPI.getAnalyticsSettings = vi.fn(
      () =>
        new Promise<SettingsPayload>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();

    settingsListener?.({ privacyConsentAccepted: true, analyticsEnabled: false, allowed: false });
    resolveRead(ALLOWED);
    await flush();

    expect(tapdb.init).not.toHaveBeenCalled();
    expect(tapdb.optInTracking).not.toHaveBeenCalled();
  });

  it('retries the opt-out when the SDK call throws', async () => {
    // optOutTracking 可能抛(比如它依赖的 localStorage 不可用)。如果在调用之前就把
    // reportingAllowed 改成 false,后续每个 allowed:false 的快照都会被 guard 早返回、
    // 永不重试 —— 设置和 UI 都说已关闭,SDK 却还在采集。
    installElectronApi(ALLOWED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    tapdb.optOutTracking.mockImplementationOnce(() => {
      throw new Error('localStorage unavailable');
    });

    const off: SettingsPayload = {
      privacyConsentAccepted: true,
      analyticsEnabled: false,
      allowed: false,
    };
    settingsListener?.(off);
    expect(tapdb.optOutTracking).toHaveBeenCalledTimes(1);

    // 同一个 allowed:false 再来一次,必须重试而不是被 guard 挡掉。
    settingsListener?.(off);
    expect(tapdb.optOutTracking).toHaveBeenCalledTimes(2);
  });

  it('stops our own reporting immediately even if the SDK opt-out throws', async () => {
    // fail closed:用户已经表达了关闭意图,本模块主动发起的上报必须**立刻**停,
    // 不能等 SDK 侧同步成功。SDK 内部还在采集是另一回事,靠后续广播重试。
    installElectronApi(ALLOWED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    tapdb.optOutTracking.mockImplementation(() => {
      throw new Error('localStorage unavailable');
    });

    settingsListener?.({ privacyConsentAccepted: true, analyticsEnabled: false, allowed: false });
    tapdb.track.mockClear();
    hidePage();

    expect(tapdb.track).not.toHaveBeenCalled();
  });

  it('does not bind users after a failed opt-out either', async () => {
    installElectronApi(ALLOWED);
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();
    tapdb.optOutTracking.mockImplementation(() => {
      throw new Error('localStorage unavailable');
    });
    settingsListener?.({ privacyConsentAccepted: true, analyticsEnabled: false, allowed: false });
    billingSdk.login.mockClear();

    authListener?.({ isAuthenticated: true, user: { id: 'user-2', tapdbChargeAlias: 'pay1_' + '2'.repeat(48) } });

    expect(billingSdk.login).not.toHaveBeenCalled();
  });

  it('fails closed when the settings read rejects', async () => {
    installElectronApi(DENIED);
    (
      window as unknown as { electronAPI: { getAnalyticsSettings: unknown } }
    ).electronAPI.getAnalyticsSettings = vi.fn(async () => {
      throw new Error('ipc down');
    });
    const client = await importClient();

    client.initTapdb(authObserver);
    await flush();

    expect(tapdb.init).not.toHaveBeenCalled();
  });
});

// ── 交互驱动的活跃上报 ───────────────────────────────────────────────────────
//
// 活跃事件由真实交互(focus / keydown / pointerdown)或会话 working 触发,
// 共用 30 分钟节流;working timer 不对齐 0 点。历史背景见 tapdbClient.ts 头部。

describe('engagement-driven activity reporting', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 28, 12, 0, 0));
    // 跨窗口共享节流存 localStorage,不随 resetModules 清空,测试间必须显式隔离。
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function initAllowed() {
    installElectronApi(ALLOWED);
    const client = await importClient();
    client.initTapdb(authObserver);
    await flush();
    return client;
  }

  it('app_start consumes the throttle window — input right after startup does not double-report', async () => {
    await initAllowed();
    expect(tapdb.trackEvent).toHaveBeenCalledTimes(1); // app_start

    fireWindowEvent('keydown');

    expect(tapdb.trackEvent).toHaveBeenCalledTimes(1);
  });

  it('reports app_engaged at most once per throttle window across rapid inputs', async () => {
    await initAllowed();

    vi.advanceTimersByTime(30 * 60 * 1000);
    fireWindowEvent('keydown');
    fireWindowEvent('keydown');
    fireWindowEvent('pointerdown');

    expect(tapdb.trackEvent).toHaveBeenCalledTimes(2); // app_start + 1 × app_engaged
    expect(tapdb.trackEvent).toHaveBeenLastCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });

    vi.advanceTimersByTime(30 * 60 * 1000);
    fireWindowEvent('focus');

    expect(tapdb.trackEvent).toHaveBeenCalledTimes(3);
  });

  it('each of focus / keydown / pointerdown can trigger a report', async () => {
    await initAllowed();

    for (const type of ['focus', 'keydown', 'pointerdown'] as const) {
      vi.advanceTimersByTime(30 * 60 * 1000);
      const before = tapdb.trackEvent.mock.calls.length;
      fireWindowEvent(type);
      expect(tapdb.trackEvent.mock.calls.length).toBe(before + 1);
    }
  });

  it('reports every 30 minutes while a session remains working', async () => {
    await initAllowed();

    workingStore.setRunning(true);
    expect(tapdb.trackEvent).toHaveBeenCalledTimes(1); // app_start 已占用首个窗口

    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(tapdb.trackEvent).toHaveBeenCalledTimes(2);
    expect(tapdb.trackEvent).toHaveBeenLastCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });

    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(tapdb.trackEvent).toHaveBeenCalledTimes(3);
    expect(tapdb.trackEvent).toHaveBeenLastCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });
  });

  it('starts the rolling report when a session was already working before TapDB initializes', async () => {
    workingStore.setRunning(true);
    await initAllowed();

    expect(tapdb.trackEvent).toHaveBeenCalledTimes(1); // app_start
    vi.advanceTimersByTime(30 * 60 * 1000);

    expect(tapdb.trackEvent).toHaveBeenCalledTimes(2);
    expect(tapdb.trackEvent).toHaveBeenLastCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });
  });

  it('does not postpone the next report when working progress notifies repeatedly', async () => {
    await initAllowed();
    workingStore.setRunning(true);

    vi.advanceTimersByTime(29 * 60 * 1000);
    workingStore.setRunning(true); // 模拟 text/tool progress 的高频全局 notify
    vi.advanceTimersByTime(60 * 1000);

    expect(tapdb.trackEvent).toHaveBeenCalledTimes(2);
    expect(tapdb.trackEvent).toHaveBeenLastCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });
  });

  it('serializes aligned working timers across renderer windows', async () => {
    const lockRequest = installSerializedWebLocks();
    await initAllowed();
    // resetModules 模拟独立 renderer 的 module state;TapDB mock、working store 与
    // localStorage 仍按真实同源窗口共享。
    await initAllowed();
    tapdb.trackEvent.mockClear();

    workingStore.setRunning(true);
    vi.advanceTimersByTime(30 * 60 * 1000);
    await flush();
    await flush();

    expect(lockRequest).toHaveBeenCalledTimes(2);
    expect(tapdb.trackEvent).toHaveBeenCalledTimes(1);
    expect(tapdb.trackEvent).toHaveBeenCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });
  });

  it('drops a queued working report if work stops before the lock is acquired', async () => {
    const lock = installDeferredWebLock();
    await initAllowed();
    tapdb.trackEvent.mockClear();

    workingStore.setRunning(true);
    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(lock.request).toHaveBeenCalledTimes(1);

    workingStore.setRunning(false);
    lock.acquire();
    await flush();
    await flush();

    expect(tapdb.trackEvent).not.toHaveBeenCalled();
  });

  it('stops the rolling report as soon as no session is working', async () => {
    await initAllowed();
    workingStore.setRunning(true);

    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(tapdb.trackEvent).toHaveBeenCalledTimes(2);

    workingStore.setRunning(false);
    vi.advanceTimersByTime(60 * 60 * 1000);

    expect(tapdb.trackEvent).toHaveBeenCalledTimes(2);
  });

  it('shares one throttle window between working and human input', async () => {
    await initAllowed();
    workingStore.setRunning(true);

    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(tapdb.trackEvent).toHaveBeenCalledTimes(2); // working

    fireWindowEvent('keydown');
    expect(tapdb.trackEvent).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(tapdb.trackEvent).toHaveBeenCalledTimes(3); // working 继续
  });

  it('attributes the next day to the account on human input even when a background task has already reported activity', async () => {
    vi.setSystemTime(new Date(2026, 10, 18, 23, 45));
    await initAllowed();
    const alias = 'use1_' + 'a'.repeat(48);
    authListener?.({ isAuthenticated: true, user: { id: 'fixture', tapdbUsageAlias: alias } });
    workingStore.setRunning(true);
    tapdb.setUser.mockClear();
    vi.advanceTimersByTime(31 * 60 * 1000);
    expect(tapdb.setUser).not.toHaveBeenCalled();
    fireWindowEvent('keydown');
    fireWindowEvent('pointerdown');
    expect(tapdb.setUser.mock.calls).toEqual([[alias]]);
  });

  it('sends nothing at local midnight without user input', async () => {
    // 本次改造的核心断言:过夜挂机不再产生活跃事件,0 点尖峰结构性消失。
    vi.setSystemTime(new Date(2026, 6, 28, 23, 59, 0));
    await initAllowed();
    tapdb.trackEvent.mockClear();
    billingSdk.login.mockClear();

    vi.advanceTimersByTime(2 * 60 * 1000); // 23:59 → 次日 00:01,期间无交互

    expect(tapdb.trackEvent).not.toHaveBeenCalled();
    expect(billingSdk.login).not.toHaveBeenCalled();
  });

  it('uses a rolling working timer across midnight instead of firing at 00:00', async () => {
    vi.setSystemTime(new Date(2026, 6, 28, 23, 59, 0));
    await initAllowed();
    authListener?.({ isAuthenticated: true, user: { id: 'user-1', tapdbChargeAlias: 'pay1_' + '1'.repeat(48) } });
    workingStore.setRunning(true);
    tapdb.trackEvent.mockClear();
    billingSdk.login.mockClear();

    vi.advanceTimersByTime(2 * 60 * 1000); // 00:01
    workingStore.setRunning(true); // 0 点后的 progress notify 也不能绕过滚动窗口
    expect(tapdb.trackEvent).not.toHaveBeenCalled();
    expect(billingSdk.login).not.toHaveBeenCalled();

    vi.advanceTimersByTime(28 * 60 * 1000); // 00:29,距上次 app_start 30 分钟
    expect(tapdb.trackEvent).toHaveBeenCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });
    expect(billingSdk.login).not.toHaveBeenCalled();
  });

  it('daily activity uses the device without registering the billing alias', async () => {
    await initAllowed();
    authListener?.({ isAuthenticated: true, user: { id: 'user-1', tapdbChargeAlias: 'pay1_' + '1'.repeat(48) } });

    // 次日 09:00 用户回来:按设备记录首条交互。
    vi.setSystemTime(new Date(2026, 6, 29, 9, 0, 0));
    fireWindowEvent('pointerdown');

    expect(tapdb.trackEvent).toHaveBeenLastCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });
    expect(billingSdk.login).not.toHaveBeenCalled();
  });

  it('reads an existing identity without initializing auth or misreading a later refresh as login', async () => {
    // 登录后才打开的二级窗口错过初始广播:补种身份后,半夜 token 刷新广播的
    // 同一账号不得被当成「身份变化」触发 setUser。
    installElectronApi(ALLOWED);
    const initialize = vi.fn();
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.authInitialize = initialize;
    authSeed = { isAuthenticated: true, user: { id: 'user-1', tapdbChargeAlias: 'pay1_' + '1'.repeat(48) } } as AuthState;
    const client = await importClient();
    client.initTapdb(authObserver);
    await flush();
    billingSdk.login.mockClear();

    vi.setSystemTime(new Date(2026, 6, 29, 3, 0, 0));
    authListener?.({ isAuthenticated: true, user: { id: 'user-1', tapdbChargeAlias: 'pay1_' + '1'.repeat(48) } });

    expect(billingSdk.login).not.toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
  });

  // 真实服务 + 统计入口：晚到的初始化只补种身份，不制造无交互的账号活跃。
  it('does not report a late initialization as login when consent resolves first', async () => {
    installElectronApi(ALLOWED);
    let finish!: (state: AuthState) => void;
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.authInitialize =
      vi.fn(() => new Promise<AuthState>((resolve) => { finish = resolve; }));
    const client = await importClient();
    const { createAuthService } = await import('../lib/authService');
    const service = createAuthService();
    try {
      const initializing = service.initialize();
      client.initTapdb(service);
      await flush();
      billingSdk.login.mockClear();
      finish({ isAuthenticated: true, user: { id: 'user-1', tapdbChargeAlias: 'pay1_' + '1'.repeat(48) }, mode: 'cloud' } as AuthState);
      await initializing;
      expect(billingSdk.login).not.toHaveBeenCalled();
      vi.advanceTimersByTime(30 * 60 * 1_000);
      fireWindowEvent('pointerdown');
      authListener?.({ isAuthenticated: true, user: { id: 'user-2', tapdbChargeAlias: 'pay1_' + '2'.repeat(48) }, mode: 'cloud' });
      expect(billingSdk.login).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it('a window opened before midnight does not swallow the next day’s first interaction', async () => {
    // 23:55 上报后窗口本该到 00:25 —— 但已换日,00:03 的交互必须放行,
    // 否则「只在次日凌晨窗口内用了一下」的用户从第二天的活跃里整个消失。
    vi.setSystemTime(new Date(2026, 6, 28, 23, 55, 0));
    await initAllowed(); // app_start 消耗窗口至次日 00:25
    authListener?.({ isAuthenticated: true, user: { id: 'user-1', tapdbChargeAlias: 'pay1_' + '1'.repeat(48) } });
    tapdb.trackEvent.mockClear();
    billingSdk.login.mockClear();

    vi.setSystemTime(new Date(2026, 6, 29, 0, 3, 0));
    fireWindowEvent('keydown');

    expect(tapdb.trackEvent).toHaveBeenCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });
    expect(billingSdk.login).not.toHaveBeenCalled();
  });

  it('a recent report from another window suppresses this window’s app_engaged (shared throttle)', async () => {
    // detached 侧栏窗口与主窗口各有一份 module 态:共享节流经 localStorage 生效,
    // 本窗口静默让位,窗口过期后恢复正常上报。
    await initAllowed();
    tapdb.trackEvent.mockClear();

    vi.advanceTimersByTime(30 * 60 * 1000); // 本窗口内存窗口已过期
    window.localStorage.setItem('tapdb.lastEngagedReportAt', String(Date.now() - 30 * 1000));
    fireWindowEvent('keydown');

    expect(tapdb.trackEvent).not.toHaveBeenCalled();

    // 让位后本窗口对齐共享窗口终点(还剩 29.5 分钟),而不是自己再吃满 30 分钟 ——
    // 共享窗口一过就能上报,交替交互不会把间隔拉到近 60 分钟。
    vi.advanceTimersByTime(29 * 60 * 1000 + 31 * 1000);
    fireWindowEvent('keydown');

    expect(tapdb.trackEvent).toHaveBeenCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_engaged' });
  });

  it('ignores input while unconsented, then reports normally after consent', async () => {
    installElectronApi(DENIED);
    const client = await importClient();
    client.initTapdb(authObserver);
    await flush();

    fireWindowEvent('keydown');
    expect(tapdb.trackEvent).not.toHaveBeenCalled();

    // 未放行期间的交互不消耗节流窗口:同意后立刻能发 app_start。
    settingsListener?.(ALLOWED);
    expect(tapdb.trackEvent).toHaveBeenCalledWith('cindy_desktop_page_view_v1', { cindy_activity_trigger: 'app_start' });
  });

  it('stops engagement reports immediately after opt-out', async () => {
    await initAllowed();
    workingStore.setRunning(true);
    settingsListener?.({ privacyConsentAccepted: true, analyticsEnabled: false, allowed: false });
    tapdb.trackEvent.mockClear();

    vi.advanceTimersByTime(60 * 60 * 1000);
    fireWindowEvent('keydown');

    expect(tapdb.trackEvent).not.toHaveBeenCalled();
  });
});
