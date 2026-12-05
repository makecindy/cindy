import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { providerPresetOAuth, type AgentKind, type Provider } from '@cindy/model-providers';

import {
  invalidateKimiAccountUsage,
  setAccountUsageOAuthReader,
  readKimiCodingAccountUsage,
  readOpenCodeGoAccountUsage,
  readZhipuCodingPlanAccountUsage,
  isZhipuCodingPlanProvider,
  parseDeepSeekAccountUsage,
  parseZhipuCodingPlanQuota,
  readProviderAccountUsage,
  recordProviderAccountActivity,
  resetProviderAccountUsageForTest,
  resolveProviderAccountUsage,
  setAccountUsageFetch,
  setAccountUsageKeyReader,
  setAccountUsageNow,
  setAccountUsageOwnerStampReader,
  setAccountUsageProviderReader,
} from '../provider-account-usage.js';

const OPENCODE_GO_USAGE = {
  usage: {
    rolling: { status: 'ok', percent: 25, resetsAt: '2026-11-02T08:00:00Z' },
    weekly: { status: 'ok', percent: 40, resetsAt: '2026-11-08T00:00:00Z' },
    monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00Z' },
  },
};

function mkProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'deepseek',
    name: 'DeepSeek',
    source: 'user',
    agents: ['claude-code', 'codex', 'pi'],
    auth: { method: 'apiKey' },
    routing: {
      'claude-code': { upstream: 'https://api.deepseek.com/anthropic', authStrategy: 'api-key-header' as const },
      codex: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' as const },
      pi: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' as const },
    },
    models: {},
    ...overrides,
  } as Provider;
}

const DEEPSEEK_BALANCE = {
  is_available: true,
  balance_infos: [
    {
      currency: 'CNY',
      total_balance: '194.06',
      granted_balance: '0.00',
      topped_up_balance: '194.06',
    },
  ],
};

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

let nowMs = 1_000_000;

describe('parseDeepSeekAccountUsage', () => {
  it('keeps all documented balance fields and currencies', () => {
    const snapshot = parseDeepSeekAccountUsage(
      {
        is_available: true,
        balance_infos: [
          { currency: 'CNY', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34' },
          { currency: 'USD', total_balance: '1.25', granted_balance: '0.25', topped_up_balance: '1.00' },
        ],
      },
      42,
    );
    expect(snapshot).toEqual({
      kind: 'deepseek-balance',
      isAvailable: true,
      fetchedAt: 42,
      balances: [
        { currency: 'CNY', totalBalance: '12.34', grantedBalance: '2.00', toppedUpBalance: '10.34' },
        { currency: 'USD', totalBalance: '1.25', grantedBalance: '0.25', toppedUpBalance: '1.00' },
      ],
    });
  });

  it('rejects malformed payloads', () => {
    expect(() => parseDeepSeekAccountUsage({ is_available: true }, 1)).toThrow(/invalid/);
    expect(() =>
      parseDeepSeekAccountUsage({ is_available: true, balance_infos: [{}] }, 1),
    ).toThrow(/invalid/);
    expect(() =>
      parseDeepSeekAccountUsage(
        { is_available: 'yes', balance_infos: [] },
        1,
      ),
    ).toThrow(/invalid/);
    // 非十进制字符串（如科学计数 / 注入）不得进入展示层。
    expect(() =>
      parseDeepSeekAccountUsage(
        {
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '1e3', granted_balance: '0', topped_up_balance: '0' }],
        },
        1,
      ),
    ).toThrow(/invalid/);
  });
});

const ZHIPU_QUOTA = {
  code: 200,
  msg: 'Operation successful',
  success: true,
  data: {
    limits: [
      { type: 'TIME_LIMIT', unit: 5, number: 1, usage: 1000, currentValue: 0, remaining: 1000, percentage: 0, nextResetTime: 1793129464999 },
      { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 18, nextResetTime: 1792786868808 },
      { type: 'TOKENS_LIMIT', unit: 6, number: 2, percentage: 44, nextResetTime: 1793129464999 },
    ],
    level: 'pro',
  },
};

describe('parseZhipuCodingPlanQuota', () => {
  it('maps unit 3 to the 5-hour window and unit 6 to weekly, keeping level', () => {
    const snapshot = parseZhipuCodingPlanQuota(ZHIPU_QUOTA, 7);
    expect(snapshot).toEqual({
      kind: 'zhipu-coding-plan-quota',
      noPlan: false,
      level: 'pro',
      fiveHour: { usedPercent: 18, resetsAt: 1792786868808 },
      weekly: { usedPercent: 44, resetsAt: 1793129464999 },
      fetchedAt: 7,
    });
  });

  it('recognizes pay-as-you-go accounts (200 + business error mentioning coding plan)', () => {
    const snapshot = parseZhipuCodingPlanQuota(
      { code: 500, msg: '当前用户不存在coding plan', success: false },
      7,
    );
    expect(snapshot).toMatchObject({ kind: 'zhipu-coding-plan-quota', noPlan: true, level: null });
  });

  it('rejects unrelated business errors and malformed payloads', () => {
    expect(() => parseZhipuCodingPlanQuota({ success: false, msg: 'server busy' }, 1)).toThrow(/invalid/);
    expect(() => parseZhipuCodingPlanQuota({ success: true }, 1)).toThrow(/invalid/);
    expect(() => parseZhipuCodingPlanQuota(null, 1)).toThrow(/invalid/);
  });

  it('classifies unit-less limits by reset order (new plan variant), ignoring TIME_LIMIT', () => {
    // 新套餐 unit 缺失变体：两条 TOKENS_LIMIT，nextResetTime 较近的归 5 小时、
    // 较远的归周限；故意把周限放数组前面，验证不依赖输入顺序。
    const snapshot = parseZhipuCodingPlanQuota(
      {
        success: true,
        data: {
          limits: [
            { type: 'TOKENS_LIMIT', percentage: 53, nextResetTime: 2_000_000_000_000 },
            { type: 'TOKENS_LIMIT', percentage: 44, nextResetTime: 1_000_000_000_000 },
            { type: 'TIME_LIMIT', percentage: 7 },
          ],
          level: 'pro',
        },
      },
      7,
    );
    expect(snapshot.fiveHour).toEqual({ usedPercent: 44, resetsAt: 1_000_000_000_000 });
    expect(snapshot.weekly).toEqual({ usedPercent: 53, resetsAt: 2_000_000_000_000 });
  });

  it('falls back to five-hour for a single unit-less limit (old plan)', () => {
    const snapshot = parseZhipuCodingPlanQuota(
      {
        success: true,
        data: {
          limits: [
            { type: 'TOKENS_LIMIT', percentage: 2, nextResetTime: 1_774_967_594_803 },
            { type: 'TIME_LIMIT', percentage: 0 },
          ],
        },
      },
      7,
    );
    expect(snapshot.fiveHour).toEqual({ usedPercent: 2, resetsAt: 1_774_967_594_803 });
    expect(snapshot.weekly).toBeNull();
  });
});

describe('resolveProviderAccountUsage', () => {
  beforeEach(() => {
    resetProviderAccountUsageForTest();
  });

  it('claims official deepseek origin api-key providers with any runtime key', () => {
    setAccountUsageProviderReader(() => mkProvider());
    setAccountUsageKeyReader((providerId, agent) =>
      providerId === 'deepseek' && agent === 'claude-code' ? 'sk-test' : null,
    );
    expect(resolveProviderAccountUsage('deepseek')).toMatchObject({
      integrationId: 'deepseek-balance-v1',
      endpoint: 'https://api.deepseek.com/user/balance',
      agent: 'claude-code',
      key: 'sk-test',
    });
  });

  it('falls through to a later runtime when the first has no key', () => {
    setAccountUsageProviderReader(() => mkProvider());
    setAccountUsageKeyReader((_id, agent) => (agent === 'pi' ? 'sk-pi' : null));
    expect(resolveProviderAccountUsage('deepseek')?.agent).toBe('pi');
  });

  it('claims zhipu coding-plan routes with the monitor endpoint, not pay-as-you-go', () => {
    setAccountUsageProviderReader(() =>
      mkProvider({
        id: 'glm-coding-plan',
        routing: {
          'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' as const },
          codex: { upstream: 'https://open.bigmodel.cn/api/coding/paas/v4', authStrategy: 'api-key-header' as const },
        },
      }),
    );
    setAccountUsageKeyReader(() => 'glm-key');
    expect(resolveProviderAccountUsage('glm-coding-plan')).toMatchObject({
      integrationId: 'zhipu-coding-plan-quota-v1',
      endpoint: 'https://open.bigmodel.cn/api/monitor/usage/quota/limit',
    });
    // 按量付费（/api/paas）同域不认领。
    setAccountUsageProviderReader(() =>
      mkProvider({
        id: 'zhipu-glm',
        routing: { codex: { upstream: 'https://open.bigmodel.cn/api/paas/v4', authStrategy: 'api-key-header' as const } },
      }),
    );
    expect(resolveProviderAccountUsage('zhipu-glm')).toBeNull();
  });

  it('routes the global coding plan to the z.ai monitor endpoint', () => {
    setAccountUsageProviderReader(() =>
      mkProvider({
        id: 'zai-coding',
        routing: { pi: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' as const } },
      }),
    );
    setAccountUsageKeyReader(() => 'zai-key');
    expect(resolveProviderAccountUsage('zai-coding')).toMatchObject({
      endpoint: 'https://api.z.ai/api/monitor/usage/quota/limit',
    });
  });

  it('never claims proxied base URLs or oauth providers', () => {
    setAccountUsageProviderReader(() =>
      mkProvider({
        routing: { 'claude-code': { upstream: 'https://proxy.example/v1', authStrategy: 'api-key-header' as const } },
      }),
    );
    setAccountUsageKeyReader(() => 'sk-test');
    expect(resolveProviderAccountUsage('deepseek')).toBeNull();

    setAccountUsageProviderReader(() =>
      mkProvider({ auth: { method: 'oauth' as const } }),
    );
    expect(resolveProviderAccountUsage('deepseek')).toBeNull();
  });

  it('rejects lookalike hosts (exact origin match only)', () => {
    setAccountUsageProviderReader(() =>
      mkProvider({
        routing: { 'claude-code': { upstream: 'https://api.deepseek.com.evil.com/anthropic', authStrategy: 'api-key-header' as const } },
      }),
    );
    setAccountUsageKeyReader(() => 'sk-test');
    expect(resolveProviderAccountUsage('deepseek')).toBeNull();
  });
});

describe('isZhipuCodingPlanProvider', () => {
  beforeEach(() => resetProviderAccountUsageForTest());

  it('detects coding-plan endpoints and the builtin preset id, not pay-as-you-go', () => {
    const coding = mkProvider({
      id: 'glm-coding-plan',
      routing: {
        'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' as const },
        codex: { upstream: 'https://open.bigmodel.cn/api/coding/paas/v4', authStrategy: 'api-key-header' as const },
      },
    });
    expect(isZhipuCodingPlanProvider(coding)).toBe(true);
    expect(isZhipuCodingPlanProvider(mkProvider({ id: 'zhipu-coding-plan-cn' }))).toBe(true);
    const payg = mkProvider({
      id: 'zhipu-glm',
      routing: { codex: { upstream: 'https://open.bigmodel.cn/api/paas/v4', authStrategy: 'api-key-header' as const } },
    });
    expect(isZhipuCodingPlanProvider(payg)).toBe(false);
    expect(isZhipuCodingPlanProvider(undefined)).toBe(false);
  });
});

describe('readProviderAccountUsage', () => {
  beforeEach(() => {
    resetProviderAccountUsageForTest();
    nowMs = 1_000_000;
    setAccountUsageNow(() => nowMs);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'owner-a', generation: 1 }));
    setAccountUsageProviderReader(() => mkProvider());
    setAccountUsageKeyReader(() => 'sk-test');
  });

  afterEach(() => {
    resetProviderAccountUsageForTest();
    vi.restoreAllMocks();
  });

  it('reads Step Plan against only the official plan route, shares aliases, and clears rejected credentials', async () => {
    const route = (upstream: string) => ({ upstream, authStrategy: 'api-key-header' as const });
    setAccountUsageProviderReader((id) => mkProvider({ id, routing: {
      ...(id === 'alias' ? { pi: route('https://api.stepfun.com/step_plan/v1') }
        : { 'claude-code': route(id === 'payg' ? 'https://api.stepfun.com/v1'
          : id === 'proxy' ? 'https://proxy.example/step_plan' : id === 'plan' ? 'https://api.deepseek.com' : 'https://api.stepfun.com/step_plan'),
          ...(id === 'plan' ? { pi: route('https://api.stepfun.com/step_plan') } : {}) }),
    } }));
    let key = 'fake-step-plan-key';
    setAccountUsageKeyReader(() => key);
    const response = { schema_version: 1, scope: 'personal_account', quota: { state: 'known', credit_buckets: [
      { type: 'subscription', total: '1600000000', remaining: '983000000', used_percent: 38.5625, expires_at_ms: nowMs + 3600_000, resets_at_ms: null },
    ] } };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => jsonRes(response))
      .mockImplementationOnce(async () => jsonRes({}, 401))
      .mockImplementationOnce(async () => jsonRes({}, 429, { 'Retry-After': '60' }));
    setAccountUsageFetch(fetch);
    for (const providerId of ['payg', 'proxy']) {
      expect(await readProviderAccountUsage({ providerId })).toEqual({ status: 'unsupported' });
    }
    expect(await readProviderAccountUsage({ providerId: 'plan' }, undefined, false)).toEqual({ status: 'unsupported' });
    const [plan, alias] = await Promise.all([
      readProviderAccountUsage({ providerId: 'plan' }),
      readProviderAccountUsage({ providerId: 'alias', agent: 'pi' }),
    ]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://api.stepfun.com/step_plan/v1/usage', expect.objectContaining({
      headers: { Authorization: 'Bearer fake-step-plan-key', Accept: 'application/json' }, redirect: 'error',
    }));
    expect(plan).toMatchObject({ status: 'ready', agent: 'pi', snapshot: {
      kind: 'stepfun-plan-quota', buckets: [{ total: '1600000000', remaining: '983000000', resetsAt: null, usedPercent: 38.5625 }],
    } });
    expect(alias).toMatchObject({ status: 'ready', agent: 'pi' });
    nowMs += 20_000;
    expect(await readProviderAccountUsage({ providerId: 'plan', forceRefresh: true })).toMatchObject({ status: 'unavailable', error: 'auth' });
    expect(await readProviderAccountUsage({ providerId: 'alias' })).toMatchObject({ status: 'unavailable', error: 'auth' });
    key = 'fake-other-step-plan-key';
    expect(await readProviderAccountUsage({ providerId: 'alias' })).toMatchObject({ status: 'unavailable', error: 'rate-limited' });
    expect(await readProviderAccountUsage({ providerId: 'plan' })).toMatchObject({ status: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('shares one official GLM request between the panel and settings for a mixed connection', async () => {
    setAccountUsageProviderReader(() => mkProvider({
      routing: {
        'claude-code': { upstream: 'https://api.deepseek.com/anthropic', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' },
        pi: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' },
      },
    }));
    setAccountUsageKeyReader((_id, agent) => agent === 'codex' ? null : `fake-${agent}-key`);
    let reply!: (response: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(resolve => { reply = resolve; }));
    setAccountUsageFetch(fetch);
    const panel = readZhipuCodingPlanAccountUsage({ providerId: 'mixed' });
    const settings = readProviderAccountUsage({ providerId: 'mixed', agent: 'pi' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://api.z.ai/api/monitor/usage/quota/limit', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'fake-pi-key' }),
    }));
    reply(jsonRes({ data: { limits: [{ type: 'CREDIT_LIMIT', unit: 6, percentage: 35 }] } }));
    const reading = await panel;
    expect(reading).toMatchObject({
      status: 'ready', agent: 'pi', stale: false,
      snapshot: { kind: 'zhipu-coding-plan-quota', weekly: { usedPercent: 35 } },
    });
    expect(await settings).toEqual(reading);
  });

  it('coalesces GLM aliases on the same official endpoint and key while preserving each engine', async () => {
    setAccountUsageProviderReader((id) => mkProvider({
      id,
      routing: id === 'alias'
        ? { pi: { upstream: 'https://open.bigmodel.cn/api/coding/paas/v4', authStrategy: 'api-key-header' } }
        : { 'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' } },
    }));
    setAccountUsageKeyReader(id => id === 'different-account' ? 'fake-other-glm-key' : 'fake-shared-glm-key');
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const usage = new Headers(init?.headers).get('authorization') === 'fake-shared-glm-key' ? 35 : 70;
      return jsonRes({ data: { limits: [{ type: 'CREDIT_LIMIT', unit: 6, percentage: usage }] } });
    });
    setAccountUsageFetch(fetch);
    const [original, alias, other] = await Promise.all([
      readZhipuCodingPlanAccountUsage({ providerId: 'original', forceRefresh: true }),
      readZhipuCodingPlanAccountUsage({ providerId: 'alias', forceRefresh: true }),
      readZhipuCodingPlanAccountUsage({ providerId: 'different-account', forceRefresh: true }),
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(original).toMatchObject({ status: 'ready', agent: 'claude-code', snapshot: { weekly: { usedPercent: 35 } } });
    expect(alias).toMatchObject({ status: 'ready', agent: 'pi', snapshot: { weekly: { usedPercent: 35 } } });
    expect(other).toMatchObject({ status: 'ready', snapshot: { weekly: { usedPercent: 70 } } });
    await expect(readProviderAccountUsage({ providerId: 'alias', agent: 'pi' })).resolves.toEqual(alias);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the shared GLM response available to the alias still using the original key', async () => {
    setAccountUsageProviderReader(id => mkProvider({
      id, routing: { pi: { upstream: 'https://open.bigmodel.cn/api/coding/paas/v4', authStrategy: 'api-key-header' } },
    }));
    let firstKey = 'fake-shared-glm-key';
    setAccountUsageKeyReader(id => id === 'original' ? firstKey : 'fake-shared-glm-key');
    let reply!: (response: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(resolve => { reply = resolve; }));
    setAccountUsageFetch(fetch);
    const original = readZhipuCodingPlanAccountUsage({ providerId: 'original' });
    const alias = readZhipuCodingPlanAccountUsage({ providerId: 'alias' });
    firstKey = 'fake-replacement-glm-key';
    reply(jsonRes({ data: { limits: [{ type: 'CREDIT_LIMIT', unit: 6, percentage: 35 }] } }));
    await expect(original).resolves.toEqual({ status: 'unavailable', error: 'updating' });
    const ready = await alias;
    expect(ready).toMatchObject({ status: 'ready', snapshot: { weekly: { usedPercent: 35 } } });
    await expect(readZhipuCodingPlanAccountUsage({ providerId: 'alias' })).resolves.toEqual(ready);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 503])('cools down a failing GLM background read after HTTP %s', async (status) => {
    setAccountUsageProviderReader(() => mkProvider({
      routing: { pi: { upstream: 'https://open.bigmodel.cn/api/coding/paas/v4', authStrategy: 'api-key-header' } },
    }));
    const fetch = vi.fn(async () => jsonRes({}, status));
    setAccountUsageFetch(fetch);
    const request = { providerId: 'glm' };
    await expect(readZhipuCodingPlanAccountUsage(request)).resolves.toMatchObject({ status: 'unavailable' });
    nowMs += 5_000;
    await readZhipuCodingPlanAccountUsage(request);
    expect(fetch).toHaveBeenCalledTimes(1);
    nowMs += 10_000;
    await readZhipuCodingPlanAccountUsage(request);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('preserves GLM Retry-After for settings while the panel is cooling down', async () => {
    setAccountUsageProviderReader(() => mkProvider({
      routing: { pi: { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' } },
    }));
    const fetch = vi.fn(async () => jsonRes({}, 429, { 'Retry-After': '60' }));
    setAccountUsageFetch(fetch);
    await readZhipuCodingPlanAccountUsage({ providerId: 'glm' });
    nowMs += 5_000;
    await expect(readProviderAccountUsage({ providerId: 'glm', agent: 'pi', forceRefresh: true }))
      .resolves.toMatchObject({ status: 'unavailable', error: 'throttled', retryAt: 1_060_000 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reads the new GLM window at reset even while the usual cache duration would still apply', async () => {
    setAccountUsageProviderReader(() => mkProvider({
      routing: { pi: { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' } },
    }));
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => jsonRes({ data: {
        limits: [{ type: 'CREDIT_LIMIT', unit: 6, percentage: 70, nextResetTime: nowMs + 60_000 }],
      } }))
      .mockImplementationOnce(async () => jsonRes({ data: {
        limits: [{ type: 'CREDIT_LIMIT', unit: 6, percentage: 0 }],
      } }));
    setAccountUsageFetch(fetch);
    await readZhipuCodingPlanAccountUsage({ providerId: 'glm' });
    nowMs += 60_000;
    await expect(readZhipuCodingPlanAccountUsage({ providerId: 'glm' })).resolves.toMatchObject({
      status: 'ready', stale: false, snapshot: { weekly: { usedPercent: 0 } },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('returns unsupported when no official route exists', async () => {
    setAccountUsageProviderReader(() =>
      mkProvider({ routing: { 'claude-code': { upstream: 'https://proxy.example/v1', authStrategy: 'api-key-header' as const } } }),
    );
    await expect(
      readProviderAccountUsage({ providerId: 'deepseek' }),
    ).resolves.toEqual({ status: 'unsupported' });
  });

  it('reports no-credentials when the official route exists without a key', async () => {
    setAccountUsageKeyReader(() => null);
    await expect(
      readProviderAccountUsage({ providerId: 'deepseek' }),
    ).resolves.toEqual({ status: 'unavailable', error: 'no-credentials' });
  });

  it('fetches with bearer auth and returns a ready snapshot', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.deepseek.com/user/balance');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
      return jsonRes(DEEPSEEK_BALANCE);
    });
    setAccountUsageFetch(fetchMock as unknown as typeof fetch);
    const result = await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(result).toEqual({
      status: 'ready',
      stale: false,
      agent: 'claude-code',
      dashboardUrl: 'https://platform.deepseek.com/usage',
      snapshot: {
        kind: 'deepseek-balance',
        isAvailable: true,
        balances: [
          { currency: 'CNY', totalBalance: '194.06', grantedBalance: '0.00', toppedUpBalance: '194.06' },
        ],
        fetchedAt: nowMs,
      },
    });
  });

  it('pins the requested agent and never falls back to another engine key', async () => {
    setAccountUsageProviderReader(() => mkProvider());
    const seen: AgentKind[] = [];
    setAccountUsageKeyReader((_id, agent) => {
      seen.push(agent);
      return agent === 'codex' ? 'sk-codex' : null;
    });
    // Pi 会话指定 pi：即使 claude-code/codex 有密钥也不借用，查不到就是 no-credentials。
    const resolution = resolveProviderAccountUsage('deepseek', 'pi');
    expect(resolution).toBeNull();
    expect(seen).toEqual(['pi']);
    await expect(
      readProviderAccountUsage({ providerId: 'deepseek', agent: 'pi' }),
    ).resolves.toEqual({ status: 'unavailable', error: 'no-credentials' });
  });

  // PR #7031: CN and Global share an integration id, not an account/cache namespace.
  // Unit: changing only the upstream must fetch the new endpoint, never return old quota.
  it('isolates CN and Global snapshots even when the stored key is unchanged', async () => {
    let upstream = 'https://open.bigmodel.cn/api/anthropic';
    setAccountUsageProviderReader(() => mkProvider({
      routing: { 'claude-code': { upstream, authStrategy: 'api-key-header' } },
    }));
    const fetchMock = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('api.z.ai')
        ? jsonRes({}, 401)
        : jsonRes(ZHIPU_QUOTA),
    );
    setAccountUsageFetch(fetchMock as typeof fetch);
    expect((await readProviderAccountUsage({ providerId: 'deepseek' })).status).toBe('ready');
    upstream = 'https://api.z.ai/api/anthropic';
    await expect(readProviderAccountUsage({ providerId: 'deepseek' })).resolves.toEqual({
      status: 'unavailable', error: 'auth',
      dashboardUrl: 'https://z.ai/manage-apikey/coding-plan/personal/my-plan',
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://api.z.ai/api/monitor/usage/quota/limit', expect.anything(),
    );
  });

  // PR #7031 review: a delayed failure must neither replace a concurrent success
  // nor discard its TTL/Retry-After state. Unit, promises control ordering without waits.
  it.each([false, true])('retains a concurrent fresh balance after a late failure (prior cache: %s)', async (seedCache) => {
    if (seedCache) {
      setAccountUsageFetch((async () => jsonRes(DEEPSEEK_BALANCE)) as typeof fetch);
      await readProviderAccountUsage({ providerId: 'deepseek' });
      nowMs += 6 * 60_000;
    }
    let finishLate!: (response: Response) => void;
    const updated = { ...DEEPSEEK_BALANCE, balance_infos: [{ ...DEEPSEEK_BALANCE.balance_infos[0], total_balance: '99.00' }] };
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishLate = resolve; }))
      .mockResolvedValueOnce(jsonRes(updated));
    setAccountUsageFetch(fetchMock as typeof fetch);
    const late = readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true });
    const fresh = await readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true });
    finishLate(jsonRes({}, 503));
    await expect(late).resolves.toEqual(fresh);
    await expect(readProviderAccountUsage({ providerId: 'deepseek' })).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // PR #7031: failure settlement preserves the latest snapshot/TTL and the longest
  // active Retry-After, in either completion order. Unit; controlled promises, no I/O.
  it.each([
    { firstWait: 0, lateWait: 600 },
    { firstWait: 600, lateWait: 0 },
    { firstWait: 600, lateWait: 60 },
    { firstWait: 60, lateWait: 600 },
  ].flatMap(row => [false, true].map(seedCache => ({ ...row, seedCache }))))(
    'keeps the longer backoff after parallel failures ($firstWait / $lateWait, prior cache: $seedCache)',
    async ({ firstWait, lateWait, seedCache }) => {
      if (seedCache) {
        setAccountUsageFetch((async () => jsonRes(DEEPSEEK_BALANCE)) as typeof fetch);
        await readProviderAccountUsage({ providerId: 'deepseek' });
        nowMs += 6 * 60_000;
      }
      const failure = (wait: number) => wait
        ? jsonRes({}, 429, { 'retry-after': String(wait) })
        : jsonRes({}, 503);
      let finishLate!: (response: Response) => void;
      const fetchMock = vi.fn()
        .mockImplementationOnce(() => new Promise<Response>(resolve => { finishLate = resolve; }))
        .mockResolvedValueOnce(failure(firstWait));
      setAccountUsageFetch(fetchMock as typeof fetch);
      const late = readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true });
      await readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true });
      finishLate(failure(lateWait));
      const result = await late;
      const retryAt = nowMs + Math.max(firstWait, lateWait) * 1000;
      expect(result).toMatchObject({ retryAt });
      if (seedCache) {
        expect(result).toMatchObject({ status: 'ready', stale: true, error: 'rate-limited', snapshot: { balances: [{ totalBalance: '194.06' }] } });
      } else {
        expect(result).toMatchObject({ status: 'unavailable', error: 'throttled' });
      }
      nowMs = retryAt - 1;
      for (const forceRefresh of [false, true]) {
        await expect(readProviderAccountUsage({ providerId: 'deepseek', forceRefresh })).resolves.toMatchObject({ retryAt });
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('preserves a parallel success and its TTL while applying a late Retry-After', async () => {
    let finishLate!: (response: Response) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishLate = resolve; }))
      .mockResolvedValueOnce(jsonRes(DEEPSEEK_BALANCE));
    setAccountUsageFetch(fetchMock as typeof fetch);
    const late = readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true });
    const fresh = await readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true });
    finishLate(jsonRes({}, 429, { 'retry-after': '60' }));
    await expect(late).resolves.toMatchObject({ status: 'ready', stale: true, error: 'rate-limited', retryAt: nowMs + 60_000 });
    nowMs += 1_000;
    await expect(readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true })).resolves.toMatchObject({ stale: true, error: 'rate-limited' });
    nowMs += 60_000;
    await expect(readProviderAccountUsage({ providerId: 'deepseek' })).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([503, 429])('clears a parallel HTTP %s failure after a successful response', async (status) => {
    let finishSuccess!: (response: Response) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishSuccess = resolve; }))
      .mockResolvedValueOnce(jsonRes({}, status, { 'retry-after': '600' }));
    setAccountUsageFetch(fetchMock as typeof fetch);
    const success = readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true });
    await readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true });
    finishSuccess(jsonRes(DEEPSEEK_BALANCE));
    const fresh = await success;
    expect(fresh).toMatchObject({ status: 'ready', stale: false });
    await expect(readProviderAccountUsage({ providerId: 'deepseek' })).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // The settings page may use a later engine's key; metadata follows the endpoint
  // actually queried, including unavailable results, rather than the first route.
  it.each([200, 401])('returns the Global dashboard for the resolved engine (HTTP %s)', async (status) => {
    setAccountUsageProviderReader(() => mkProvider({ routing: {
      'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' },
      pi: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' },
    } }));
    setAccountUsageKeyReader((_id, agent) => agent === 'pi' ? 'test-key' : null);
    setAccountUsageFetch((async () => jsonRes(ZHIPU_QUOTA, status)) as typeof fetch);
    const result = await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(result).toMatchObject({ dashboardUrl: 'https://z.ai/manage-apikey/coding-plan/personal/my-plan' });
  });

  it('treats a swapped key as a different account (cache key includes key fingerprint)', async () => {
    const fetchMock = vi.fn(async () => jsonRes(DEEPSEEK_BALANCE));
    setAccountUsageFetch(fetchMock as unknown as typeof fetch);
    await readProviderAccountUsage({ providerId: 'deepseek' });
    setAccountUsageKeyReader(() => 'sk-other-account');
    await readProviderAccountUsage({ providerId: 'deepseek' });
    // 换 key = 换账户：不得命中旧账户缓存。
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('serves stale snapshot without network while inside the Retry-After window', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return jsonRes(DEEPSEEK_BALANCE);
      return jsonRes({}, 429, { 'retry-after': '60' });
    });
    setAccountUsageFetch(fetchMock as unknown as typeof fetch);
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(calls).toBe(1);
    nowMs += 31 * 60_000; // 空闲 TTL 过期，触发第二次拉取 → 429 + Retry-After。
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(calls).toBe(2);
    // 429 失败后重置时间未到：不再发请求，回 stale 快照。
    const third = await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(calls).toBe(2);
    expect(third).toMatchObject({ status: 'ready', stale: true, error: 'rate-limited' });
  });

  it('serves the cached snapshot for 30m while idle and shortens to 2m after turn activity', async () => {
    const fetchMock = vi.fn(async () => jsonRes(DEEPSEEK_BALANCE));
    setAccountUsageFetch(fetchMock as unknown as typeof fetch);
    await readProviderAccountUsage({ providerId: 'deepseek' });
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Idle reads stay cached past 2m until 30m.
    nowMs += 6 * 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    nowMs += 24 * 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Real turn activity switches to the 2m active cadence.
    recordProviderAccountActivity('deepseek');
    nowMs += 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    nowMs += 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Without further turns, returns to the 30m idle cadence.
    nowMs += 6 * 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('maps upstream failures to error codes and keeps stale snapshots', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return jsonRes(DEEPSEEK_BALANCE);
      return jsonRes({ error: 'bad key' }, 401);
    });
    setAccountUsageFetch(fetchMock as unknown as typeof fetch);
    const first = await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(first.status).toBe('ready');
    nowMs += 31 * 60_000;
    const second = await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(second).toMatchObject({ status: 'ready', stale: true, error: 'auth' });
    expect((second as { snapshot: { balances: unknown[] } }).snapshot.balances).toHaveLength(1);
  });

  it('rate-limited manual refresh reports throttled', async () => {
    const fetchMock = vi.fn(async () => jsonRes({}, 429, { 'retry-after': '30' }));
    setAccountUsageFetch(fetchMock as unknown as typeof fetch);
    const result = await readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true });
    expect(result).toMatchObject({ status: 'unavailable', error: 'throttled' });
  });

  it('invalidates the cache when the owner stamp changes', async () => {
    const fetchMock = vi.fn(async () => jsonRes(DEEPSEEK_BALANCE));
    setAccountUsageFetch(fetchMock as unknown as typeof fetch);
    await readProviderAccountUsage({ providerId: 'deepseek' });
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'owner-b', generation: 2 }));
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fetches zhipu quota with raw-key authorization', async () => {
    setAccountUsageProviderReader(() =>
      mkProvider({
        id: 'glm-coding-plan',
        routing: {
          'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' as const },
        },
      }),
    );
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://open.bigmodel.cn/api/monitor/usage/quota/limit');
      // 智谱不加 Bearer 前缀。
      expect((init?.headers as Record<string, string>).Authorization).toBe('sk-test');
      return jsonRes(ZHIPU_QUOTA);
    });
    setAccountUsageFetch(fetchMock as unknown as typeof fetch);
    const result = await readProviderAccountUsage({ providerId: 'glm-coding-plan' });
    expect(result).toMatchObject({
      status: 'ready',
      snapshot: {
        kind: 'zhipu-coding-plan-quota',
        level: 'pro',
        fiveHour: { usedPercent: 18 },
        weekly: { usedPercent: 44 },
      },
    });
  });

  it('classifies invalid JSON as invalid-response', async () => {
    const fetchMock = vi.fn(
      async () => new Response('<html>gateway login</html>', { status: 200 }),
    );
    setAccountUsageFetch(fetchMock as unknown as typeof fetch);
    await expect(
      readProviderAccountUsage({ providerId: 'deepseek' }),
    ).resolves.toMatchObject({ status: 'unavailable', error: 'invalid-response' });
  });
});

describe('provider runtime key order', () => {
  it('queries claude-code before codex before pi', async () => {
    resetProviderAccountUsageForTest();
    const seen: AgentKind[] = [];
    setAccountUsageProviderReader(() => mkProvider());
    setAccountUsageKeyReader((_id, agent) => {
      seen.push(agent);
      return agent === 'codex' ? 'sk-codex' : null;
    });
    expect(resolveProviderAccountUsage('deepseek')?.agent).toBe('codex');
    expect(seen).toEqual(['claude-code', 'codex']);
  });
});

// Kimi subscription request: unit tier. Existing balance tests do not cover OAuth,
// optional rolling windows, or logout while a quota request is pending (#4287).
describe('Kimi Code subscription quota', () => {
  let current: Provider;
  let key: string | null;
  let owner: number;
  const payload = { usages: { limit_5h: { used_ratio: '0.23', reset_time: '2026-10-28T12:00:00Z' } } };
  const fetcher = vi.fn<typeof fetch>();
  beforeEach(() => {
    resetProviderAccountUsageForTest();
    nowMs = 1_000_000;
    owner = 1;
    key = 'synthetic-key';
    current = mkProvider({ id: 'kimi-custom', routing: { pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'oauth-passthrough' } } } as Partial<Provider>);
    setAccountUsageProviderReader(() => current);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'fixture', generation: owner }));
    setAccountUsageKeyReader(() => key);
    setAccountUsageNow(() => nowMs);
    fetcher.mockReset().mockResolvedValue(jsonRes(payload));
    setAccountUsageFetch(fetcher);
  });
  afterEach(resetProviderAccountUsageForTest);
  const read = (forceRefresh = false) => readKimiCodingAccountUsage({ providerId: 'kimi-custom', forceRefresh });

  // PR #7721: the dedicated remote/menu-bar reader must not return another
  // integration when a mixed provider's earlier runtime points to DeepSeek.
  it('pins implicit reads to Kimi and preserves explicit runtime selection', async () => {
    current.routing['claude-code'] = mkProvider().routing['claude-code'];
    const readKey = vi.fn((_id: string, agent: AgentKind) => agent === 'pi' ? key : 'synthetic-deepseek');
    setAccountUsageKeyReader(readKey);
    expect(await read()).toMatchObject({ status: 'ready', agent: 'pi', snapshot: { kind: 'kimi-coding-quota' } });
    expect(fetcher).toHaveBeenCalledWith('https://api.kimi.com/coding/v1/usages', expect.objectContaining({ headers: { Authorization: 'Bearer synthetic-key' } }));
    expect(readKey.mock.calls.every(([, agent]) => agent === 'pi')).toBe(true);
    expect(await readKimiCodingAccountUsage({ providerId: 'kimi-custom', agent: 'claude-code' })).toEqual({ status: 'unsupported' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reads the official key endpoint, deduplicates concurrent views and caches only returned windows', async () => {
    const [a, b] = await Promise.all([read(), read()]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ status: 'ready', stale: false, snapshot: { kind: 'kimi-coding-quota', windows: [{ id: 'limit_5h', usedPercent: 23, resetsAt: Date.parse('2026-10-28T12:00:00Z') }] } });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith('https://api.kimi.com/coding/v1/usages', expect.objectContaining({ redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer synthetic-key' }) }));
    await read();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refreshes OAuth through the host before reading its token, without using an API key', async () => {
    current.auth = { method: 'oauth', oauth: { tokenUrl: 'https://auth.kimi.com/api/oauth/token' } } as Provider['auth'];
    let refreshed = false;
    setAccountUsageOAuthReader(() => refreshed ? 'synthetic-oauth' : null, async () => { refreshed = true; });
    expect(await read()).toMatchObject({ status: 'ready' });
    expect(fetcher).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer synthetic-oauth' }) }));
  });

  it.each(['https://proxy.example/coding/v1', 'https://api.kimi.com/v1', 'http://api.kimi.com/coding', 'https://api.kimi.com/coding/fake', 'https://api.kimi.com/coding?token=fixture'])('does not query credentials outside the product scope: %s', async upstream => {
    current.routing.pi!.upstream = upstream;
    expect(await read()).toEqual({ status: 'unsupported' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps missing, zero-use and fully-used windows distinct, without inventing totals or dates', async () => {
    fetcher.mockResolvedValueOnce(jsonRes({ usages: { limit_5h: null, limit_7d: { used_ratio: 0 }, limit_month_code: { used_ratio: 1.2, reset_time: 'bad' } } }));
    expect(await read()).toMatchObject({ snapshot: { windows: [{ id: 'limit_7d', usedPercent: 0, resetsAt: null }, { id: 'limit_month_code', usedPercent: 100, resetsAt: null }] } });
    nowMs += 30 * 60_000 + 1;
    fetcher.mockResolvedValueOnce(jsonRes({ usages: {} }));
    expect(await read()).toMatchObject({ snapshot: { windows: [] } });
  });

  it.each([null, { usages: [] }, { usages: { limit_5h: {} } }, { usages: { limit_5h: { used_ratio: -1 } } }, { usages: { limit_5h: { used_ratio: 'NaN' } } }])('rejects malformed responses without reporting exhaustion', async body => {
    fetcher.mockResolvedValueOnce(jsonRes(body));
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'invalid-response' });
  });

  it.each([401, 403])('revokes a cached quota on HTTP %s', async status => {
    await read();
    nowMs += 30 * 60_000 + 1;
    fetcher.mockResolvedValueOnce(jsonRes({}, status));
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'auth' });
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'auth' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([500, 503])('marks last known data stale on HTTP %s, instead of zero remaining', async status => {
    await read();
    nowMs += 30 * 60_000 + 1;
    fetcher.mockResolvedValueOnce(jsonRes({}, status));
    expect(await read()).toMatchObject({ status: 'ready', stale: true, error: 'server', snapshot: { windows: [{ usedPercent: 23 }] } });
  });

  it('throttles on Retry-After and resumes after the deadline', async () => {
    fetcher.mockResolvedValueOnce(jsonRes({}, 429, { 'retry-after': '120' }));
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'rate-limited' });
    nowMs += 20_000;
    expect(await read(true)).toMatchObject({ status: 'unavailable', error: 'throttled', retryAt: 1_120_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    nowMs += 100_001;
    expect(await read()).toMatchObject({ status: 'ready' });
  });

  it.each(['logout', 'owner', 'key'] as const)('discards a late result after %s and queries the next identity', async change => {
    let release!: (response: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = read();
    if (change === 'logout') invalidateKimiAccountUsage();
    if (change === 'owner') owner++;
    if (change === 'key') key = 'synthetic-second-key';
    release(jsonRes(payload));
    expect(await pending).toEqual({ status: 'unavailable', error: 'updating' });
    expect(await read()).toMatchObject({ status: 'ready' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('refreshes after a reported reset instead of retaining the five-minute cache', async () => {
    fetcher.mockResolvedValueOnce(jsonRes({ usages: { limit_5h: { used_ratio: 1, reset_time: new Date(nowMs + 20_000).toISOString() } } }));
    expect(await read()).toMatchObject({ snapshot: { windows: [{ usedPercent: 100 }] } });
    nowMs += 20_001;
    expect(await read()).toMatchObject({ snapshot: { windows: [{ usedPercent: 23 }] } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not cache a transport timeout or oversized body as quota', async () => {
    fetcher.mockRejectedValueOnce(new DOMException('fixture', 'TimeoutError'));
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'network' });
    nowMs += 15_001;
    fetcher.mockResolvedValueOnce(new Response(' '.repeat(65_537)));
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'invalid-response' });
  });
});

describe('OpenCode Go subscription quota', () => {
  let current: Provider;
  const fetcher = vi.fn<typeof fetch>();
  beforeEach(() => {
    resetProviderAccountUsageForTest();
    nowMs = 1_000_000;
    current = mkProvider({
      id: 'opencode-go', name: 'OpenCode Go', source: 'user',
      routing: { codex: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' } },
    } as Partial<Provider>);
    setAccountUsageProviderReader(() => current);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'fixture', generation: 1 }));
    setAccountUsageKeyReader(() => 'synthetic-opencode-key');
    setAccountUsageNow(() => nowMs);
    fetcher.mockReset().mockResolvedValue(jsonRes(OPENCODE_GO_USAGE));
    setAccountUsageFetch(fetcher);
  });
  afterEach(resetProviderAccountUsageForTest);
  const read = (forceRefresh = false) => readOpenCodeGoAccountUsage({ providerId: 'opencode-go', forceRefresh });
  const afterRejection = () => readOpenCodeGoAccountUsage({ providerId: 'opencode-go', agent: 'codex' }, 'after-limit');

  // Unit: the real Go reader must not lend Goal a panel snapshot taken just
  // before rejection. Existing tests only refreshed after the cache expired.
  it('refreshes once for concurrent rejected turns even after a recent successful panel read', async () => {
    const rolling = OPENCODE_GO_USAGE.usage.rolling;
    fetcher.mockResolvedValueOnce(jsonRes({ usage: { rolling } }));
    expect(await read(true)).toMatchObject({ snapshot: { windows: [{ limited: false }] } });
    nowMs += 1000;
    fetcher.mockResolvedValueOnce(jsonRes({ usage: { rolling: { ...rolling, status: 'rate-limited', percent: 100 } } }));
    const [first, concurrent] = await Promise.all([afterRejection(), afterRejection()]);
    expect(first).toMatchObject({ stale: false, snapshot: { windows: [{ limited: true, resetsAt: Date.parse(rolling.resetsAt) }] } });
    expect(concurrent).toEqual(first);
    expect(await afterRejection()).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('shares a rejected turn’s pending snapshot with both the overview and the default-engine settings panel', async () => {
    current.routing.pi = { upstream: 'https://api.kimi.com/coding', authStrategy: 'api-key-header' };
    const [goal, overview, settings] = await Promise.all([
      afterRejection(), read(true), readProviderAccountUsage({ providerId: 'opencode-go', forceRefresh: true }),
    ]);
    expect(goal).toMatchObject({ status: 'ready', agent: 'codex', snapshot: { kind: 'opencode-go-quota' } });
    expect(overview).toEqual(goal);
    expect(settings).toEqual(goal);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refreshes after rejection when a panel read started before the model was rejected', async () => {
    const rolling = OPENCODE_GO_USAGE.usage.rolling;
    let finishPanel!: (response: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise<Response>(resolve => { finishPanel = resolve; }));
    fetcher.mockResolvedValueOnce(jsonRes({ usage: { rolling: { ...rolling, status: 'rate-limited', percent: 100 } } }));
    const panel = read(true);
    const goal = afterRejection();
    finishPanel(jsonRes({ usage: { rolling } }));
    await panel;
    const result = await goal;
    expect(result).toMatchObject({ stale: false, snapshot: { windows: [{ limited: true }] } });
    expect(await read()).toEqual(result);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('preserves a manual refresh that arrives during a passive cache hit', async () => {
    const rolling = OPENCODE_GO_USAGE.usage.rolling;
    fetcher.mockResolvedValueOnce(jsonRes({ usage: { rolling } }));
    const cached = await read();
    nowMs += 16_000;
    fetcher.mockResolvedValueOnce(jsonRes({ usage: { rolling: { ...rolling, percent: 40 } } }));
    const [passive, manual] = await Promise.all([read(), read(true)]);
    expect(passive).toEqual(cached);
    expect(manual).toMatchObject({ snapshot: { windows: [{ usedPercent: 40 }] } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('discards a queued post-limit refresh if its account changes before the panel returns', async () => {
    let finishPanel!: (response: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise<Response>(resolve => { finishPanel = resolve; }));
    const panel = read(true);
    const goal = afterRejection();
    setAccountUsageKeyReader(() => 'synthetic-replacement-key');
    finishPanel(jsonRes(OPENCODE_GO_USAGE));
    for (const result of await Promise.all([panel, goal])) {
      expect(result).toMatchObject({ status: 'unavailable', error: 'updating' });
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('honors quota-endpoint backoff even after the model rejects a turn', async () => {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
    expect(await read(true)).toMatchObject({ status: 'unavailable' });
    nowMs += 30_000;
    expect(await afterRejection()).toMatchObject({ status: 'unavailable', retryAt: 1_120_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reads the official usage endpoint with the stored API key and caches it', async () => {
    expect(await read()).toMatchObject({
      status: 'ready', agent: 'codex', dashboardUrl: 'https://opencode.ai/console',
      snapshot: { kind: 'opencode-go-quota', windows: [
        { id: 'rolling', usedPercent: 25, limited: false },
        { id: 'weekly', usedPercent: 40, limited: false },
        { id: 'monthly', usedPercent: 100, limited: true },
      ] },
    });
    expect(fetcher).toHaveBeenCalledWith('https://opencode.ai/zen/go/v1/usage', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer synthetic-opencode-key' }),
    }));
    await read();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not send a Go key to a proxy copied into the same route shape', async () => {
    current.routing.codex!.upstream = 'https://proxy.example/zen/go/v1';
    expect(await read()).toEqual({ status: 'unsupported' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('clears a cached quota after authentication is revoked', async () => {
    await read();
    nowMs += 300_001;
    fetcher.mockResolvedValueOnce(jsonRes({}, 401));
    expect(await read(true)).toMatchObject({ status: 'unavailable', error: 'auth' });
  });
});

// Unit tier: Command Code official billing quota integration through readProviderAccountUsage (#14027).
describe('Command Code subscription quota', () => {
  let current: Provider;
  const fetcher = vi.fn<typeof fetch>();
  const CREDITS_BODY = {
    credits: {
      monthlyCredits: 680,
      monthlyCreditsGranted: 1000,
      purchasedCredits: 500,
    },
    windowLimits: {
      fiveHour: { used: 32, cap: 100, resetAt: '2026-11-30T10:00:00Z' },
      weekly: { used: 50, cap: 200, resetAt: '2026-12-06T00:00:00Z' },
    },
  };
  const SUBSCRIPTION_BODY = {
    success: true,
    data: {
      planId: 'goat',
      status: 'active',
      currentPeriodEnd: '2026-12-30T00:00:00Z',
    },
  };

  beforeEach(() => {
    resetProviderAccountUsageForTest();
    nowMs = 1_000_000;
    current = mkProvider({
      id: 'command-code',
      name: 'Command Code',
      source: 'user',
      routing: {
        'claude-code': { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://api.commandcode.ai/provider/v1', authStrategy: 'api-key-header' },
      },
    } as Partial<Provider>);
    setAccountUsageProviderReader(() => current);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'fixture', generation: 1 }));
    setAccountUsageKeyReader(() => 'synthetic-command-code-key');
    setAccountUsageNow(() => nowMs);
    fetcher.mockReset().mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://api.commandcode.ai/alpha/billing/credits') return jsonRes(CREDITS_BODY);
      if (url === 'https://api.commandcode.ai/alpha/billing/subscriptions') return jsonRes(SUBSCRIPTION_BODY);
      throw new Error(`unexpected url: ${url}`);
    });
    setAccountUsageFetch(fetcher);
  });

  afterEach(resetProviderAccountUsageForTest);

  it('fetches credits and subscriptions with Bearer API key and caches the result', async () => {
    const result = await readProviderAccountUsage({ providerId: 'command-code' });
    expect(result).toMatchObject({
      status: 'ready',
      stale: false,
      agent: 'claude-code',
      snapshot: {
        kind: 'command-code-quota',
        planId: 'goat',
        windows: [
          { id: 'fiveHour', usedPercent: 32, resetsAt: Date.parse('2026-11-30T10:00:00Z') },
          { id: 'weekly', usedPercent: 25, resetsAt: Date.parse('2026-12-06T00:00:00Z') },
          { id: 'monthly', usedPercent: 32, resetsAt: Date.parse('2026-12-30T00:00:00Z') },
        ],
      },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.commandcode.ai/alpha/billing/credits',
      expect.objectContaining({
        redirect: 'error',
        headers: expect.objectContaining({
          Authorization: 'Bearer synthetic-command-code-key',
          Accept: 'application/json',
        }),
      }),
    );
    await readProviderAccountUsage({ providerId: 'command-code' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('still returns credits windows when the optional subscriptions endpoint fails', async () => {
    fetcher.mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://api.commandcode.ai/alpha/billing/credits') return jsonRes(CREDITS_BODY);
      return jsonRes({ error: 'temporary' }, 500);
    });
    const result = await readProviderAccountUsage({ providerId: 'command-code' });
    expect(result).toMatchObject({
      status: 'ready',
      snapshot: {
        kind: 'command-code-quota',
        planId: null,
        windows: [
          { id: 'fiveHour', usedPercent: 32 },
          { id: 'weekly', usedPercent: 25 },
          { id: 'monthly', usedPercent: 32, resetsAt: null },
        ],
      },
    });
  });

  it('honors subscriptions 429 Retry-After without blocking credits refreshes', async () => {
    let subCalls = 0;
    let creditsCalls = 0;
    fetcher.mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://api.commandcode.ai/alpha/billing/credits') {
        creditsCalls += 1;
        return jsonRes(CREDITS_BODY);
      }
      if (url === 'https://api.commandcode.ai/alpha/billing/subscriptions') {
        subCalls += 1;
        if (subCalls === 1) return jsonRes({}, 429, { 'retry-after': '120' });
        return jsonRes(SUBSCRIPTION_BODY);
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const first = await readProviderAccountUsage({ providerId: 'command-code' });
    expect(first).toMatchObject({ status: 'ready', snapshot: { kind: 'command-code-quota', planId: null } });
    expect(creditsCalls).toBe(1);
    expect(subCalls).toBe(1);

    // 16s later: past manual refresh cooldown, still inside subscriptions 120s Retry-After.
    nowMs += 16_000;
    const second = await readProviderAccountUsage({ providerId: 'command-code', forceRefresh: true });
    expect(second).toMatchObject({ status: 'ready', snapshot: { kind: 'command-code-quota', planId: null } });
    expect(creditsCalls).toBe(2);
    expect(subCalls).toBe(1);

    // Past 120s Retry-After: resumes querying subscriptions.
    nowMs += 105_000;
    const third = await readProviderAccountUsage({ providerId: 'command-code', forceRefresh: true });
    expect(third).toMatchObject({ status: 'ready', snapshot: { kind: 'command-code-quota', planId: 'goat' } });
    expect(creditsCalls).toBe(3);
    expect(subCalls).toBe(2);
  });

  it('revokes cached quota when credits returns 401 and ignores proxy routes', async () => {
    await readProviderAccountUsage({ providerId: 'command-code' });
    nowMs += 300_001;
    fetcher.mockImplementation(async () => jsonRes({}, 401));
    expect(await readProviderAccountUsage({ providerId: 'command-code', forceRefresh: true })).toMatchObject({
      status: 'unavailable',
      error: 'auth',
    });

    current.routing['claude-code']!.upstream = 'https://proxy.example/provider';
    current.routing.codex!.upstream = 'https://proxy.example/provider/v1';
    expect(await readProviderAccountUsage({ providerId: 'command-code' })).toEqual({ status: 'unsupported' });
  });
});

describe('GitHub Copilot OAuth account quota', () => {
  const copilotOAuth = providerPresetOAuth('github-copilot')!;
  const businessBody = {
    copilot_plan: 'business',
    quota_reset_date_utc: '2026-12-01T00:00:00.000Z',
    quota_snapshots: {
      chat: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true },
      completions: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true },
      premium_interactions: {
        entitlement: 300,
        remaining: 240,
        percent_remaining: 80,
        unlimited: false,
      },
    },
  };
  let current: Provider;
  let githubToken: string | null;
  const fetcher = vi.fn<typeof fetch>();

  beforeEach(() => {
    resetProviderAccountUsageForTest();
    nowMs = 1_000_000;
    githubToken = 'synthetic-github-oauth-token';
    current = mkProvider({
      id: 'github-copilot',
      name: 'GitHub Copilot',
      source: 'user',
      auth: { method: 'oauth', oauth: copilotOAuth },
      routing: {
        'claude-code': { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
        codex: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
        pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
      },
    });
    setAccountUsageProviderReader((id) => (id === 'github-copilot' ? current : undefined));
    setAccountUsageOAuthReader(() => githubToken, async () => {});
    setAccountUsageKeyReader(() => 'unexpected-api-key');
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'owner-1', generation: 1 }));
    setAccountUsageNow(() => nowMs);
    fetcher.mockReset().mockImplementation(async () => jsonRes(businessBody));
    setAccountUsageFetch(fetcher);
  });

  it('queries /copilot_internal/user with the GitHub OAuth token across official Copilot hosts', async () => {
    const result = await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' });
    expect(result).toEqual({
      status: 'ready',
      stale: false,
      agent: 'pi',
      dashboardUrl: 'https://github.com/settings/copilot',
      snapshot: {
        kind: 'github-copilot-quota',
        planLabel: 'Business',
        planScope: 'organization',
        tokenBasedBilling: false,
        resetsAt: Date.parse('2026-12-01T00:00:00.000Z'),
        windows: [
          {
            id: 'premium_interactions',
            unit: 'requests',
            usedPercent: 20,
            remaining: 240,
            entitlement: 300,
            overagePermitted: false,
            overageCount: 0,
            resetsAt: Date.parse('2026-12-01T00:00:00.000Z'),
          },
        ],
        pooledQuota: null,
        included: ['chat', 'completions'],
        fetchedAt: nowMs,
      },
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://api.github.com/copilot_internal/user',
      expect.objectContaining({
        redirect: 'error',
        headers: {
          Authorization: 'Bearer synthetic-github-oauth-token',
          Accept: 'application/json',
          'X-GitHub-Api-Version': '2025-04-01',
          'User-Agent': 'GitHubCopilotChat/0.35.0',
        },
      }),
    );

    // Logout / provider mutation invalidates cached Copilot snapshots.
    invalidateKimiAccountUsage();
    githubToken = null;
    expect(await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' })).toEqual({
      status: 'unavailable',
      error: 'no-credentials',
    });
  });

  it('never sends non-Copilot OAuth or API keys to api.github.com even on official Copilot hosts', async () => {
    current = { ...current, auth: { method: 'apiKey' } };
    expect(await readProviderAccountUsage({ providerId: 'github-copilot' })).toEqual({ status: 'unsupported' });

    current = {
      ...current,
      auth: { method: 'oauth', oauth: copilotOAuth },
      routing: {
        pi: { upstream: 'https://api.business.githubcopilot.com/v1', authStrategy: 'oauth-token' },
      },
    };
    expect(await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' })).toEqual({
      status: 'unsupported',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('never leaks the GitHub OAuth token to a mixed Kimi route on the same connection', async () => {
    current = {
      ...current,
      routing: {
        'claude-code': { upstream: 'https://api.kimi.com/coding', authStrategy: 'oauth-token' },
        pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
      },
    };
    // Session scoped to the non-Copilot engine is unsupported and performs zero network calls.
    expect(
      await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'claude-code' }),
    ).toEqual({ status: 'unsupported' });
    expect(fetcher).not.toHaveBeenCalled();

    // Provider-wide settings view skips the Kimi route and queries GitHub Copilot via the pi route.
    const settingsResult = await readProviderAccountUsage({ providerId: 'github-copilot' });
    expect(settingsResult).toMatchObject({
      status: 'ready',
      agent: 'pi',
      snapshot: { kind: 'github-copilot-quota', planLabel: 'Business' },
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://api.github.com/copilot_internal/user',
      expect.anything(),
    );
  });

  it.each<{ label: string; headers: Record<string, string> }>([
    {
      label: 'primary x-ratelimit-remaining=0',
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1180' },
    },
    {
      label: 'secondary Retry-After',
      headers: { 'x-ratelimit-remaining': '42', 'x-ratelimit-reset': '1999', 'retry-after': '90' },
    },
  ])(
    'preserves cached Copilot quota as stale and backs off on HTTP 403 rate limit ($label), while bare 403 revokes auth',
    async ({ headers }) => {
      await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' });
      expect(fetcher).toHaveBeenCalledTimes(1);

      nowMs += 30 * 60_000 + 1; // 2_800_001 -> adjust reset header relative to current nowMs
      const resetOffsetHeaders: Record<string, string> = { ...headers };
      if (resetOffsetHeaders['x-ratelimit-reset'] === '1180') {
        resetOffsetHeaders['x-ratelimit-reset'] = String(Math.floor(nowMs / 1000) + 180);
      }
      const expectedUntil =
        headers['x-ratelimit-remaining'] === '0' ? Math.floor(nowMs / 1000) * 1000 + 180_000 : nowMs + 90_000;

      fetcher.mockResolvedValueOnce(jsonRes({ message: 'API rate limit exceeded' }, 403, resetOffsetHeaders));
      const limited = await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' });
      expect(limited).toMatchObject({
        status: 'ready',
        stale: true,
        error: 'rate-limited',
        snapshot: { kind: 'github-copilot-quota', planLabel: 'Business' },
      });
      expect(fetcher).toHaveBeenCalledTimes(2);

      // Polling and manual refresh inside the backoff window do not hit GitHub again and expose retryAt.
      nowMs += 20_000;
      expect(
        await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi', forceRefresh: true }),
      ).toMatchObject({
        status: 'ready',
        stale: true,
        error: 'rate-limited',
        retryAt: expectedUntil,
      });
      expect(fetcher).toHaveBeenCalledTimes(2);

      // Once backoff expires, a real bare 403 (revoked OAuth / org block) clears the cached snapshot.
      nowMs = expectedUntil + 1;
      fetcher.mockResolvedValueOnce(jsonRes({ message: 'Resource protected by organization SAML' }, 403));
      expect(await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' })).toEqual({
        status: 'unavailable',
        error: 'auth',
        dashboardUrl: 'https://github.com/settings/copilot',
      });
    },
  );

  it('tracks pooled quota reset boundaries for adaptive refresh even when windows is empty', async () => {
    const resetAtMs = nowMs + 60_000;
    const pooledBody = {
      copilot_plan: 'business',
      token_based_billing: true,
      quota_reset_date_utc: new Date(resetAtMs).toISOString(),
      quota_snapshots: {
        chat: { entitlement: '0', percent_remaining: 100, unlimited: true, has_quota: false },
        completions: { entitlement: '0', percent_remaining: 100, unlimited: true, has_quota: false },
        premium_interactions: {
          entitlement: '0',
          percent_remaining: 100,
          unlimited: true,
          has_quota: true,
          credits_used: 420,
        },
      },
    };
    fetcher.mockImplementation(async () => jsonRes(pooledBody));

    const first = await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' });
    expect(first).toMatchObject({
      status: 'ready',
      snapshot: {
        kind: 'github-copilot-quota',
        planLabel: 'Business',
        planScope: 'organization',
        tokenBasedBilling: true,
        windows: [],
        pooledQuota: { unit: 'ai-credits', creditsUsed: 420, depleted: false, resetsAt: resetAtMs },
      },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Before reset boundary: cache stays fresh.
    nowMs += 30_000;
    await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Crossing the pooled reset boundary triggers an adaptive refresh despite idle TTL.
    nowMs = resetAtMs + 1_000;
    await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('shares Copilot in-flight, cache, and bare-403 auth revocation across Settings and session runtimes', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    fetcher.mockImplementationOnce(async () => {
      await firstGate;
      return jsonRes(businessBody);
    });

    // Settings (agent omitted) and local session chip (agent='pi') coalesce into one upstream request.
    const settingsRead = readProviderAccountUsage({ providerId: 'github-copilot' });
    const sessionRead = readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' });
    releaseFirst();
    const [settingsRes, sessionRes] = await Promise.all([settingsRead, sessionRead]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(settingsRes).toMatchObject({ status: 'ready', stale: false, agent: 'claude-code' });
    expect(sessionRes).toMatchObject({ status: 'ready', stale: false, agent: 'pi' });

    // A third runtime ('codex') hits the same shared account cache with zero network calls.
    expect(await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'codex' })).toMatchObject({
      status: 'ready',
      stale: false,
      agent: 'codex',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // When one slot receives a bare 403 auth revocation, every runtime sees unavailable/auth immediately.
    nowMs += 20_000;
    fetcher.mockResolvedValueOnce(jsonRes({ message: 'Bad credentials' }, 403));
    expect(
      await readProviderAccountUsage({ providerId: 'github-copilot', forceRefresh: true }),
    ).toEqual({
      status: 'unavailable',
      error: 'auth',
      dashboardUrl: 'https://github.com/settings/copilot',
    });
    expect(await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' })).toEqual({
      status: 'unavailable',
      error: 'auth',
      dashboardUrl: 'https://github.com/settings/copilot',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps cached Copilot snapshot as stale with retryAt when a manual refresh hits rate limit', async () => {
    await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Past the 15s manual-refresh cooldown, a manual refresh hitting 403 rate limit keeps the card alive.
    nowMs += 20_000;
    const expectedUntil = nowMs + 90_000;
    fetcher.mockResolvedValueOnce(jsonRes({ message: 'API rate limit exceeded' }, 403, { 'retry-after': '90' }));
    expect(
      await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi', forceRefresh: true }),
    ).toMatchObject({
      status: 'ready',
      stale: true,
      error: 'rate-limited',
      retryAt: expectedUntil,
      snapshot: { kind: 'github-copilot-quota', planLabel: 'Business' },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  // 测试价值
  // - 生产入口与可观察结果：readProviderAccountUsage + invalidateKimiAccountUsage（供应商变更广播调用的同一入口）；
  //   反复变更后再读 DeepSeek，仍命中已缓存余额，不重复请求上游。
  // - Bug／规则依据：合并主干后 Copilot 账户缓存键与 GLM / Step Plan 一样改为 JSON 数组，原 ':github-copilot-quota-v1:'
  //   子串匹配失效；每次变更都遗留一条旧 revision 的 Copilot 快照，挤占 256 条缓存上限。
  // - 现有覆盖缺口：首个 Copilot 用例在失效后把令牌置空，只断言 no-credentials，没有检查旧 Copilot 条目是否被清掉。
  // - 最小失败输入：先缓存一份 DeepSeek 余额，再做 256 轮「供应商变更 + 读取 Copilot」。
  // - tier：unit（内存 fetch fake 与注入时钟，无真实等待）。
  // - 实测耗时：约 25 ms。
  it('drops superseded Copilot snapshots on provider changes so other cached quotas stay cached', async () => {
    const deepSeek = mkProvider();
    setAccountUsageProviderReader((id) => (id === 'github-copilot' ? current : id === 'deepseek' ? deepSeek : undefined));
    setAccountUsageKeyReader((id) => (id === 'deepseek' ? 'synthetic-deepseek-key' : null));
    fetcher.mockImplementation(async (input) =>
      jsonRes(String(input).startsWith('https://api.deepseek.com/') ? DEEPSEEK_BALANCE : businessBody));
    const deepSeekReads = () =>
      fetcher.mock.calls.filter(([input]) => String(input).startsWith('https://api.deepseek.com/')).length;

    expect(await readProviderAccountUsage({ providerId: 'deepseek' })).toMatchObject({ status: 'ready' });
    for (let change = 0; change < 256; change += 1) {
      invalidateKimiAccountUsage();
      await readProviderAccountUsage({ providerId: 'github-copilot', agent: 'pi' });
    }
    expect(await readProviderAccountUsage({ providerId: 'deepseek' })).toMatchObject({ status: 'ready', stale: false });
    expect(deepSeekReads()).toBe(1);
  });
});
