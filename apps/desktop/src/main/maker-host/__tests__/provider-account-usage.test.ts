import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { githubCopilotOAuth, providerPresetOAuth, type AgentKind, type Provider } from '@cindy/model-providers';
import { PROVIDER_QUOTA_REF } from '../../../shared/providerAccountUsage.js';
import { currentCloudosUsage, parseCloudosUsage, cloudosUsageEndpoint } from '../../../shared/cloudosUsage.js';
import { COPILOT_USAGE_ENDPOINT, currentCopilotUsage, parseCopilotUsage } from '../../../shared/copilotUsage.js';

import {
  invalidateBailianCodingSession,
  invalidateChangedBailianCodingBinding,
  mutateBailianPersonalUsage,
  setBailianCodingUsageAdapter,
  setBailianPersonalUsageAdapter,
  invalidateKimiAccountUsage,
  setAccountUsageOAuthReader,
  setCopilotUsageCredentialReader,
  readKimiCodingAccountUsage,
  readMimoTokenPlanAccountUsage,
  readOpenCodeGoAccountUsage,
  readZhipuCodingPlanAccountUsage,
  isZhipuCodingPlanProvider,
  parseDeepSeekAccountUsage,
  peekMeteredProviderAccountUsage,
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
import {
  mimoTokenPlanUsageEndpoint,
  parseMimoTokenPlanUsage,
  parseMimoUtcDateTime,
} from '../../../shared/mimoTokenPlanUsage.js';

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

describe('Bailian Coding Plan binding', () => {
  afterEach(() => {
    setBailianCodingUsageAdapter(undefined);
    setBailianPersonalUsageAdapter(undefined);
    resetProviderAccountUsageForTest();
  });

  it('keeps the existing Token Plan authorization for a connection with both plans', async () => {
    const provider = mkProvider({ id: 'mixed', routing: {
      codex: { upstream: 'https://coding.dashscope.aliyuncs.com/v1', authStrategy: 'api-key-header', catalogPresetId: 'aliyun-bailian-coding' },
      pi: { upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', authStrategy: 'api-key-header', catalogPresetId: 'aliyun-bailian-token-plan-cn' },
    } });
    setAccountUsageProviderReader(() => provider);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'test-owner', generation: 1 }));
    const unavailable = { status: 'unavailable', error: 'no-credentials' } as const;
    const personal = {
      read: vi.fn(async () => unavailable), connect: vi.fn(async () => unavailable), disconnect: vi.fn(async () => unavailable),
    };
    const coding = { ...personal, connect: vi.fn(async () => unavailable), clear: vi.fn(async () => true) };
    setBailianPersonalUsageAdapter(personal);
    setBailianCodingUsageAdapter(coding);
    await mutateBailianPersonalUsage('mixed', 'connect');
    expect(personal.connect).toHaveBeenCalledTimes(1);
    expect(coding.connect).not.toHaveBeenCalled();
  });

  it('keeps reading MiMo on a mixed connection when Coding Plan is not bound', async () => {
    const provider = mkProvider({ id: 'mixed-mimo', routing: {
      pi: { upstream: 'https://coding.dashscope.aliyuncs.com/v1', authStrategy: 'api-key-header', catalogPresetId: 'aliyun-bailian-coding' },
      codex: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1', authStrategy: 'api-key-header' },
    } });
    setAccountUsageProviderReader(() => provider);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'test-owner', generation: 1 }));
    setAccountUsageKeyReader(() => 'fixture-key');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(jsonRes({ object: 'token_plan', plan_code: 'pro',
      quota: { total_credits: 100, used_credits: 20, remaining_credits: 80 } }));
    setAccountUsageFetch(fetcher);
    await readProviderAccountUsage({ providerId: provider.id });
    expect(fetcher).toHaveBeenCalledWith('https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan', expect.anything());
  });

  it.each([false, true])('cleans up OAuth that finishes after a key change (first cleanup fails: %s)', async (cleanupFails) => {
    const provider = mkProvider({ id: 'coding', routing: { codex: {
      upstream: 'https://coding.dashscope.aliyuncs.com/v1', authStrategy: 'api-key-header',
      catalogPresetId: 'aliyun-bailian-coding',
    } } });
    setAccountUsageProviderReader(() => provider);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'test-owner', generation: 1 }));
    let modelKey = 'original-test-key';
    setAccountUsageKeyReader(() => modelKey);
    const loggedOut = { status: 'unavailable', error: 'no-credentials' } as const;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let active = false;
    let failNextActiveDisconnect = cleanupFails;
    const adapter = {
      connect: vi.fn(async () => {
        started.resolve();
        await finish.promise;
        active = true;
        return { status: 'ready' as const, stale: false, snapshot: {
          kind: 'bailian-coding-quota' as const, level: 'pro', fetchedAt: 1, windows: [],
        } };
      }),
      read: vi.fn(async () => loggedOut),
      disconnect: vi.fn(async () => {
        if (active && failNextActiveDisconnect) {
          failNextActiveDisconnect = false;
          return { status: 'unavailable', error: 'unknown' } as const;
        }
        active = false;
        return loggedOut;
      }),
      clear: async (): Promise<boolean> => (await adapter.disconnect()).error === 'no-credentials',
    };
    setBailianCodingUsageAdapter(adapter);
    const connecting = mutateBailianPersonalUsage('coding', 'connect');
    await started.promise;
    modelKey = 'replacement-test-key';
    invalidateChangedBailianCodingBinding();
    expect(adapter.disconnect).toHaveBeenCalledTimes(2);
    finish.resolve();
    const result = await connecting;
    expect(adapter.disconnect).toHaveBeenCalledTimes(3);
    expect(result.status).toBe('unavailable');
    if (cleanupFails) {
      const blocked = { bailianCodingBinding: { state: 'disconnect-required' } };
      expect(result).toMatchObject(blocked);
      await expect(readProviderAccountUsage({ providerId: 'coding' })).resolves.toMatchObject(blocked);
      await expect(mutateBailianPersonalUsage('coding', 'connect')).resolves.toMatchObject(blocked);
      await expect(mutateBailianPersonalUsage('coding', 'disconnect')).resolves.toMatchObject(loggedOut);
    } else {
      expect(result).toMatchObject(loggedOut);
      expect(result.bailianCodingBinding).toBeUndefined();
    }
    expect(active).toBe(false);
    expect(adapter.connect).toHaveBeenCalledTimes(1);
    expect(adapter.read).not.toHaveBeenCalled();
  });

  it('does not publish account quota until confirmed, then hides it after the model key changes', async () => {
    const provider = mkProvider({ id: 'coding', routing: { codex: {
      upstream: 'https://coding.dashscope.aliyuncs.com/v1',
      authStrategy: 'api-key-header',
      catalogPresetId: 'aliyun-bailian-coding',
    } } });
    setAccountUsageProviderReader(id => id === 'coding' ? provider : id === 'coding-b' ? { ...provider, id } : undefined);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'test-owner', generation: 1 }));
    let modelKey = 'original-test-key';
    setAccountUsageKeyReader(() => modelKey);
    const receipt = { status: 'ready', stale: false, snapshot: {
      kind: 'bailian-coding-quota', level: 'pro', fetchedAt: 1,
      windows: [{ id: 'perWeek', remaining: 500, total: 1000, resetsAt: null }],
    } } as const;
    const adapter = {
      connect: vi.fn(async () => ({ ...receipt, snapshot: { ...receipt.snapshot, windows: [...receipt.snapshot.windows] } })),
      read: vi.fn(async () => ({ ...receipt, snapshot: { ...receipt.snapshot, windows: [...receipt.snapshot.windows] } })),
      disconnect: vi.fn(async () => ({ status: 'unavailable', error: 'no-credentials' } as const)),
      clear: async (): Promise<boolean> => (await adapter.disconnect()).error === 'no-credentials',
    };
    setBailianCodingUsageAdapter(adapter);
    const request = { providerId: 'coding' };
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    await expect(mutateBailianPersonalUsage('coding', 'confirm')).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    const pending = await mutateBailianPersonalUsage('coding', 'connect');
    expect(pending).toMatchObject({ error: 'bailian-confirmation-required', bailianCodingBinding: { state: 'pending' } });
    const obsoleteId = pending.bailianCodingBinding?.state === 'pending' ? pending.bailianCodingBinding.confirmationId : undefined;
    const fresh = await mutateBailianPersonalUsage('coding', 'connect');
    const freshId = fresh.bailianCodingBinding?.state === 'pending' ? fresh.bailianCodingBinding.confirmationId : undefined;
    expect(freshId).toBeDefined();
    expect(freshId).not.toBe(obsoleteId);
    await expect(mutateBailianPersonalUsage('coding', 'confirm', obsoleteId)).resolves.toMatchObject({ error: 'bailian-confirmation-required' });
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({ error: 'bailian-confirmation-required' });
    expect(adapter.read).not.toHaveBeenCalled();
    await expect(mutateBailianPersonalUsage('coding', 'confirm', freshId)).resolves.toMatchObject(receipt);
    adapter.read.mockResolvedValueOnce({ status: 'unavailable', error: 'invalid-response' } as never);
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({
      error: 'invalid-response', bailianCodingBinding: { state: 'confirmed' },
    });
    adapter.disconnect.mockResolvedValueOnce({ status: 'unavailable', error: 'unknown' } as never);
    await expect(mutateBailianPersonalUsage('coding-b', 'connect')).resolves.toMatchObject({ error: 'unknown' });
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({
      status: 'unavailable', bailianCodingBinding: { state: 'disconnect-required' },
    });
    await expect(mutateBailianPersonalUsage('coding', 'disconnect')).resolves.toMatchObject({ error: 'no-credentials' });
    const replacement = await mutateBailianPersonalUsage('coding', 'connect');
    const replacementId = replacement.bailianCodingBinding?.state === 'pending' ? replacement.bailianCodingBinding.confirmationId : undefined;
    await expect(mutateBailianPersonalUsage('coding', 'confirm', replacementId)).resolves.toMatchObject(receipt);
    adapter.read.mockResolvedValueOnce({ status: 'unavailable', error: 'unknown', bailianCodingBinding: { state: 'disconnect-required' } } as never);
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({ bailianCodingBinding: { state: 'disconnect-required' } });
    await expect(mutateBailianPersonalUsage('coding', 'disconnect')).resolves.toMatchObject({ error: 'no-credentials' });
    const afterCleanup = await mutateBailianPersonalUsage('coding', 'connect');
    const afterCleanupId = afterCleanup.bailianCodingBinding?.state === 'pending' ? afterCleanup.bailianCodingBinding.confirmationId : undefined;
    await expect(mutateBailianPersonalUsage('coding', 'confirm', afterCleanupId)).resolves.toMatchObject(receipt);
    await expect(readProviderAccountUsage(request, undefined, false)).resolves.toEqual({ status: 'unsupported' });
    const cleanup = Promise.withResolvers<{ status: 'unavailable'; error: 'unknown' }>();
    adapter.disconnect.mockImplementationOnce(() => cleanup.promise as never);
    modelKey = 'replacement-test-key';
    invalidateChangedBailianCodingBinding();
    const reading = readProviderAccountUsage(request);
    cleanup.resolve({ status: 'unavailable', error: 'unknown' });
    const blocked = { status: 'unavailable', bailianCodingBinding: { state: 'disconnect-required' } };
    await expect(reading).resolves.toMatchObject(blocked);
    const readCount = adapter.read.mock.calls.length;
    modelKey = 'original-test-key';
    await expect(mutateBailianPersonalUsage('coding', 'confirm', afterCleanupId)).resolves.toMatchObject(blocked);
    expect(adapter.read).toHaveBeenCalledTimes(readCount);
    modelKey = '';
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject(blocked);
    await expect(mutateBailianPersonalUsage('coding', 'disconnect')).resolves.toMatchObject({ error: 'no-credentials' });
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({ error: 'no-credentials' });
    modelKey = 'original-test-key';
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({ error: 'no-credentials' });
  });
  it('offers cleanup to the new local owner without carrying over old Coding Plan authorization', async () => {
    const provider = mkProvider({ id: 'old-coding', routing: { codex: {
      upstream: 'https://coding.dashscope.aliyuncs.com/v1', authStrategy: 'api-key-header',
      catalogPresetId: 'aliyun-bailian-coding',
    } } });
    let dataOwnerId = 'old-owner';
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId, generation: 1 }));
    setAccountUsageProviderReader(id => id === (dataOwnerId === 'old-owner' ? 'old-coding' : 'new-coding')
      ? { ...provider, id } : undefined);
    setAccountUsageKeyReader(() => 'fixture-key');
    const loggedOut = { status: 'unavailable', error: 'no-credentials' } as const;
    const receipt = { status: 'ready', stale: false, snapshot: {
      kind: 'bailian-coding-quota', level: 'pro', fetchedAt: 1, windows: [],
    } } as const;
    const adapter = {
      connect: vi.fn(async () => ({ ...receipt, snapshot: { ...receipt.snapshot, windows: [] } })),
      read: vi.fn(async () => ({ ...receipt, snapshot: { ...receipt.snapshot, windows: [] } })),
      disconnect: vi.fn(async () => loggedOut),
      clear: vi.fn(async () => true).mockResolvedValueOnce(false),
    };
    setBailianCodingUsageAdapter(adapter);
    const pending = await mutateBailianPersonalUsage('old-coding', 'connect');
    const nonce = pending.bailianCodingBinding?.state === 'pending' ? pending.bailianCodingBinding.confirmationId : undefined;
    expect(nonce).toBeDefined();
    await expect(mutateBailianPersonalUsage('old-coding', 'confirm', nonce)).resolves.toMatchObject(receipt);
    adapter.read.mockClear();
    dataOwnerId = 'new-owner';
    invalidateBailianCodingSession();
    const blocked = { status: 'unavailable', bailianCodingBinding: { state: 'disconnect-required' } };
    await expect(readProviderAccountUsage({ providerId: 'new-coding' })).resolves.toMatchObject(blocked);
    await expect(mutateBailianPersonalUsage('new-coding', 'connect')).resolves.toMatchObject(blocked);
    await expect(mutateBailianPersonalUsage('new-coding', 'disconnect')).resolves.toMatchObject(loggedOut);
    await expect(mutateBailianPersonalUsage('new-coding', 'confirm', nonce)).resolves.toMatchObject(loggedOut);
    expect(adapter.clear).toHaveBeenCalledTimes(2);
    expect(adapter.connect).toHaveBeenCalledTimes(1);
    expect(adapter.read).not.toHaveBeenCalled();
  });
});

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

  it.each([
    { firstHasKey: true, status: 200, kind: 'deepseek-balance', agent: 'claude-code', endpoint: 'https://api.deepseek.com/user/balance' },
    { firstHasKey: true, status: 401, kind: 'deepseek-balance', agent: 'claude-code', endpoint: 'https://api.deepseek.com/user/balance' },
    { firstHasKey: false, status: 200, kind: 'opencode-go-quota', agent: 'pi', endpoint: 'https://opencode.ai/zen/go/v1/usage' },
    { firstHasKey: false, status: 401, kind: 'opencode-go-quota', agent: 'pi', endpoint: 'https://opencode.ai/zen/go/v1/usage' },
  ])('identifies the actual mixed-provider read and refresh ($agent, HTTP $status)', async ({ firstHasKey, status, kind, agent, endpoint }) => {
    setAccountUsageProviderReader(id => mkProvider({ id, routing: {
      'claude-code': { upstream: 'https://api.deepseek.com/anthropic', authStrategy: 'api-key-header' },
      pi: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' },
    } }));
    setAccountUsageKeyReader((_id, agent) => agent === 'pi' || (agent === 'claude-code' && firstHasKey) ? `fixture-${agent}` : null);
    const requests: Array<{ endpoint: string; agentMatches: boolean }> = [];
    setAccountUsageFetch(async (input, init) => {
      requests.push({ endpoint: String(input), agentMatches: new Headers(init?.headers).get('Authorization') === `Bearer fixture-${agent}` });
      return jsonRes(status === 200 ? (firstHasKey ? DEEPSEEK_BALANCE : OPENCODE_GO_USAGE) : {}, status);
    });
    const first = await readProviderAccountUsage({ providerId: 'mixed' });
    nowMs += 16_000;
    const refresh = await readProviderAccountUsage({ providerId: 'mixed', forceRefresh: true });
    expect(requests).toEqual(Array.from({ length: 2 }, () => ({ endpoint, agentMatches: true })));
    for (const result of [first, refresh]) {
      expect(result).toMatchObject(status === 200
        ? { status: 'ready', agent, snapshot: { kind } }
        : { status: 'unavailable', usageKind: kind, error: 'auth' });
    }
  });

  it('delivers reverse-order provider refresh replies to their original accounts', async () => {
    setAccountUsageProviderReader(id => mkProvider({ id, routing: id === 'a' ? {
      'claude-code': { upstream: 'https://api.deepseek.com/anthropic', authStrategy: 'api-key-header' },
      pi: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' },
    } : { pi: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' } } }));
    setAccountUsageKeyReader((id, agent) => `fixture-${id}-${agent}`);
    const requests: Array<{ endpoint: string; role: string }> = [];
    let resolveDeepSeek!: (response: Response) => void;
    setAccountUsageFetch(async (input, init) => {
      const endpoint = String(input);
      const auth = new Headers(init?.headers).get('Authorization');
      requests.push({ endpoint, role: auth === 'Bearer fixture-a-claude-code' ? 'A' : auth === 'Bearer fixture-b-pi' ? 'B' : 'unexpected' });
      if (endpoint === 'https://api.deepseek.com/user/balance') return new Promise(resolve => { resolveDeepSeek = resolve; });
      return jsonRes(OPENCODE_GO_USAGE);
    });
    const a = readProviderAccountUsage({ providerId: 'a', forceRefresh: true });
    const b = await readProviderAccountUsage({ providerId: 'b', forceRefresh: true });
    resolveDeepSeek(jsonRes(DEEPSEEK_BALANCE));
    const aResult = await a;
    expect(requests).toEqual([
      { endpoint: 'https://api.deepseek.com/user/balance', role: 'A' },
      { endpoint: 'https://opencode.ai/zen/go/v1/usage', role: 'B' },
    ]);
    expect(b).toMatchObject({ status: 'ready', agent: 'pi', snapshot: { kind: 'opencode-go-quota', windows: [{ id: 'rolling', usedPercent: 25 }, { id: 'weekly', usedPercent: 40 }, { id: 'monthly', usedPercent: 100 }] } });
    expect(aResult).toMatchObject({ status: 'ready', agent: 'claude-code', snapshot: { kind: 'deepseek-balance', balances: [{ totalBalance: '194.06' }] } });
    expect(await readProviderAccountUsage({ providerId: 'a' })).toEqual(aResult);
    expect(await readProviderAccountUsage({ providerId: 'b' })).toEqual(b);
    expect(requests).toHaveLength(2);
  });

  it.each(['cloudos.com', 'beta.cloudos.com'])('binds CloudOS usage to the matching gateway and credential on %s', async domain => {
    const gateway = 'https://gemini-api.' + domain;
    const auth = 'https://gemini.' + domain + '/api/store/coding-auth/cindy';
    const route = (upstream: string) => ({ upstream, authStrategy: 'api-key-header' as const });
    const oauth = { flow: 'device-code' as const, clientId: 'cloudos-cindy', scopes: '',
      tokenUrl: auth + '/token', deviceAuthorizationUrl: auth + '/device' };
    setAccountUsageProviderReader(id => mkProvider({ id,
      auth: id === 'pi' ? { method: 'apiKey' } : { method: 'oauth', oauth: id === 'mismatch'
        ? { ...oauth, tokenUrl: 'https://invalid.example/token' } : oauth },
      routing: id === 'pi' ? { pi: route(gateway + '/v1') }
        : { codex: route(gateway + '/v1'), 'claude-code': route(gateway), pi: route(gateway + '.invalid/v1') },
    }));
    const prepare = vi.fn(async () => {});
    setAccountUsageOAuthReader(() => 'test-access', prepare);
    setAccountUsageKeyReader(() => 'test-static');
    const fetch = vi.fn<typeof globalThis.fetch>(async () => jsonRes({
      plan: 'coding_plan', reset_window_hours: 24, daily_used_pct: 31.5, resets_at: new Date(nowMs + 3600000).toISOString(),
      seat_code: 'discard',
    }));
    setAccountUsageFetch(fetch);
    expect(resolveProviderAccountUsage('mismatch', 'codex')).toBeNull();
    expect(resolveProviderAccountUsage('cloud', 'pi')).toBeNull();
    expect(await readProviderAccountUsage({ providerId: 'cloud' }, undefined, false)).toEqual({ status: 'unsupported' });
    expect(fetch).not.toHaveBeenCalled();
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const result = await readProviderAccountUsage({ providerId: agent === 'pi' ? 'pi' : 'cloud', agent });
      expect(result.status === 'ready' && result.snapshot).toEqual({
        kind: 'cloudos-quota', usedPercent: 31.5, resetsAt: nowMs + 3600000, fetchedAt: nowMs,
      });
      expect(fetch).toHaveBeenLastCalledWith(gateway + '/v1/usage', expect.objectContaining({
        headers: { Authorization: agent === 'pi' ? 'Bearer test-static' : 'Bearer test-access', Accept: 'application/json' }, redirect: 'error',
      }));
    }
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects untrusted CloudOS routes, non-plan responses and invalid daily windows', () => {
    for (const upstream of ['http://gemini-api.cloudos.com', 'https://other.example/v1',
      'https://gemini-api.cloudos.com/v1/models', 'https://gemini-api.cloudos.com/v1?key=fixture',
      'https://user@gemini-api.cloudos.com/v1', 'https://gemini-api.cloudos.com:8443']) {
      expect(cloudosUsageEndpoint(upstream)).toBeNull();
    }
    const quota = { plan: 'coding_plan', reset_window_hours: 24, daily_used_pct: 100,
      resets_at: new Date(nowMs + 60_000).toISOString() };
    expect(parseCloudosUsage(quota, nowMs).usedPercent).toBe(100);
    for (const override of [{ plan: 'api' }, { daily_used_pct: -1 }, { daily_used_pct: 101 },
      { daily_used_pct: '30' }, { reset_window_hours: 168 }, { resets_at: new Date(nowMs).toISOString() }]) {
      expect(() => parseCloudosUsage({ ...quota, ...override }, nowMs)).toThrow();
    }
  });

  it('invalidates CloudOS quota on key changes, daily reset and rejected credentials', async () => {
    setAccountUsageProviderReader(id => mkProvider({ id, routing: {
      pi: { upstream: 'https://gemini-api.cloudos.com/v1', authStrategy: 'api-key-header' },
    } }));
    let key = 'fixture-first';
    setAccountUsageKeyReader(() => key);
    const quota = (used: number) => jsonRes({ plan: 'coding_plan', reset_window_hours: 24,
      daily_used_pct: used, resets_at: new Date(nowMs + 10_000).toISOString() });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => quota(77))
      .mockImplementationOnce(async () => quota(21))
      .mockImplementationOnce(async () => quota(0))
      .mockImplementationOnce(async () => new Response(null, { status: 401 }));
    setAccountUsageFetch(fetch);
    const read = (forceRefresh = false) => readProviderAccountUsage({ providerId: 'cloud', agent: 'pi', forceRefresh });
    expect(await read()).toMatchObject({ status: 'ready', snapshot: { usedPercent: 77 } });
    key = 'fixture-second';
    expect(await read()).toMatchObject({ status: 'ready', snapshot: { usedPercent: 21 } });
    nowMs += 10_000;
    const duringCooldown = await read();
    expect(duringCooldown.status === 'ready' && duringCooldown.snapshot.kind === 'cloudos-quota'
      && currentCloudosUsage(duringCooldown.snapshot, nowMs)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    nowMs += 5_000;
    expect(await read()).toMatchObject({ status: 'ready', snapshot: { usedPercent: 0 } });
    nowMs += 15_000;
    expect(await read(true)).toMatchObject({ status: 'unavailable', error: 'auth' });
    expect(await read()).toMatchObject({ status: 'unavailable', error: 'auth' });
    expect(fetch).toHaveBeenCalledTimes(4);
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
    await Promise.resolve();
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
    await Promise.resolve();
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

  it('forces one fresh GLM read after a rejected turn despite a recent panel read', async () => {
    setAccountUsageProviderReader(() => mkProvider({
      routing: { pi: { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' } },
    }));
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => jsonRes({ data: {
        limits: [{ type: 'CREDIT_LIMIT', unit: 6, percentage: 20, nextResetTime: nowMs + 60_000 }],
      } }))
      .mockImplementationOnce(async () => jsonRes({ data: {
        limits: [{ type: 'CREDIT_LIMIT', unit: 6, percentage: 100, nextResetTime: nowMs + 120_000 }],
      } }));
    setAccountUsageFetch(fetch);
    await readZhipuCodingPlanAccountUsage({ providerId: 'glm' });
    nowMs += 1_000;
    const afterLimit = await readZhipuCodingPlanAccountUsage({ providerId: 'glm' }, 'after-limit');
    expect(afterLimit).toMatchObject({ snapshot: { weekly: { usedPercent: 100 } }, stale: false });
    expect(fetch).toHaveBeenCalledTimes(2);
    await readZhipuCodingPlanAccountUsage({ providerId: 'glm' }, 'after-limit');
    expect(fetch).toHaveBeenCalledTimes(2);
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
    const resolution = resolveProviderAccountUsage('deepseek', 'pi');
    expect(resolution).toBeNull();
    expect(seen).toEqual(['pi']);
    await expect(
      readProviderAccountUsage({ providerId: 'deepseek', agent: 'pi' }),
    ).resolves.toEqual({ status: 'unavailable', error: 'no-credentials' });
  });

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
      usageKind: 'zhipu-coding-plan-quota',
      dashboardUrl: 'https://z.ai/manage-apikey/coding-plan/personal/my-plan',
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://api.z.ai/api/monitor/usage/quota/limit', expect.anything(),
    );
  });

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
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([200, 503])('drops an in-flight DeepSeek HTTP %s result from a replaced key', async (status) => {
    let key = 'fake-deepseek-key-a';
    setAccountUsageKeyReader(() => key);
    const request = { providerId: 'deepseek' };
    const newBalance = { ...DEEPSEEK_BALANCE, balance_infos: [{
      ...DEEPSEEK_BALANCE.balance_infos[0], total_balance: '80.00', topped_up_balance: '80.00',
    }] };
    let finishOld!: (response: Response) => void;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonRes(DEEPSEEK_BALANCE))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishOld = resolve; }))
      .mockResolvedValueOnce(jsonRes(newBalance));
    setAccountUsageFetch(fetchMock as typeof fetch);
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({
      status: 'ready', snapshot: { balances: [{ totalBalance: '194.06' }] },
    });
    nowMs += 31 * 60_000;
    const old = readProviderAccountUsage({ ...request, forceRefresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    key = 'fake-deepseek-key-b';
    const fresh = await readProviderAccountUsage(request);
    expect(fresh).toMatchObject({ status: 'ready', snapshot: { balances: [{ totalBalance: '80.00' }] } });
    finishOld(jsonRes(DEEPSEEK_BALANCE, status));

    await expect(old).resolves.toEqual({ status: 'unavailable', error: 'updating' });
    await expect(readProviderAccountUsage(request)).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map(([, options]) => options.headers.Authorization)).toEqual([
      'Bearer fake-deepseek-key-a', 'Bearer fake-deepseek-key-a', 'Bearer fake-deepseek-key-b',
    ]);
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
    nowMs += 31 * 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(calls).toBe(2);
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
    nowMs += 6 * 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    nowMs += 24 * 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    recordProviderAccountActivity('deepseek');
    nowMs += 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    nowMs += 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    nowMs += 6 * 60_000;
    await readProviderAccountUsage({ providerId: 'deepseek' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('clears the DeepSeek snapshot when its API key is rejected', async () => {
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
    expect(second).toMatchObject({ status: 'unavailable', error: 'auth' });
    expect(second).not.toHaveProperty('snapshot');
    await expect(readProviderAccountUsage({ providerId: 'deepseek', forceRefresh: true })).resolves.toEqual(second);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([200, 503])('handles a late DeepSeek auth rejection after a concurrent HTTP %s', async (status) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonRes(DEEPSEEK_BALANCE));
    setAccountUsageFetch(fetchMock as typeof fetch);
    const request = { providerId: 'deepseek' };
    await readProviderAccountUsage(request);
    nowMs += 31 * 60_000;
    let finishAuth!: (response: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishAuth = resolve; }))
      .mockResolvedValueOnce(status === 200 ? jsonRes(DEEPSEEK_BALANCE) : jsonRes({}, status));
    const auth = readProviderAccountUsage({ ...request, forceRefresh: true });
    const settled = await readProviderAccountUsage({ ...request, forceRefresh: true });
    finishAuth(jsonRes({}, 401));
    if (status === 200) {
      expect(settled).toMatchObject({ status: 'ready', stale: false, snapshot: { fetchedAt: nowMs } });
      await expect(auth).resolves.toEqual(settled);
    } else {
      expect(settled).toMatchObject({ status: 'ready', stale: true, error: 'server' });
      await expect(auth).resolves.toMatchObject({ status: 'unavailable', error: 'auth' });
      await expect(readProviderAccountUsage(request)).resolves.toMatchObject({ status: 'unavailable', error: 'auth' });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each(['success', 'auth'] as const)('keeps a newer DeepSeek auth rejection when the %s response settles last', async (settlesLast) => {
    let finishLast!: (response: Response) => void;
    const pending = () => new Promise<Response>(resolve => { finishLast = resolve; });
    const immediate = async (response: Response) => response;
    const unauthorized = jsonRes({}, 401);
    const success = jsonRes(DEEPSEEK_BALANCE);
    const fetchMock = vi.fn()
      .mockImplementationOnce(settlesLast === 'success' ? pending : () => immediate(success))
      .mockImplementationOnce(settlesLast === 'auth' ? pending : () => immediate(unauthorized))
      .mockResolvedValueOnce(jsonRes(DEEPSEEK_BALANCE));
    setAccountUsageFetch(fetchMock as typeof fetch);
    const request = { providerId: 'deepseek', forceRefresh: true };
    const olderRead = readProviderAccountUsage(request);
    const newerRead = readProviderAccountUsage(request);
    if (settlesLast === 'success') {
      await expect(newerRead).resolves.toMatchObject({ status: 'unavailable', error: 'auth' });
      finishLast(success);
      await expect(olderRead).resolves.toMatchObject({ status: 'unavailable', error: 'auth' });
    } else {
      await expect(olderRead).resolves.toMatchObject({ status: 'ready', stale: false });
      finishLast(unauthorized);
      await expect(newerRead).resolves.toMatchObject({ status: 'unavailable', error: 'auth' });
    }
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({ status: 'unavailable', error: 'auth' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    nowMs += 16_000;
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({ status: 'ready', stale: false, snapshot: { fetchedAt: nowMs } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([503, 429])('keeps the last DeepSeek amount and timestamp when a manual read returns %s', async (status) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonRes(DEEPSEEK_BALANCE))
      .mockResolvedValueOnce(jsonRes({}, status, { 'retry-after': '60' }))
      .mockResolvedValueOnce(jsonRes(DEEPSEEK_BALANCE));
    setAccountUsageFetch(fetchMock as typeof fetch);
    const request = { providerId: 'deepseek' };
    const first = await readProviderAccountUsage(request);
    expect(first).toMatchObject({ status: 'ready' });
    if (first.status !== 'ready') throw new Error('Expected the original balance');
    nowMs += 60_000;
    const failed = await readProviderAccountUsage({ ...request, forceRefresh: true });
    expect(failed).toMatchObject({ status: 'ready', stale: true, snapshot: first.snapshot });
    await expect(readProviderAccountUsage({ ...request, forceRefresh: true })).resolves.toMatchObject({
      status: 'ready', stale: true, snapshot: first.snapshot,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    nowMs += 61_000;
    await expect(readProviderAccountUsage({ ...request, forceRefresh: true })).resolves.toMatchObject({
      status: 'ready', stale: false, snapshot: { fetchedAt: nowMs },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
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

  it('coalesces OAuth quota by token and fetches again after logout even if the token is reused', async () => {
    current.routing.codex = current.routing.pi;
    current.auth = { method: 'oauth', oauth: { tokenUrl: 'https://auth.kimi.com/api/oauth/token' } } as Provider['auth'];
    setAccountUsageOAuthReader(() => 'fixture-oauth-token', async () => {});
    fetcher.mockImplementation(async () => jsonRes(payload));
    const both = () => Promise.all([read(), readKimiCodingAccountUsage({ providerId: current.id, agent: 'pi' })]);
    const [codex, pi] = await both();
    expect([codex, pi]).toMatchObject([
      { status: 'ready', agent: 'codex' }, { status: 'ready', agent: 'pi' },
    ]);
    const ref = codex[PROVIDER_QUOTA_REF];
    expect(ref).toMatch(/^[0-9a-f]{64}$/);
    expect(pi[PROVIDER_QUOTA_REF]).toBe(ref);
    expect(JSON.stringify(codex)).not.toContain(ref);
    expect(structuredClone(pi)[PROVIDER_QUOTA_REF]).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
    recordProviderAccountActivity(current.id);
    nowMs += 300_001;
    expect((await both()).map(result => result[PROVIDER_QUOTA_REF])).toEqual([ref, ref]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    invalidateKimiAccountUsage();
    expect((await read())[PROVIDER_QUOTA_REF]).not.toBe(ref);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each(['endpoint', 'credential'] as const)('keeps equal Kimi quota readings from different %s scopes separate', async difference => {
    current.routing.codex = { ...current.routing.pi!, upstream: difference === 'endpoint'
      ? 'https://api.kimi.ai/coding' : 'https://api.kimi.com/coding' };
    current.auth = { method: 'oauth', oauth: { tokenUrl: 'https://auth.kimi.com/api/oauth/token' } } as Provider['auth'];
    setAccountUsageOAuthReader((_id, agent) => difference === 'credential' && agent === 'pi' ? 'second-fixture' : 'first-fixture', async () => {});
    fetcher.mockImplementation(async () => jsonRes(payload));
    const results = await Promise.all(['codex', 'pi'].map(agent =>
      readKimiCodingAccountUsage({ providerId: current.id, agent: agent as AgentKind })));
    const refs = results.map(result => result[PROVIDER_QUOTA_REF]);
    expect(results.map(result => result.status)).toEqual(['ready', 'ready']);
    expect(refs.every(ref => typeof ref === 'string')).toBe(true);
    expect(new Set(refs).size).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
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
    await Promise.resolve();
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
    await Promise.resolve();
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
    await Promise.resolve();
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

  it('shares cold and active-refresh reads only across engines with the same key', async () => {
    current.routing.pi = current.routing.codex;
    current.routing['claude-code'] = current.routing.codex;
    setAccountUsageKeyReader((_id, agent) => agent === 'pi' ? 'separate-fixture-key' : 'synthetic-opencode-key');
    fetcher.mockImplementation(async () => jsonRes(OPENCODE_GO_USAGE));
    const readAll = () => Promise.all((['claude-code', 'codex', 'pi'] as const).map(agent =>
      readOpenCodeGoAccountUsage({ providerId: current.id, agent }),
    ));
    expect(await readAll()).toMatchObject([
      { status: 'ready', agent: 'claude-code' }, { status: 'ready', agent: 'codex' }, { status: 'ready', agent: 'pi' },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    recordProviderAccountActivity(current.id);
    nowMs += 300_001;
    await readAll();
    expect(fetcher).toHaveBeenCalledTimes(4);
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

  it('shares Command Code requests across aliases with the same key and isolates different keys', async () => {
    setAccountUsageKeyReader((providerId, agent) =>
      providerId === 'command-code' && agent === 'codex' ? 'other-fixture-key' : 'same-fixture-key',
    );
    const requests = [
      { providerId: 'command-code', agent: 'claude-code' },
      { providerId: 'command-alias', agent: 'codex' },
      { providerId: 'command-code', agent: 'codex' },
    ] as const;
    expect(await Promise.all(requests.map(request => readProviderAccountUsage(request)))).toMatchObject([
      { status: 'ready', agent: 'claude-code' }, { status: 'ready', agent: 'codex' }, { status: 'ready', agent: 'codex' },
    ]);
    const authHeaders = fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization'));
    expect(authHeaders.filter(header => header === 'Bearer same-fixture-key')).toHaveLength(2);
    expect(authHeaders.filter(header => header === 'Bearer other-fixture-key')).toHaveLength(2);
    await readProviderAccountUsage(requests[1]);
    expect(fetcher).toHaveBeenCalledTimes(4);

    recordProviderAccountActivity('command-alias');
    nowMs += 300_001;
    await Promise.all(requests.slice(0, 2).map(request => readProviderAccountUsage(request)));
    expect(fetcher).toHaveBeenCalledTimes(6);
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

    nowMs += 16_000;
    const second = await readProviderAccountUsage({ providerId: 'command-code', forceRefresh: true });
    expect(second).toMatchObject({ status: 'ready', snapshot: { kind: 'command-code-quota', planId: null } });
    expect(creditsCalls).toBe(2);
    expect(subCalls).toBe(1);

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

  it('parses MiMo Token Plan UTC timestamps and quota edge cases strictly', () => {
    expect(mimoTokenPlanUsageEndpoint('https://token-plan-cn.xiaomimimo.com/v1')).toBe('https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan');
    expect(mimoTokenPlanUsageEndpoint('https://token-plan-sgp.xiaomimimo.com/anthropic/')).toBe('https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan');
    expect(mimoTokenPlanUsageEndpoint('https://token-plan-ams.xiaomimimo.com/v1')).toBe('https://token-plan-ams.xiaomimimo.com/v1/platform/token_plan');
    for (const rejected of [
      'https://api.xiaomimimo.com/v1',
      'http://token-plan-cn.xiaomimimo.com/v1',
      'https://token-plan-cn.xiaomimimo.com:8443/v1',
      'https://token-plan-cn.xiaomimimo.com/v2',
      'https://token-plan-cn.xiaomimimo.com/v1?foo=1',
      'https://evil.example/v1',
    ]) {
      expect(mimoTokenPlanUsageEndpoint(rejected), rejected).toBeNull();
    }

    expect(parseMimoUtcDateTime('2026-09-21 23:59:59')).toBe(Date.UTC(2026, 8, 21, 23, 59, 59));
    expect(parseMimoUtcDateTime('2026-02-30 12:00:00')).toBeNull();

    const parsed = parseMimoTokenPlanUsage({
      object: 'token_plan',
      plan_code: 'pro',
      period: { start_at: '2026-09-21 23:59:59', end_at: '2027-09-21 23:59:59' },
      quota: { total_credits: 10_000_000, used_credits: 1_500_000, remaining_credits: 8_500_000 },
      auto_renew: false,
      claw_enabled: false,
    }, 1234);
    expect(parsed).toEqual({
      kind: 'mimo-token-plan-quota',
      planCode: 'pro',
      periodStartAt: Date.UTC(2026, 8, 21, 23, 59, 59),
      resetsAt: Date.UTC(2027, 8, 21, 23, 59, 59),
      totalCredits: 10_000_000,
      usedCredits: 1_500_000,
      remainingCredits: 8_500_000,
      usedPercent: 15,
      autoRenew: false,
      fetchedAt: 1234,
    });

    expect(parseMimoTokenPlanUsage({
      object: 'token_plan',
      quota: { total_credits: 0, used_credits: 0, remaining_credits: 0 },
    }, 1234).usedPercent).toBe(100);

    expect(() => parseMimoTokenPlanUsage({ object: 'other', quota: {} }, 1234)).toThrow();
  });

  it('reads MiMo Token Plan only on official endpoints, shares cache across engines, refreshes after resetsAt, and clears on 401', async () => {
    const route = (upstream: string) => ({ upstream, authStrategy: 'api-key-header' as const });
    nowMs = Date.UTC(2026, 8, 21, 12, 0, 0);
    setAccountUsageProviderReader((id) => {
      if (id === 'mimo-payg') {
        return mkProvider({ id, routing: { codex: route('https://api.xiaomimimo.com/v1') } });
      }
      if (id === 'mimo-proxy') {
        return mkProvider({ id, routing: { codex: route('https://proxy.example/v1') } });
      }
      if (id === 'mimo-mixed') {
        return mkProvider({
          id,
          routing: {
            'claude-code': route('https://api.deepseek.com/anthropic'),
            codex: route('https://token-plan-sgp.xiaomimimo.com/v1'),
          },
        });
      }
      if (id === 'mimo-bailian-mixed') {
        return mkProvider({
          id,
          source: 'user',
          routing: {
            'claude-code': {
              upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
              catalogPresetId: 'aliyun-bailian-token-plan-cn',
              usagePresetId: 'aliyun-bailian-token-plan-cn',
              authStrategy: 'api-key-header' as const,
            },
            codex: route('https://token-plan-cn.xiaomimimo.com/v1'),
          },
        });
      }
      return mkProvider({
        id,
        routing: {
          'claude-code': route('https://token-plan-cn.xiaomimimo.com/anthropic'),
          codex: route('https://token-plan-cn.xiaomimimo.com/v1'),
          pi: route('https://token-plan-cn.xiaomimimo.com/v1'),
        },
      });
    });
    setAccountUsageKeyReader(() => 'tp-personal-secret-key');

    const payload1 = {
      object: 'token_plan',
      plan_code: 'pro',
      period: { start_at: '2026-08-21 12:00:00', end_at: '2026-09-21 12:01:00' },
      quota: { total_credits: 10_000_000, used_credits: 1_500_000, remaining_credits: 8_500_000 },
      auto_renew: true,
    };
    const payload2 = {
      object: 'token_plan',
      plan_code: 'pro',
      period: { start_at: '2026-09-21 12:01:00', end_at: '2026-10-21 12:01:00' },
      quota: { total_credits: 10_000_000, used_credits: 0, remaining_credits: 10_000_000 },
      auto_renew: true,
    };
    const fetcher = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => jsonRes(payload1))
      .mockImplementationOnce(async () => jsonRes(payload2))
      .mockImplementationOnce(async () => jsonRes({}, 401));
    setAccountUsageFetch(fetcher);

    expect(await readProviderAccountUsage({ providerId: 'mimo-payg' })).toEqual({ status: 'unsupported' });
    expect(await readProviderAccountUsage({ providerId: 'mimo-proxy' })).toEqual({ status: 'unsupported' });
    expect(await readProviderAccountUsage({ providerId: 'mimo-cn' }, undefined, false)).toEqual({ status: 'unsupported' });
    expect(resolveProviderAccountUsage('mimo-mixed')?.integrationId).toBe('mimo-token-plan-quota-v1');
    expect(resolveProviderAccountUsage('mimo-mixed', 'claude-code')?.integrationId).toBe('deepseek-balance-v1');
    setAccountUsageKeyReader((_id, agent) => (agent === 'codex' ? 'tp-codex-only-key' : null));
    expect(resolveProviderAccountUsage('mimo-cn')).toMatchObject({
      integrationId: 'mimo-token-plan-quota-v1',
      agent: 'codex',
      key: 'tp-codex-only-key',
    });
    setAccountUsageKeyReader(() => 'tp-personal-secret-key');

    const [cc, codex] = await Promise.all([
      readProviderAccountUsage({ providerId: 'mimo-cn', agent: 'claude-code' }),
      readMimoTokenPlanAccountUsage({ providerId: 'mimo-cn', agent: 'codex' }),
    ]);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan',
      expect.objectContaining({
        headers: { Authorization: 'Bearer tp-personal-secret-key', Accept: 'application/json' },
        redirect: 'error',
      }),
    );
    expect(cc).toMatchObject({
      status: 'ready',
      stale: false,
      snapshot: { kind: 'mimo-token-plan-quota', planCode: 'pro', usedPercent: 15, remainingCredits: 8_500_000 },
    });
    expect(codex).toMatchObject({ status: 'ready', stale: false, snapshot: { usedPercent: 15 } });
    expect(await readProviderAccountUsage({ providerId: 'mimo-bailian-mixed', agent: 'codex' })).toMatchObject({
      status: 'ready',
      agent: 'codex',
      snapshot: { kind: 'mimo-token-plan-quota', usedPercent: 15 },
    });

    nowMs = Date.UTC(2026, 8, 21, 12, 1, 1);
    const refreshed = await readProviderAccountUsage({ providerId: 'mimo-cn', agent: 'pi' });
    expect(refreshed).toMatchObject({ status: 'ready', snapshot: { usedPercent: 0, remainingCredits: 10_000_000 } });
    expect(fetcher).toHaveBeenCalledTimes(2);

    nowMs += 20_000;
    const rejected = await readProviderAccountUsage({ providerId: 'mimo-cn', forceRefresh: true });
    expect(rejected).toMatchObject({ status: 'unavailable', error: 'auth' });
    expect(await readProviderAccountUsage({ providerId: 'mimo-cn' })).toMatchObject({ status: 'unavailable', error: 'auth' });
  });
});

describe('MiniMax plan usage', () => {
  const start = 1796660400000;
  const end = start + 5 * 60 * 60_000;
  const weekEnd = start + 3 * 86_400_000;
  const payload = {
    base_resp: { status_code: 0 },
    model_remains: [
      { model_name: 'video', current_interval_remaining_percent: 100 },
      { model_name: 'general', start_time: start, end_time: end, weekly_end_time: weekEnd,
        current_interval_usage_count: 88, current_interval_remaining_percent: 27,
        current_weekly_status: 2, current_weekly_remaining_percent: 0 },
    ],
  };
  const fetcher = vi.fn<typeof fetch>();
  beforeEach(() => {
    setAccountUsageNow(() => start + 600);
    setAccountUsageProviderReader(() => mkProvider({ id: 'minimax', routing: {
      'claude-code': { upstream: 'https://api.minimax.io/anthropic', authStrategy: 'api-key-header' },
      codex: { upstream: 'https://api.minimaxi.com/v1', authStrategy: 'api-key-header' },
      pi: { upstream: 'https://api.minimax.io.proxy.example/v1', authStrategy: 'api-key-header' },
    } }));
    setAccountUsageKeyReader((_id, agent) => agent === 'codex' ? 'fixture-cn' : 'fixture-global');
    fetcher.mockReset().mockImplementation(async () => jsonRes(payload));
    setAccountUsageFetch(fetcher);
  });
  afterEach(resetProviderAccountUsageForTest);

  it('pins requests to the regional plan endpoint and the selected runtime key without following redirects', async () => {
    for (const [agent, domain, key] of [
      ['claude-code', 'www.minimax.io', 'fixture-global'],
      ['codex', 'www.minimaxi.com', 'fixture-cn'],
    ] as const) {
      const input = { providerId: 'minimax', agent };
      const expected = { status: 'ready', stale: false, agent, snapshot: { kind: 'minimax-plan-quota',
        windows: [{ id: 'current', remainingPercent: 27, resetsAt: end, durationMs: end - start },
          { id: 'weekly', remainingPercent: 0, resetsAt: weekEnd, durationMs: null }] } };
      expect(await readProviderAccountUsage(input)).toMatchObject(expected);
      expect(await readProviderAccountUsage(input)).toMatchObject(expected);
      expect(fetcher).toHaveBeenLastCalledWith(`https://${domain}/v1/token_plan/remains`, expect.objectContaining({
        redirect: 'error', headers: expect.objectContaining({ Authorization: `Bearer ${key}` }),
      }));
    }
    await readProviderAccountUsage({ providerId: 'minimax', agent: 'pi' });
    await readProviderAccountUsage({ providerId: 'minimax', agent: 'codex' }, undefined, false);
    setAccountUsageKeyReader(() => 'sk-api-fixture');
    expect(await readProviderAccountUsage({ providerId: 'minimax', agent: 'codex' })).toEqual({ status: 'unsupported' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([1004, 2049])('classifies MiniMax service code %s as auth and drops cached quota', async (code) => {
    const input = { providerId: 'minimax', agent: 'codex' as const };
    expect(await readProviderAccountUsage(input)).toMatchObject({ status: 'ready' });
    setAccountUsageNow(() => start + 60_000);
    fetcher.mockResolvedValue(jsonRes({ base_resp: { status_code: code }, model_remains: payload.model_remains }));
    expect(await readProviderAccountUsage({ ...input, forceRefresh: true })).toEqual({ status: 'unavailable', error: 'auth', usageKind: 'minimax-plan-quota' });
    expect(await readProviderAccountUsage(input)).toEqual({ status: 'unavailable', error: 'auth', usageKind: 'minimax-plan-quota' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    setAccountUsageKeyReader(() => 'fixture-replacement');
    fetcher.mockResolvedValue(jsonRes(payload));
    expect(await readProviderAccountUsage(input)).toMatchObject({ status: 'ready', stale: false });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each([1000, '1004', null])('does not classify an unrelated or malformed MiniMax service code %s as auth', async (code) => {
    fetcher.mockResolvedValue(jsonRes({ base_resp: { status_code: code } }));
    expect(await readProviderAccountUsage({ providerId: 'minimax', agent: 'codex' })).toMatchObject({
      status: 'unavailable', error: 'invalid-response',
    });
  });

  it('does not infer missing percentages, display unlimited as full, or substitute other model buckets', async () => {
    fetcher.mockResolvedValueOnce(jsonRes({ ...payload, model_remains: [payload.model_remains[0],
      { model_name: 'MiniMax-M*', current_interval_total_count: 100, current_interval_usage_count: 90,
        current_weekly_status: 3, current_weekly_remaining_percent: 100 },
    ] }));
    expect(await readProviderAccountUsage({ providerId: 'minimax', agent: 'codex' })).toMatchObject({
      status: 'ready', snapshot: { windows: [] },
    });
  });
});

describe('Copilot local account quota', () => {
  const now = Date.parse('2026-12-06T00:00:00Z');
  const reset = '2027-01-01T00:00:00Z';
  const oauth = providerPresetOAuth('github-copilot')!;
  const provider = mkProvider({
    id: 'copilot-quota-test',
    auth: { method: 'oauth', oauth },
    routing: {
      pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
      codex: { upstream: 'https://proxy.example.invalid', authStrategy: 'oauth-token' },
    },
  });
  const req = { providerId: provider.id, agent: 'pi' as const };
  const personal = {
    copilot_plan: 'business',
    token_based_billing: true,
    quota_reset_date: reset,
    quota_snapshots: { premium_interactions: {
      entitlement: 100, remaining: 70.25, percent_remaining: 70.3, unlimited: false, has_quota: true,
    } },
  };

  beforeEach(() => {
    resetProviderAccountUsageForTest();
    setAccountUsageProviderReader(id => id === provider.id ? provider : undefined);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'fixture-owner', generation: 1 }));
    setAccountUsageNow(() => now);
    setCopilotUsageCredentialReader(() => ({ key: 'fixture-github-oauth', generation: 1 }));
  });
  afterEach(resetProviderAccountUsageForTest);

  it('preserves AI Credits and expiry, and keeps legacy request units separate', () => {
    const quota = parseCopilotUsage(personal, now);
    expect(quota).toMatchObject({ unit: 'credits', state: 'personal', used: 29.75, remaining: 70.25, percentRemaining: 70.3 });
    expect(currentCopilotUsage(quota, Date.parse(reset))).toBeNull();
    expect(parseCopilotUsage({ ...personal, token_based_billing: false }, now).unit).toBe('premiumRequests');
    expect(parseCopilotUsage({ copilot_plan: 'free', quota_snapshots: {
      chat: { entitlement: 50, remaining: 30, unlimited: false },
    } }, now)).toMatchObject({ unit: 'chatRequests', used: 20, remaining: 30, percentRemaining: null });
  });

  it('uses the finite allowance basis and the precise per-quota reset', () => {
    expect(parseCopilotUsage({ ...personal, token_based_billing: undefined, quota_reset_date_utc: '2027-01-02T00:00:00Z', quota_snapshots: {
      premium_interactions: { entitlement: '1000', credits_used: '32.5', quota_remaining: 870.25,
        quota_reset_at: Date.parse(reset) / 1000, percent_remaining: 87, unlimited: false, has_quota: false, token_based_billing: true },
    } }, now)).toMatchObject({ state: 'personal', unit: 'credits', used: 129.75, remaining: 870.25, resetsAt: Date.parse(reset) });
  });

  it('skips unallocated premium quota and does not guess a missing organization pool', () => {
    expect(parseCopilotUsage({ copilot_plan: 'free', quota_snapshots: {
      premium_interactions: { entitlement: '0', unlimited: false, remaining: 0 },
      chat: { entitlement: 50, remaining: 30, unlimited: false },
    } }, now)).toMatchObject({ unit: 'chatRequests', state: 'personal', used: 20, remaining: 30 });
    expect(parseCopilotUsage({ ...personal, quota_snapshots: {} }, now)).toMatchObject({ state: 'unknown', percentRemaining: null });
  });

  it('keeps shared-pool status without inventing personal numbers', () => {
    expect(parseCopilotUsage({ ...personal, quota_snapshots: {
      premium_interactions: { unlimited: true, entitlement: -1, remaining: 0, percent_remaining: 100, has_quota: false },
    } }, now)).toMatchObject({ state: 'shared', hasQuota: false, used: null, remaining: null, percentRemaining: null });
    expect(() => parseCopilotUsage({ message: 'error' }, now)).toThrow();
  });

  it('only sends the existing OAuth credential to the fixed official endpoint, locally', async () => {
    const fetch = vi.fn(async () => jsonRes(personal));
    setAccountUsageFetch(fetch);
    expect(await readProviderAccountUsage(req, undefined, false)).toEqual({ status: 'unsupported' });
    expect(await readProviderAccountUsage({ ...req, agent: 'codex' })).toEqual({ status: 'unavailable', error: 'no-credentials' });
    expect(fetch).not.toHaveBeenCalled();
    expect(await readProviderAccountUsage(req)).toMatchObject({ status: 'ready', snapshot: { kind: 'copilot-quota' } });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(COPILOT_USAGE_ENDPOINT, expect.objectContaining({
      headers: { Authorization: 'Bearer fixture-github-oauth', Accept: 'application/json' },
      redirect: 'error',
    }));
  });

  it('reads a GitHub Enterprise account from its own company domain', async () => {
    const enterprise = mkProvider({
      id: 'copilot-ghe-test',
      auth: { method: 'oauth', oauth: githubCopilotOAuth('acme.ghe.com') },
      routing: { pi: { upstream: 'https://copilot-api.acme.ghe.com', authStrategy: 'oauth-token' } },
    });
    setAccountUsageProviderReader(id => id === enterprise.id ? enterprise : undefined);
    const fetch = vi.fn(async () => jsonRes(personal));
    setAccountUsageFetch(fetch);
    expect(await readProviderAccountUsage({ providerId: enterprise.id, agent: 'pi' })).toMatchObject({
      status: 'ready', dashboardUrl: 'https://acme.ghe.com/settings/copilot',
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://api.acme.ghe.com/copilot_internal/user', expect.anything());
  });

  it('discards a late response after the OAuth login generation changes', async () => {
    let generation = 1;
    setCopilotUsageCredentialReader(() => ({ key: 'fixture-github-oauth', generation }));
    let complete!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>(resolve => { complete = resolve; }));
    setAccountUsageFetch(fetch);
    const pending = readProviderAccountUsage(req);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    generation++;
    complete(jsonRes(personal));
    expect(await pending).toEqual({ status: 'unavailable', error: 'updating' });
    setAccountUsageFetch(async () => jsonRes({ message: 'Unauthorized' }, 401));
    expect(await readProviderAccountUsage(req)).toMatchObject({ status: 'unavailable', error: 'auth' });
  });

  it.each([
    [{ 'retry-after': '120' }, now + 120_000],
    [{ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 180) }, now + 180_000],
  ] as const)('backs off from a GitHub 403 with throttling headers %j', async (headers, retryAt) => {
    const fetch = vi.fn(async () => jsonRes({}, 403, headers));
    setAccountUsageFetch(fetch);
    expect(await readProviderAccountUsage(req)).toMatchObject({ status: 'unavailable', error: 'rate-limited', retryAt });
    expect(await readProviderAccountUsage({ ...req, forceRefresh: true })).toMatchObject({ status: 'unavailable', error: 'throttled', retryAt });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('keeps a GitHub 403 without throttling headers as an auth error', async () => {
    setAccountUsageFetch(async () => jsonRes({}, 403));
    expect(await readProviderAccountUsage(req)).toMatchObject({ status: 'unavailable', error: 'auth' });
  });

  it('backs off after an upstream rate limit without inventing remaining quota', async () => {
    const fetch = vi.fn(async () => jsonRes({}, 429, { 'retry-after': '120' }));
    setAccountUsageFetch(fetch);
    expect(await readProviderAccountUsage(req)).toMatchObject({ status: 'unavailable', error: 'rate-limited', retryAt: now + 120_000 });
    expect(await readProviderAccountUsage({ ...req, forceRefresh: true })).toMatchObject({ status: 'unavailable', error: 'throttled', retryAt: now + 120_000 });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('peekMeteredProviderAccountUsage', () => {
  afterEach(() => resetProviderAccountUsageForTest());

  it('reads only the cache for the current owner and credential', async () => {
    const provider = mkProvider();
    let dataOwnerId = 'owner';
    let generation = 1;
    let key = 'fixture-key';
    const request = { providerId: provider.id, agent: 'codex' as const };
    setAccountUsageProviderReader(() => provider);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId, generation }));
    setAccountUsageKeyReader(() => key);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(jsonRes(DEEPSEEK_BALANCE));
    setAccountUsageFetch(fetcher);

    expect(peekMeteredProviderAccountUsage(request)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    await readProviderAccountUsage(request);
    expect(peekMeteredProviderAccountUsage(request)).toMatchObject({ balances: [{ currency: 'CNY', totalBalance: '194.06' }] });
    key = 'new-key';
    expect(peekMeteredProviderAccountUsage(request)).toBeNull();
    key = 'fixture-key';
    dataOwnerId = 'another-owner';
    expect(peekMeteredProviderAccountUsage(request)).toBeNull();
    dataOwnerId = 'owner';
    generation += 1;
    expect(peekMeteredProviderAccountUsage(request)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('treats an evicted credential identity as a miss even when its old balance is still cached', async () => {
    const provider = mkProvider();
    const request = { providerId: provider.id, agent: 'codex' as const };
    let key = 'initial-fixture-key';
    setAccountUsageProviderReader(() => provider);
    setAccountUsageKeyReader(() => key);
    const fetcher = vi.fn(async () => jsonRes(DEEPSEEK_BALANCE));
    setAccountUsageFetch(fetcher);
    await readProviderAccountUsage(request);

    for (let index = 0; index < 256; index += 1) {
      key = `rotation-fixture-${index}`;
      const pending = readProviderAccountUsage(request);
      key = 'initial-fixture-key';
      await expect(pending).resolves.toMatchObject({ status: 'unavailable', error: 'updating' });
    }

    expect(peekMeteredProviderAccountUsage(request)).toBeNull();
    const fetches = fetcher.mock.calls.length;
    await expect(readProviderAccountUsage(request)).resolves.toMatchObject({ status: 'ready' });
    expect(fetcher).toHaveBeenCalledTimes(fetches + 1);
    expect(peekMeteredProviderAccountUsage(request)).toMatchObject({ balances: [{ totalBalance: '194.06' }] });
  });
});
