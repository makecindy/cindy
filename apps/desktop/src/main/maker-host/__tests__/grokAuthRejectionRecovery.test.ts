/**
 * recoverGrokAuthAfterRejection 回归单测 —— 上游拒绝 xAI access_token 后的凭证收口。
 *
 * 覆盖(内存 store + 注入 fetch,不联网、不触电 Electron):
 *   - invalid_grant → 清凭证登出;
 *   - **刷新在途时用户重新登录**:旧 refresh_token 的作废结论不得删掉新写入的凭证;
 *   - 拒绝判定只认结构化 OAuth error 码,error_description 里的同名字样不触发登出;
 *   - 网络/5xx 等临时失败保留登录态;
 *   - 强制刷新冷却窗口,防 403 实为权限问题时每请求刷一次;
 *   - 常规到期刷新(getGrokAccessToken)被 invalid_grant 作废时与强制路径共用同一失效出口;
 *   - 作废后清凭证失败时异常传给调用方,不回落旧 token、不重放作废的 refresh_token。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const retainPresentation = vi.hoisted(() => vi.fn());
vi.mock('../provider-presentation-store.js', () => ({
  retainInvalidatedProviderPresentation: retainPresentation,
}));

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn() },
  app: {
    getPath: vi.fn(() => '/tmp/cindy-grok-recovery-test'),
    getAppPath: vi.fn(() => '/tmp/cindy-grok-recovery-test/app'),
    isPackaged: false,
  },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}));

/** 内存凭证库替身 —— 绝不碰真实 safeStorage / userData。 */
const store = new Map<string, string>();
/** 删除失败注入:内置 xai 的 secret store remove 抛错 / 额外账号的 remove 返回 false。 */
const removeFailure = {
  builtinThrows: false,
  extraReturnsFalse: false,
  /** 删除进行中发生的副作用(如 owner 切换),在返回结果前执行。 */
  duringExtraRemove: null as (() => void) | null,
};
vi.mock('../../secrets/providerSecretStore.js', () => ({
  getProviderSecretStore: () => ({
    get: (id: string) => store.get(id) ?? null,
    set: (id: string, value: string) => {
      store.set(id, value);
      return true;
    },
    remove: (id: string) => {
      if (removeFailure.builtinThrows) throw new Error('EPERM: secret store remove');
      store.delete(id);
      return { success: true };
    },
  }),
  genericOAuthSecretIo: {
    read: (id: string) => store.get(id) ?? null,
    write: (id: string, value: string) => { store.set(id, value); return true; },
    remove: (id: string) => {
      removeFailure.duringExtraRemove?.();
      if (removeFailure.extraReturnsFalse) return false;
      store.delete(id);
      return true;
    },
  },
}));

let bound = true;
vi.mock('../nativeProviderAuthBinding.js', () => ({
  isNativeProviderAuthBound: () => bound,
  bindNativeProviderAuth: vi.fn(),
  unbindNativeProviderAuth: vi.fn(() => {
    bound = false;
  }),
}));

// The recovery tests inject global fetch responses; keep the production
// proxy-aware transport out of this unit's network boundary.
vi.mock('../outbound-fetch.desktop.js', () => ({
  outboundFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));

import {
  CallbackListener,
  runGrokOAuthLogin,
  getGrokAccessToken,
  getGrokOAuthCredentialGeneration,
  logoutGrok,
  recoverGrokAuthAfterRejection,
  resetGrokOAuthMemoryCache,
  peekGrokAccessToken,
} from '../grok-oauth-login.desktop.js';
import { invalidateXaiBridgeAuth, setXaiAuthInvalidatedHandler } from '../xai-auth-invalidation-host.js';
import { beginAppSessionBoundary } from '../../appSessionState.js';
import { isOwnerBoundaryPendingError } from '../owner-boundary-error.js';

const SECRET_ID = 'xai';
/** 上游拒掉的那把 access_token —— 收口必须绑定到它。 */
const REJECTED_TOKEN = 'rejected-access-token';

function seedCredentials(overrides: Record<string, unknown> = {}): void {
  store.set(
    SECRET_ID,
    JSON.stringify({
      access_token: REJECTED_TOKEN,
      refresh_token: 'refresh-token-v1',
      // 故意设成远未到期:被服务端提前作废的 token 本地看就是"没过期",
      // 常规刷新永远不触发,只有强制路径能动它。
      expires_at: Date.now() + 3600_000,
      ...overrides,
    }),
  );
}

function readStored(): { access_token?: string; refresh_token?: string } | null {
  const raw = store.get(SECRET_ID);
  return raw ? (JSON.parse(raw) as { access_token?: string; refresh_token?: string }) : null;
}

function tokenResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  retainPresentation.mockClear();
  store.clear();
  bound = true;
  removeFailure.builtinThrows = false;
  removeFailure.extraReturnsFalse = false;
  removeFailure.duringExtraRemove = null;
  resetGrokOAuthMemoryCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('recoverGrokAuthAfterRejection', () => {
  it('does not report stale logout after credentials change during presentation persistence', async () => {
    seedCredentials({ refresh_token: undefined });
    retainPresentation.mockImplementationOnce(async () => {
      bound = true;
      seedCredentials({ access_token: 'new-login-token' });
      resetGrokOAuthMemoryCache();
    });
    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('superseded');
    expect(peekGrokAccessToken()).toBe('new-login-token');
  });
  it('refresh and logout affect only the selected account', async () => {
    seedCredentials();
    store.set('xai-second', JSON.stringify({ access_token: 'second-token', refresh_token: 'second-refresh', expires_at: Date.now() + 3600_000 }));
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      expect(new URLSearchParams(init.body).get('refresh_token')).toBe('second-refresh');
      return tokenResponse(200, { access_token: 'second-renewed', refresh_token: 'second-refresh-v2', expires_in: 3600 });
    }));
    await expect(recoverGrokAuthAfterRejection('second-token', 'xai-second')).resolves.toBe('refreshed');
    expect(peekGrokAccessToken()).toBe(REJECTED_TOKEN);
    expect(peekGrokAccessToken('xai-second')).toBe('second-renewed');
    logoutGrok('xai-second');
    expect(peekGrokAccessToken('xai-second')).toBeNull();
    expect(peekGrokAccessToken()).toBe(REJECTED_TOKEN);
    expect(bound).toBe(true);
  });
  it('凭证边界代际单调推进,重复清理或登出不会复活旧任务', () => {
    const initial = getGrokOAuthCredentialGeneration();
    resetGrokOAuthMemoryCache();
    const afterReset = getGrokOAuthCredentialGeneration();
    logoutGrok();
    const afterLogout = getGrokOAuthCredentialGeneration();
    logoutGrok();

    expect(afterReset).toBeGreaterThan(initial);
    expect(afterLogout).toBeGreaterThan(afterReset);
    expect(getGrokOAuthCredentialGeneration()).toBeGreaterThan(afterLogout);
  });

  it('刷新成功即自愈,凭证换成新 token 且不登出', async () => {
    seedCredentials();
    const generation = getGrokOAuthCredentialGeneration();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        tokenResponse(200, {
          access_token: 'fresh-access-token',
          refresh_token: 'refresh-token-v2',
          expires_in: 3600,
        }),
      ),
    );

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('refreshed');
    expect(readStored()?.access_token).toBe('fresh-access-token');
    expect(getGrokOAuthCredentialGeneration()).toBe(generation);
  });

  it('refresh_token 被服务端作废时清空凭证', async () => {
    seedCredentials();
    vi.stubGlobal('fetch', vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' })));

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('logged_out');
    expect(readStored()).toBeNull();
    expect(retainPresentation).toHaveBeenCalledWith('xai');
  });

  it('收口开始时凭证已换成别的账号 —— 不拿新凭证承担旧 token 的失败', async () => {
    // invalidator 的等值检查到 recover 开始之间还有一次 await 边界,期间可能完成新登录或
    // 切换数据归属。收口必须重新绑定被拒的那把 token,否则会对新账号强制刷新,
    // 一个 invalid_grant 就把新账号登出了。
    seedCredentials({ access_token: 'another-account-token', refresh_token: 'another-refresh' });
    const fetchMock = vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('superseded');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readStored()?.access_token).toBe('another-account-token');
    expect(retainPresentation).not.toHaveBeenCalled();
  });

  it('本地没有 refresh_token 时无从自愈,登出但不消耗冷却', async () => {
    // unrecoverable ≠ rejected:前者请求都没发出去,冷却要还回去。
    seedCredentials({ refresh_token: undefined });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('logged_out');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readStored()).toBeNull();
  });

  it('刷新在途时用户重新登录 —— 旧 invalid_grant 不得删掉新凭证', async () => {
    seedCredentials();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // 模拟这次刷新往返期间用户走完了一遍全新的 OAuth 登录:凭证库里已经是另一枚
        // refresh_token。此时旧 token 的作废结论只对它自己成立。
        // (真实登录路径经 writeBlob 落盘并刷新内存缓存,这里用 reset 等价模拟。)
        store.set(
          SECRET_ID,
          JSON.stringify({
            access_token: 'relogin-access-token',
            refresh_token: 'refresh-token-from-relogin',
            expires_at: Date.now() + 3600_000,
          }),
        );
        resetGrokOAuthMemoryCache();
        return tokenResponse(400, { error: 'invalid_grant' });
      }),
    );

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('superseded');
    // 新登录态必须原封不动。
    expect(readStored()?.access_token).toBe('relogin-access-token');
    expect(readStored()?.refresh_token).toBe('refresh-token-from-relogin');
  });

  it('刷新在途时用户登出 —— 不得把凭证写回去', async () => {
    seedCredentials();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // 走真实登出路径:清凭证库 + 内存缓存 + 解绑,与用户点「登出」等价。
        logoutGrok();
        return tokenResponse(200, { access_token: 'late-access-token', expires_in: 3600 });
      }),
    );

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('superseded');
    expect(readStored()).toBeNull();
  });

  it('只认结构化 OAuth error 码:error_description 里的同名字样不触发登出', async () => {
    seedCredentials();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        tokenResponse(400, {
          error: 'server_error',
          error_description: 'upstream said invalid_grant while proxying',
        }),
      ),
    );

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('unchanged');
    expect(readStored()?.access_token).toBe('rejected-access-token');
  });

  it('非 JSON 错误体按临时失败处理,保留登录态', async () => {
    seedCredentials();
    vi.stubGlobal('fetch', vi.fn(async () => tokenResponse(400, '<html>invalid_grant</html>')));

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('unchanged');
    expect(readStored()?.access_token).toBe('rejected-access-token');
  });

  it('5xx 与网络异常不误杀凭证', async () => {
    seedCredentials();
    vi.stubGlobal('fetch', vi.fn(async () => tokenResponse(503, { error: 'invalid_grant' })));
    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('unchanged');
    expect(readStored()?.access_token).toBe('rejected-access-token');

    resetGrokOAuthMemoryCache();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );
    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('unchanged');
    expect(readStored()?.access_token).toBe('rejected-access-token');
  });

  it('冷却窗口内不重复强制刷新', async () => {
    seedCredentials();
    const fetchMock = vi.fn(async () =>
      tokenResponse(200, { access_token: 'fresh-access-token', expires_in: 3600 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('refreshed');
    // 403 若实为订阅/权限问题,刷新会一直"成功"却修不好:换出来的新 token 一样被拒。
    // 冷却必须挡住这一次,否则每个请求都会消耗一次 refresh_token 轮换。
    await expect(recoverGrokAuthAfterRejection('fresh-access-token')).resolves.toBe('unchanged');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('复核之后、登出之前完成的新登录不被误删', async () => {
    // refreshBlob 内部那道复核到 logoutGrok() 之间隔着两次 await 恢复,进行中的 OAuth
    // 登录足以插进来。这里用手工控制的 text() resolve 时机精确落在那个窗口里。
    seedCredentials();
    let enteredText!: () => void;
    const inText = new Promise<void>((resolve) => {
      enteredText = resolve;
    });
    let releaseText!: () => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: false,
            status: 400,
            text: () =>
              new Promise<string>((resolve) => {
                releaseText = () => resolve(JSON.stringify({ error: 'invalid_grant' }));
                enteredText();
              }),
            json: async () => ({}),
          }) as unknown as Response,
      ),
    );

    const pending = recoverGrokAuthAfterRejection(REJECTED_TOKEN);
    await inText;
    releaseText();
    // 推进两拍:`await res.text().catch(...)` 的 catch 派生一层 promise,所以 refreshBlob
    // 内那道复核要到第二个 microtask 才跑完(此刻它看到的仍是旧凭证)。停在这里时
    // recoverGrokAuthAfterRejection 尚未恢复到 switch —— 正是要覆盖的窗口。
    await Promise.resolve();
    await Promise.resolve();
    store.set(
      SECRET_ID,
      JSON.stringify({
        access_token: 'relogin-access-token',
        refresh_token: 'refresh-token-from-relogin',
        expires_at: Date.now() + 3600_000,
      }),
    );
    resetGrokOAuthMemoryCache();

    await expect(pending).resolves.toBe('superseded');
    expect(readStored()?.access_token).toBe('relogin-access-token');
  });

  it('superseded 没有真的刷新,不占用冷却窗口', async () => {
    seedCredentials();
    const fetchMock = vi.fn(async () =>
      tokenResponse(200, { access_token: 'fresh-access-token', expires_in: 3600 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    // 在刷新任务进入串行链之前登出:锁内重读拿到 null,直接 superseded,不发请求。
    const pending = recoverGrokAuthAfterRejection(REJECTED_TOKEN);
    logoutGrok();
    await expect(pending).resolves.toBe('superseded');
    expect(fetchMock).not.toHaveBeenCalled();

    // 冷却必须还没被占用 —— 否则紧接着被拒的新 token 最多 60s 内无法自愈。
    bound = true;
    seedCredentials({ access_token: 'second-access-token', refresh_token: 'refresh-token-v2' });
    resetGrokOAuthMemoryCache();
    await expect(recoverGrokAuthAfterRejection('second-access-token')).resolves.toBe('refreshed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('未登录 / 未绑定当前数据归属时不碰凭证', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('superseded');

    seedCredentials();
    bound = false;
    await expect(recoverGrokAuthAfterRejection(REJECTED_TOKEN)).resolves.toBe('superseded');
    expect(readStored()?.access_token).toBe('rejected-access-token');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/*
 * 测试价值
 * - 生产入口与可观察结果:getGrokAccessToken(订阅桥、用量、模型与媒体发现每次取 token 的入口)
 *   与 invalidateXaiBridgeAuth(上游拒绝后的强制收口);观察 token endpoint 请求次数、本机凭证
 *   是否清除,以及 bootstrap 经 setXaiAuthInvalidatedHandler 注入的 UI 通知。
 * - Bug／规则依据:巡检指纹 5c1148d40b566075(单机约 3 小时 116 次 `xai token 刷新失败`,
 *   全部 rejected);决策 dec-xai-expired-refresh-rejected 1A;RFC 6749 §5.2。
 * - 现有覆盖缺口:上方用例只走 recoverGrokAuthAfterRejection,常规到期刷新拿到 invalid_grant 后
 *   丢弃结论、保留凭证并每次重刷的分支没有覆盖;UI 通知只在 mock 了凭证服务的测试里出现过。
 * - 最小失败输入:已过期凭证 + token endpoint 400 {error:'invalid_grant'},连续或并发调用。
 * - tier:unit(内存凭证库 + 注入 fetch,不联网)。
 */
describe('getGrokAccessToken 常规到期刷新被服务端作废', () => {
  const EXPIRED_TOKEN = 'expired-access-token';
  const seedExpired = (overrides: Record<string, unknown> = {}) =>
    seedCredentials({ access_token: EXPIRED_TOKEN, expires_at: Date.now() - 1_000, ...overrides });
  const settle = (promise: Promise<string>) =>
    promise.then((token) => `resolved:${token}`, () => 'rejected');
  const loggedOut = vi.fn();

  beforeEach(() => {
    loggedOut.mockClear();
    setXaiAuthInvalidatedHandler(loggedOut);
  });
  afterEach(() => setXaiAuthInvalidatedHandler(() => {}));

  it('只发一次刷新请求,清凭证、保留重新连接展示并通知 UI,之后不再重刷', async () => {
    seedExpired();
    const fetchMock = vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' }));
    vi.stubGlobal('fetch', fetchMock);

    const results: string[] = [];
    for (let i = 0; i < 5; i += 1) results.push(await settle(getGrokAccessToken()));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results).toEqual(Array(5).fill('rejected'));
    expect(readStored()).toBeNull();
    expect(retainPresentation).toHaveBeenCalledWith('xai');
    expect(loggedOut).toHaveBeenCalledTimes(1);
    expect(loggedOut).toHaveBeenCalledWith('xai');
  });

  it('并发取 token 时排队的调用不再拿同一枚作废的 refresh_token 重发', async () => {
    seedExpired();
    const fetchMock = vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' }));
    vi.stubGlobal('fetch', fetchMock);

    const results = await Promise.all([1, 2, 3].map(() => settle(getGrokAccessToken())));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results).toEqual(['rejected', 'rejected', 'rejected']);
    expect(loggedOut).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['429 限流(即使响应体带 invalid_grant)', () => tokenResponse(429, { error: 'invalid_grant' })],
    ['503', () => tokenResponse(503, { error: 'invalid_grant' })],
    ['非 JSON 的 400', () => tokenResponse(400, '<html>invalid_grant</html>')],
    ['网络异常', () => { throw new Error('network down'); }],
  ])('%s 不是作废证据,保留登录态', async (_label, respond) => {
    seedExpired();
    vi.stubGlobal('fetch', vi.fn(async () => respond()));

    await expect(getGrokAccessToken()).resolves.toBe(EXPIRED_TOKEN);
    expect(readStored()?.access_token).toBe(EXPIRED_TOKEN);
    expect(retainPresentation).not.toHaveBeenCalled();
    expect(loggedOut).not.toHaveBeenCalled();
  });

  it('刷新在途时用户重新登录 —— 旧 invalid_grant 不删新凭证,本次改用新凭证', async () => {
    seedExpired();
    vi.stubGlobal('fetch', vi.fn(async () => {
      store.set(SECRET_ID, JSON.stringify({
        access_token: 'relogin-access-token',
        refresh_token: 'refresh-token-from-relogin',
        expires_at: Date.now() + 3600_000,
      }));
      resetGrokOAuthMemoryCache();
      return tokenResponse(400, { error: 'invalid_grant' });
    }));

    await expect(getGrokAccessToken()).resolves.toBe('relogin-access-token');
    expect(readStored()?.refresh_token).toBe('refresh-token-from-relogin');
    expect(loggedOut).not.toHaveBeenCalled();
  });

  it('额外 Grok 账号走同一出口,只清它自己', async () => {
    seedCredentials();
    store.set('xai-second', JSON.stringify({
      access_token: 'second-expired', refresh_token: 'second-refresh', expires_at: Date.now() - 1_000,
    }));
    const fetchMock = vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await settle(getGrokAccessToken('xai-second'))).toBe('rejected');
    expect(await settle(getGrokAccessToken('xai-second'))).toBe('rejected');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.has('xai-second')).toBe(false);
    expect(peekGrokAccessToken()).toBe(REJECTED_TOKEN);
    expect(loggedOut).toHaveBeenCalledTimes(1);
    expect(loggedOut).toHaveBeenCalledWith('xai-second');
  });

  it('上游拒绝后的强制收口经同一出口只通知一次 UI', async () => {
    seedCredentials();
    vi.stubGlobal('fetch', vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' })));

    await expect(invalidateXaiBridgeAuth({
      status: 403,
      body: '{"code":"unauthenticated:bad-credentials"}',
      failedAccessToken: REJECTED_TOKEN,
    })).resolves.toBe('logged_out');
    expect(readStored()).toBeNull();
    expect(loggedOut).toHaveBeenCalledTimes(1);
    expect(loggedOut).toHaveBeenCalledWith('xai');
  });
});

/*
 * 测试价值
 * - 生产入口与可观察结果:getGrokAccessToken 与 invalidateXaiBridgeAuth;观察调用是抛错还是返回
 *   旧 token、token endpoint 请求次数、UI 通知,以及并发排队调用能否结束。
 * - Bug／规则依据:Gatekeeper 终审 P1 —— 失效出口在刷新锁内执行后,清凭证失败的异常被锁外层
 *   catch 记成 warn,常规路径回落过期 token、强制路径退化成 unchanged(基线会传播该异常);
 *   RFC 6749 §5.2、RFC 9700 §4.14。
 * - 现有覆盖缺口:上方用例的凭证库替身删除永远成功,收口失败分支没有任何覆盖。
 * - 最小失败输入:已过期凭证 + token endpoint 400 {error:'invalid_grant'} + 删除凭证失败。
 * - tier:unit(内存凭证库 + 注入 fetch,不联网)。
 */
describe('作废后清凭证失败', () => {
  const loggedOut = vi.fn();
  const seedExtraExpired = () =>
    store.set('xai-second', JSON.stringify({
      access_token: 'second-expired', refresh_token: 'second-refresh', expires_at: Date.now() - 1_000,
    }));

  beforeEach(() => {
    loggedOut.mockClear();
    setXaiAuthInvalidatedHandler(loggedOut);
  });
  afterEach(() => setXaiAuthInvalidatedHandler(() => {}));

  it('额外账号删除失败:本次抛错不回落旧 token、不通知 UI,之后也不再重放作废的 refresh_token', async () => {
    seedExtraExpired();
    removeFailure.extraReturnsFalse = true;
    const fetchMock = vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(getGrokAccessToken('xai-second')).rejects.toThrow('Failed to remove xAI credentials');
    await expect(getGrokAccessToken('xai-second')).rejects.toThrow('Failed to remove xAI credentials');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(loggedOut).not.toHaveBeenCalled();

    // 删除恢复后下一次调用即完成收口,同样不再发刷新请求。
    removeFailure.extraReturnsFalse = false;
    await expect(getGrokAccessToken('xai-second')).rejects.toThrow('xAI 未登录');
    expect(store.has('xai-second')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(loggedOut).toHaveBeenCalledWith('xai-second');
  });

  it('内置 xai 的 secret store 删除抛错:本次不返回旧 token,之后在未绑定处失败且不再发刷新请求', async () => {
    seedCredentials({ access_token: 'expired-access-token', expires_at: Date.now() - 1_000 });
    removeFailure.builtinThrows = true;
    const fetchMock = vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(getGrokAccessToken()).rejects.toThrow('EPERM: secret store remove');
    await expect(getGrokAccessToken()).rejects.toThrow('not bound');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(loggedOut).not.toHaveBeenCalled();
  });

  it('强制收口删除失败时把异常传给调用方,与基线一致', async () => {
    store.set('xai-second', JSON.stringify({
      access_token: 'second-token', refresh_token: 'second-refresh', expires_at: Date.now() + 3600_000,
    }));
    removeFailure.extraReturnsFalse = true;
    vi.stubGlobal('fetch', vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' })));

    await expect(invalidateXaiBridgeAuth({
      status: 403,
      body: '{"code":"unauthenticated:bad-credentials"}',
      failedAccessToken: 'second-token',
    }, 'xai-second')).rejects.toThrow('Failed to remove xAI credentials');
    expect(store.has('xai-second')).toBe(true);
    expect(loggedOut).not.toHaveBeenCalled();
  });

  it('删除失败与 owner 切换叠加时按 owner 边界失败,订阅桥据此回 503 而不是 authentication_error', async () => {
    seedExtraExpired();
    removeFailure.extraReturnsFalse = true;
    let releaseBoundary: (() => void) | null = null;
    removeFailure.duringExtraRemove = () => { releaseBoundary = beginAppSessionBoundary(); };
    vi.stubGlobal('fetch', vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' })));

    try {
      const error = await getGrokAccessToken('xai-second').then(() => null, (err: unknown) => err);
      expect(isOwnerBoundaryPendingError(error)).toBe(true);
    } finally {
      (releaseBoundary as (() => void) | null)?.();
    }
    expect(loggedOut).not.toHaveBeenCalled();
  });

  it('并发排队的调用都能结束,不被收口失败卡住', async () => {
    seedExtraExpired();
    removeFailure.extraReturnsFalse = true;
    const fetchMock = vi.fn(async () => tokenResponse(400, { error: 'invalid_grant' }));
    vi.stubGlobal('fetch', fetchMock);

    const results = await Promise.allSettled([1, 2, 3].map(() => getGrokAccessToken('xai-second')));

    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

it.each(['boundary', 'policy'] as const)('preserves credentials when %s becomes invalid during token exchange', async (reason) => {
  seedCredentials();
  const before = store.get(SECRET_ID);
  const generation = getGrokOAuthCredentialGeneration();
  let current = true;
  vi.spyOn(CallbackListener.prototype, 'start').mockResolvedValue(56121);
  vi.spyOn(CallbackListener.prototype, 'waitForCode').mockResolvedValue('fake-code');
  vi.stubGlobal('fetch', vi.fn(async (_input, init) => {
    if (init?.method === 'POST') {
      current = false;
      return tokenResponse(200, { access_token: 'new-fake-access', refresh_token: 'new-fake-refresh' });
    }
    return tokenResponse(200, {});
  }));
  const result = await runGrokOAuthLogin({
    assertCurrent: () => { if (reason === 'boundary' && !current) throw new Error('card withdrawn'); },
    beforeCommit: async () => { if (reason === 'policy' && !current) throw new Error('card withdrawn'); },
  });
  expect(result).toMatchObject({ ok: false, reason: 'card withdrawn' });
  expect(store.get(SECRET_ID)).toBe(before);
  expect(getGrokOAuthCredentialGeneration()).toBe(generation);
});
