import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createCredentialsSync,
  type CredentialsPayload,
  type CredentialsSyncDeps,
} from '../credentialsSync.js';
import {
  createModelAccessCredentialsStore,
  type CredentialsStoreIo,
} from '../credentialsStore.js';
import type { ModelAccessStatus } from '../../../shared/modelAccess.js';

function memoryIo(): CredentialsStoreIo {
  let content: string | null = null;
  return {
    read: () => content,
    write: (text) => {
      content = text;
    },
    remove: () => {
      content = null;
    },
  };
}

function serverError(code: string, statusCode: number): Error & { code: string; statusCode: number } {
  return Object.assign(new Error(code), { code, statusCode });
}

interface Harness {
  sync: ReturnType<typeof createCredentialsSync>;
  statuses: ModelAccessStatus[];
  written: string[];
  fetchMock: ReturnType<typeof vi.fn>;
  rotateMock: ReturnType<typeof vi.fn>;
  store: ReturnType<typeof createModelAccessCredentialsStore>;
  setLocalKey(key: string | null): void;
}

function makeHarness(overrides: Partial<CredentialsSyncDeps> = {}): Harness {
  const store = createModelAccessCredentialsStore(memoryIo());
  const statuses: ModelAccessStatus[] = [];
  const written: string[] = [];
  let localKey: string | null = null;
  const fetchMock = vi.fn<() => Promise<CredentialsPayload>>();
  const rotateMock = vi.fn<() => Promise<CredentialsPayload>>();
  const sync = createCredentialsSync({
    fetchCredentials: fetchMock,
    rotateCredentials: rotateMock,
    readXdKey: () => localKey,
    writeXdKey: async (key) => {
      written.push(key);
      localKey = key;
      return true;
    },
    store,
    onStatusChange: (s) => statuses.push(s),
    retryDelaysMs: [1, 1],
    sleep: () => Promise.resolve(),
    ...overrides,
  });
  return {
    sync,
    statuses,
    written,
    fetchMock,
    rotateMock,
    store,
    setLocalKey: (k) => {
      localKey = k;
    },
  };
}

describe('credentialsSync', () => {
  it('does not fetch credentials while the provider is disabled and resumes after enabling', async () => {
    let enabled = false;
    const h = makeHarness({ isProviderEnabled: () => enabled });
    h.setLocalKey('sk-kept');
    h.fetchMock.mockResolvedValue({ endpoint: 'https://gateway.test.invalid', apiKey: 'sk-restored' });

    h.sync.handleAuthChange({ isAuthenticated: true, userId: 'user-a' });
    await h.sync.sync();
    await h.sync.resyncAfterKeyRejection();
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.written).toEqual([]);
    expect(h.sync.getStatus().state).toBe('idle');

    enabled = true;
    h.sync.handleProviderAccessChange();
    await h.sync.sync();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(h.written).toEqual(['sk-restored']);
    expect(h.sync.getStatus().state).toBe('ok');
  });

  it('discards an in-flight response after disabling, including after immediate re-enabling', async () => {
    let enabled = true;
    const h = makeHarness({ isProviderEnabled: () => enabled });
    const pending: Array<(value: CredentialsPayload) => void> = [];
    h.fetchMock.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    h.sync.handleAuthChange({ isAuthenticated: true, userId: 'user-a' });
    const first = h.sync.sync();

    enabled = false;
    h.sync.handleProviderAccessChange();
    enabled = true;
    h.sync.handleProviderAccessChange();
    const second = h.sync.sync();
    expect(h.fetchMock).toHaveBeenCalledTimes(2);

    pending[0]({ endpoint: 'https://gateway.test.invalid', apiKey: 'sk-stale' });
    await first;
    expect(h.written).toEqual([]);
    pending[1]({ endpoint: 'https://gateway.test.invalid', apiKey: 'sk-current' });
    await second;
    expect(h.written).toEqual(['sk-current']);
  });

  it('does not retry credentials after the provider is disabled during backoff', async () => {
    let enabled = true;
    const h = makeHarness({
      isProviderEnabled: () => enabled,
      sleep: async () => { enabled = false; },
    });
    h.fetchMock.mockRejectedValue(serverError('GATEWAY_ERROR', 502));

    await h.sync.sync();

    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(h.written).toEqual([]);
  });

  it('owner switch reloads endpoint metadata from the new owner namespace', () => {
    let owner = 'user-a';
    const contents = new Map<string, string>();
    const store = createModelAccessCredentialsStore(
      {
        read: () => contents.get(owner) ?? null,
        write: (text) => {
          contents.set(owner, text);
        },
        remove: () => {
          contents.delete(owner);
        },
      },
      () => owner,
    );

    store.setServerCredentials('https://tenant-a.test.invalid/');
    owner = 'user-b';
    expect(store.getServerEndpoint()).toBeNull();

    store.setServerCredentials('https://tenant-b.test.invalid/');
    owner = 'user-a';
    expect(store.getServerEndpoint()).toBe('https://tenant-a.test.invalid');
  });

  it('成功:写 key + 记录 server endpoint,状态 syncing → ok', async () => {
    const h = makeHarness();
    h.fetchMock.mockResolvedValue({ endpoint: 'https://laxa.test.invalid/', apiKey: 'sk-u1' });

    const result = await h.sync.sync();
    expect(result.state).toBe('ok');
    expect(result.source).toBe('server');
    expect(result.endpoint).toBe('https://laxa.test.invalid');
    expect(h.written).toEqual(['sk-u1']);
    expect(h.statuses.map((s) => s.state)).toEqual(['syncing', 'ok']);
  });

  it('值未变:不写 key(不触发 codex 重启),endpoint 照常刷新', async () => {
    const h = makeHarness();
    h.setLocalKey('sk-u1');
    h.fetchMock.mockResolvedValue({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-u1' });

    const result = await h.sync.sync();
    expect(result.state).toBe('ok');
    expect(h.written).toEqual([]);
    expect(h.store.getServerEndpoint()).toBe('https://laxa.test.invalid');
  });

  it('503 → disabled 终态:不写任何东西,重复 sync 不再打服务端;retry 可重新发起', async () => {
    const h = makeHarness();
    h.fetchMock.mockRejectedValue(serverError('MODEL_ACCESS_DISABLED', 503));

    const first = await h.sync.sync();
    expect(first.state).toBe('disabled');
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(h.written).toEqual([]);
    expect(h.store.getSource()).toBeNull();

    await h.sync.sync();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);

    h.fetchMock.mockResolvedValue({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-u1' });
    const retried = await h.sync.retry();
    expect(retried.state).toBe('ok');
  });

  it('403 ORG_NOT_SUPPORTED → unsupported 终态,不重试', async () => {
    const h = makeHarness();
    h.fetchMock.mockRejectedValue(serverError('ORG_NOT_SUPPORTED', 403));

    const result = await h.sync.sync();
    expect(result.state).toBe('unsupported');
    expect(h.fetchMock).toHaveBeenCalledTimes(1);

    await h.sync.sync();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('网络/5xx 失败:退避重试用尽后 failed,本地既有 key 不受影响', async () => {
    const h = makeHarness();
    h.setLocalKey('sk-old');
    h.fetchMock.mockRejectedValue(serverError('GATEWAY_ERROR', 502));

    const result = await h.sync.sync();
    expect(result.state).toBe('failed');
    expect(result.errorCode).toBe('SYNC_FAILED');
    expect(h.fetchMock).toHaveBeenCalledTimes(3);
    expect(h.written).toEqual([]);
  });

  it('写 key 失败(safeStorage 不可用)→ failed(SAFE_STORAGE_UNAVAILABLE)', async () => {
    const h = makeHarness({ writeXdKey: async () => false });
    h.fetchMock.mockResolvedValue({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-u1' });

    const result = await h.sync.sync();
    expect(result.state).toBe('failed');
    expect(result.errorCode).toBe('SAFE_STORAGE_UNAVAILABLE');
    expect(h.store.getSource()).toBeNull();
  });

  it('并发 sync single-flight:请求只发一次', async () => {
    const h = makeHarness();
    let resolveFetch!: (v: CredentialsPayload) => void;
    h.fetchMock.mockReturnValue(
      new Promise<CredentialsPayload>((r) => {
        resolveFetch = r;
      }),
    );

    const p1 = h.sync.sync();
    const p2 = h.sync.sync();
    resolveFetch({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-u1' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.state).toBe('ok');
    expect(r2.state).toBe('ok');
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('登出作废在途重试:handleAuthChange(false) 后不再继续尝试', async () => {
    const h = makeHarness();
    let failCount = 0;
    h.fetchMock.mockImplementation(() => {
      failCount++;
      if (failCount === 1) {
        h.sync.handleAuthChange({ isAuthenticated: false });
      }
      return Promise.reject(serverError('GATEWAY_ERROR', 502));
    });

    const result = await h.sync.sync();
    expect(result.state).toBe('idle');
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rotate:调 rotate 接口并覆盖本地;等待在途 sync 完成后执行', async () => {
    const h = makeHarness();
    h.fetchMock.mockResolvedValue({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-u1' });
    await h.sync.sync();

    h.rotateMock.mockResolvedValue({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-u2' });
    const rotated = await h.sync.rotate();
    expect(rotated.state).toBe('ok');
    expect(h.written).toEqual(['sk-u1', 'sk-u2']);
  });

  it('rotate 失败:错误原样上抛,状态不误翻 ok', async () => {
    const h = makeHarness();
    h.rotateMock.mockRejectedValue(serverError('GATEWAY_ERROR', 502));
    await expect(h.sync.rotate()).rejects.toMatchObject({ code: 'GATEWAY_ERROR' });
  });

  it('手填标记:noteManualKeySaved → source=manual;noteManualKeyRemoved → 清标记', () => {
    const h = makeHarness();
    h.sync.noteManualKeySaved();
    expect(h.store.getSource()).toBe('manual');
    expect(h.store.getServerEndpoint()).toBeNull();

    h.sync.noteManualKeyRemoved();
    expect(h.store.getSource()).toBeNull();
  });

  it('异常 2xx 响应(空 key / 坏 endpoint)不覆盖本地凭据,按可重试失败处理', async () => {
    const h = makeHarness();
    h.setLocalKey('sk-old');
    h.fetchMock.mockResolvedValue({ endpoint: 'not-a-url', apiKey: '' });

    const result = await h.sync.sync();
    expect(result.state).toBe('failed');
    expect(h.written).toEqual([]);
    expect(h.store.getSource()).toBeNull();
  });

  it('换号(A→B,不经过登出)作废 A 的在途响应:不写盘,并为 B 发起新请求', async () => {
    const h = makeHarness();
    const resolvers: Array<(v: CredentialsPayload) => void> = [];
    h.fetchMock.mockImplementation(
      () => new Promise<CredentialsPayload>((r) => resolvers.push(r)),
    );

    h.sync.handleAuthChange({ isAuthenticated: true, userId: 'user-a' });
    await Promise.resolve();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);

    h.sync.handleAuthChange({ isAuthenticated: true, userId: 'user-b' });
    await Promise.resolve();
    expect(h.fetchMock).toHaveBeenCalledTimes(2);

    resolvers[0]({ endpoint: 'https://tenant-a.test.invalid', apiKey: 'sk-a' });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.written).toEqual([]);

    resolvers[1]({ endpoint: 'https://tenant-b.test.invalid', apiKey: 'sk-b' });
    await vi.waitFor(() => {
      expect(h.sync.getStatus().state).toBe('ok');
    });
    expect(h.written).toEqual(['sk-b']);
    expect(h.store.getServerEndpoint()).toBe('https://tenant-b.test.invalid');
  });

  it('同账号跨区作废旧 realm 的在途响应,并从新 realm 重新同步', async () => {
    const h = makeHarness();
    const resolvers: Array<(v: CredentialsPayload) => void> = [];
    h.fetchMock.mockImplementation(
      () => new Promise<CredentialsPayload>((resolve) => resolvers.push(resolve)),
    );

    h.sync.handleAuthChange({ isAuthenticated: true, userId: 'user-a', realm: 'cn' });
    await Promise.resolve();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);

    h.sync.handleAuthChange({ isAuthenticated: true, userId: 'user-a', realm: 'global' });
    await Promise.resolve();
    expect(h.fetchMock).toHaveBeenCalledTimes(2);

    resolvers[0]({ endpoint: 'https://cn.test.invalid', apiKey: 'sk-cn' });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.written).toEqual([]);

    resolvers[1]({ endpoint: 'https://global.test.invalid', apiKey: 'sk-global' });
    await vi.waitFor(() => {
      expect(h.sync.getStatus().state).toBe('ok');
    });
    expect(h.written).toEqual(['sk-global']);
    expect(h.store.getServerEndpoint()).toBe('https://global.test.invalid');
  });

  it('登录触发 handleAuthChange(true) 自动同步', async () => {
    const h = makeHarness();
    h.fetchMock.mockResolvedValue({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-u1' });

    h.sync.handleAuthChange({ isAuthenticated: true });
    await vi.waitFor(() => {
      expect(h.sync.getStatus().state).toBe('ok');
    });
  });

  describe('recoverFromFailure', () => {
    const MINUTE = 60_000;
    const credentials = { endpoint: 'https://laxa.test.invalid', apiKey: 'sk-u1' };
    const login = (userId: string) => ({ isAuthenticated: true, userId, realm: 'global' as const });
    const flush = () => vi.advanceTimersByTimeAsync(0);

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function failedLogin(error: Error, overrides: Partial<CredentialsSyncDeps> = {}) {
      const h = makeHarness(overrides);
      h.fetchMock.mockRejectedValue(error);
      h.sync.handleAuthChange(login('user-a'));
      await flush();
      expect(h.sync.getStatus()).toMatchObject({ state: 'failed', errorCode: 'SYNC_FAILED' });
      h.fetchMock.mockClear();
      return h;
    }

    it('retries once per interval and recovers when the service is back', async () => {
      const h = await failedLogin(serverError('GATEWAY_ERROR', 502));
      h.sync.recoverFromFailure(MINUTE);
      expect(h.fetchMock).not.toHaveBeenCalled();

      vi.advanceTimersByTime(MINUTE);
      h.sync.recoverFromFailure(MINUTE);
      h.sync.recoverFromFailure(MINUTE);
      await flush();
      expect(h.fetchMock).toHaveBeenCalledTimes(3);
      h.sync.recoverFromFailure(MINUTE);
      expect(h.fetchMock).toHaveBeenCalledTimes(3);

      vi.advanceTimersByTime(MINUTE);
      h.fetchMock.mockResolvedValue(credentials);
      h.sync.recoverFromFailure(MINUTE);
      await flush();
      expect(h.sync.getStatus().state).toBe('ok');
      vi.advanceTimersByTime(MINUTE);
      h.sync.recoverFromFailure(MINUTE);
      expect(h.fetchMock).toHaveBeenCalledTimes(4);
    });

    it('waits as long as the server asks', async () => {
      const retryAt = Date.now() + 5 * MINUTE;
      const h = makeHarness();
      h.fetchMock.mockRejectedValue(Object.assign(serverError('RATE_LIMITED', 429), { retryAt }));
      h.sync.handleAuthChange(login('user-a'));
      await flush();
      expect(h.sync.getStatus().state).toBe('failed');
      vi.advanceTimersByTime(4 * MINUTE);
      h.sync.recoverFromFailure(MINUTE);
      await flush();
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(MINUTE);
      h.sync.recoverFromFailure(MINUTE);
      expect(h.fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['UNAUTHORIZED', 401, 0],
      ['ACCOUNT_UNAVAILABLE', 401, 0],
      ['PAYMENT_REQUIRED', 402, 0],
      ['NETWORK_ERROR', 0, 1],
      ['EMPTY_RESPONSE', 200, 1],
    ])('retries only failures that can go away: %s (%i)', async (code, statusCode, calls) => {
      const h = await failedLogin(serverError(code, statusCode));
      vi.advanceTimersByTime(MINUTE);
      h.sync.recoverFromFailure(MINUTE);
      expect(h.fetchMock).toHaveBeenCalledTimes(calls);
    });

    it('does nothing after sign-out or once a key was entered by hand', async () => {
      const h = await failedLogin(serverError('GATEWAY_ERROR', 502));
      vi.advanceTimersByTime(MINUTE);
      h.sync.noteManualKeySaved();
      h.sync.recoverFromFailure(MINUTE);
      h.sync.handleAuthChange({ isAuthenticated: false });
      h.sync.recoverFromFailure(MINUTE);
      expect(h.fetchMock).not.toHaveBeenCalled();
    });

    it('drops the old account result when the account changes during recovery', async () => {
      const h = await failedLogin(serverError('GATEWAY_ERROR', 502));
      vi.advanceTimersByTime(MINUTE);
      let finish!: (value: CredentialsPayload) => void;
      h.fetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      h.fetchMock.mockResolvedValue({ ...credentials, apiKey: 'sk-b' });
      h.sync.recoverFromFailure(MINUTE);
      h.sync.handleAuthChange(login('user-b'));
      finish({ ...credentials, apiKey: 'sk-a' });
      await flush();
      expect(h.written).toEqual(['sk-b']);
      expect(h.sync.getStatus().state).toBe('ok');
    });

    it('does not schedule background timers when autoRecovery is omitted (desktop default)', async () => {
      const retryAt = Date.now() + 9_000;
      const h = makeHarness({ retryDelaysMs: [2_000, 8_000] });
      h.fetchMock.mockRejectedValueOnce(Object.assign(serverError('RATE_LIMITED', 429), { retryAt }));
      h.fetchMock.mockResolvedValue(credentials);
      h.sync.handleAuthChange(login('user-a'));
      await flush();
      expect(h.sync.getStatus().state).toBe('failed');
      expect(h.fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
      expect(h.sync.getStatus().state).toBe('failed');
    });

    it('schedules bounded autoRecovery at retryAt and clears the timer on sign-out, account switch, or manual key', async () => {
      const autoRecovery = { minIntervalMs: MINUTE, maxDelayMs: 5 * MINUTE, maxAttempts: 3 };
      const retryAt = Date.now() + 9_000;
      const h = makeHarness({ retryDelaysMs: [2_000, 8_000], autoRecovery });
      h.fetchMock.mockRejectedValueOnce(Object.assign(serverError('RATE_LIMITED', 429), { retryAt }));
      h.fetchMock.mockResolvedValue(credentials);
      h.sync.handleAuthChange(login('user-a'));
      await flush();
      expect(h.sync.getStatus().state).toBe('failed');
      expect(h.fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(8_999);
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.fetchMock).toHaveBeenCalledTimes(2);
      expect(h.sync.getStatus().state).toBe('ok');

      const capped = makeHarness({ retryDelaysMs: [2_000, 8_000], autoRecovery });
      capped.fetchMock.mockImplementation(() =>
        Promise.reject(Object.assign(serverError('RATE_LIMITED', 429), { retryAt: Date.now() + 9_000 })),
      );
      capped.sync.handleAuthChange(login('user-a'));
      await flush();
      expect(capped.fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(capped.fetchMock).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(capped.fetchMock).toHaveBeenCalledTimes(4);

      const tooLong = makeHarness({ retryDelaysMs: [2_000, 8_000], autoRecovery });
      tooLong.fetchMock.mockRejectedValue(
        Object.assign(serverError('RATE_LIMITED', 429), { retryAt: Date.now() + 10 * MINUTE }),
      );
      tooLong.sync.handleAuthChange(login('user-a'));
      await flush();
      await vi.advanceTimersByTimeAsync(15 * MINUTE);
      expect(tooLong.fetchMock).toHaveBeenCalledTimes(1);

      const signedOut = makeHarness({ retryDelaysMs: [2_000, 8_000], autoRecovery });
      signedOut.fetchMock.mockRejectedValue(
        Object.assign(serverError('RATE_LIMITED', 429), { retryAt: Date.now() + 9_000 }),
      );
      signedOut.sync.handleAuthChange(login('user-a'));
      await flush();
      signedOut.sync.handleAuthChange({ isAuthenticated: false });
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(signedOut.fetchMock).toHaveBeenCalledTimes(1);

      const switched = makeHarness({ retryDelaysMs: [2_000, 8_000], autoRecovery });
      switched.fetchMock
        .mockRejectedValueOnce(Object.assign(serverError('RATE_LIMITED', 429), { retryAt: Date.now() + 9_000 }))
        .mockResolvedValue({ ...credentials, apiKey: 'sk-b' });
      switched.sync.handleAuthChange(login('user-a'));
      await flush();
      switched.sync.handleAuthChange(login('user-b'));
      await flush();
      expect(switched.fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(switched.fetchMock).toHaveBeenCalledTimes(2);
      expect(switched.written).toEqual(['sk-b']);
    });
  });

  describe('resyncAfterKeyRejection(Key 被拒后的静默同步)', () => {
    async function okHarness(overrides: Partial<CredentialsSyncDeps> = {}) {
      const h = makeHarness(overrides);
      h.fetchMock.mockResolvedValueOnce({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-old' });
      await h.sync.sync();
      expect(h.sync.getStatus().state).toBe('ok');
      h.statuses.length = 0;
      h.fetchMock.mockReset();
      return h;
    }

    it.each([
      ['5xx', () => Promise.reject(serverError('INTERNAL', 500))],
      ['网络错误', () => Promise.reject(new Error('socket hang up'))],
      ['payload 不合法', () => Promise.resolve({ endpoint: '', apiKey: '' })],
    ])('可重试失败(%s)重试用尽后保持 ok,不广播 syncing / failed', async (_label, failure) => {
      const h = await okHarness();
      h.fetchMock.mockImplementation(failure as () => Promise<CredentialsPayload>);

      const result = await h.sync.resyncAfterKeyRejection();
      expect(h.fetchMock).toHaveBeenCalledTimes(3);
      expect(result.state).toBe('ok');
      expect(h.sync.getStatus().state).toBe('ok');
      expect(h.statuses).toEqual([]);
      expect(h.written).toEqual(['sk-old']);
    });

    it('从 failed 出发的静默失败保持 failed', async () => {
      const h = makeHarness();
      h.fetchMock.mockRejectedValue(serverError('INTERNAL', 500));
      await h.sync.sync();
      expect(h.sync.getStatus().state).toBe('failed');
      h.statuses.length = 0;

      const result = await h.sync.resyncAfterKeyRejection();
      expect(result.state).toBe('failed');
      expect(h.statuses).toEqual([]);
    });

    it('拿到新 Key:写入并转 ok,与 sync() 一致(不广播 syncing)', async () => {
      const h = await okHarness();
      h.fetchMock.mockResolvedValue({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-new' });

      const result = await h.sync.resyncAfterKeyRejection();
      expect(result.state).toBe('ok');
      expect(h.written).toEqual(['sk-old', 'sk-new']);
      expect(h.statuses.map((s) => s.state)).toEqual(['ok']);
    });

    it.each([
      [503, 'MODEL_ACCESS_DISABLED', 'disabled'],
      [403, 'ORG_NOT_SUPPORTED', 'unsupported'],
    ] as const)('服务端 %s 是确定终态,照常转 %s', async (statusCode, code, state) => {
      const h = await okHarness();
      h.fetchMock.mockRejectedValue(serverError(code, statusCode));

      const result = await h.sync.resyncAfterKeyRejection();
      expect(result.state).toBe(state);
      expect(h.statuses.map((s) => s.state)).toEqual([state]);
      await h.sync.resyncAfterKeyRejection();
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
    });

    it('写 key 失败:保持原状态,不转 failed', async () => {
      let allowWrite = true;
      const h = await okHarness({
        writeXdKey: async () => allowWrite,
      });
      allowWrite = false;
      h.fetchMock.mockResolvedValue({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-new' });

      const result = await h.sync.resyncAfterKeyRejection();
      expect(result.state).toBe('ok');
      expect(h.statuses).toEqual([]);
    });

    it('同世代已有同步在途时复用,不重复请求', async () => {
      const h = makeHarness();
      let resolveFetch!: (p: CredentialsPayload) => void;
      h.fetchMock.mockImplementation(
        () => new Promise<CredentialsPayload>((resolve) => {
          resolveFetch = resolve;
        }),
      );
      const first = h.sync.sync();
      const second = h.sync.resyncAfterKeyRejection();
      await vi.waitFor(() => expect(h.fetchMock).toHaveBeenCalledTimes(1));
      resolveFetch({ endpoint: 'https://laxa.test.invalid', apiKey: 'sk-1' });
      await expect(second).resolves.toMatchObject({ state: 'ok' });
      await expect(first).resolves.toMatchObject({ state: 'ok' });
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
    });

    it('静默同步在途时 sync() 复用它,失败语义回到 sync():仍转 failed', async () => {
      const h = await okHarness();
      let rejectFirst!: (e: unknown) => void;
      h.fetchMock
        .mockImplementationOnce(
          () => new Promise<CredentialsPayload>((_resolve, reject) => {
            rejectFirst = reject;
          }),
        )
        .mockRejectedValue(serverError('INTERNAL', 500));
      const silent = h.sync.resyncAfterKeyRejection();
      const loud = h.sync.sync();
      await vi.waitFor(() => expect(h.fetchMock).toHaveBeenCalledTimes(1));
      rejectFirst(serverError('INTERNAL', 500));
      await expect(loud).resolves.toMatchObject({ state: 'failed', errorCode: 'SYNC_FAILED' });
      await expect(silent).resolves.toMatchObject({ state: 'failed' });
      expect(h.fetchMock).toHaveBeenCalledTimes(3);
    });

    it('sync() 原有失败语义不变:仍转 failed', async () => {
      const h = await okHarness();
      h.fetchMock.mockRejectedValue(serverError('INTERNAL', 500));

      const result = await h.sync.sync();
      expect(result).toMatchObject({ state: 'failed', errorCode: 'SYNC_FAILED' });
      expect(h.statuses.map((s) => s.state)).toEqual(['syncing', 'failed']);
    });
  });
});
