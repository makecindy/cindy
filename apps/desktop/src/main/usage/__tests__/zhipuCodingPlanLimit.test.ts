import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { readZhipuCodingPlanAccountUsage } from '../../maker-host/provider-account-usage';
import { readZhipuLimitAfterError } from '../zhipuCodingPlanLimit';

const api = vi.hoisted(() => ({
  read: vi.fn<typeof readZhipuCodingPlanAccountUsage>(),
  provider: { id: 'plan', auth: { method: 'apiKey' }, routing: {
    'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic' },
  } },
  route: { upstream: 'https://open.bigmodel.cn/api/anthropic' },
}));

vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: [api.provider] }),
}));
vi.mock('../../maker-host/provider-route.js', () => ({
  sessionProviderRoutingForModel: () => api.route,
}));
vi.mock('../../maker-host/provider-account-usage.js', () => ({
  readZhipuCodingPlanAccountUsage: api.read,
}));

describe('Zhipu Coding Plan limit recovery', () => {
  beforeEach(() => {
    api.read.mockReset();
    api.route.upstream = 'https://open.bigmodel.cn/api/anthropic';
    api.provider.routing['claude-code'].upstream = api.route.upstream;
  });

  it('uses the latest reset among exhausted windows and requests after-limit freshness', async () => {
    const now = Date.now();
    api.read.mockResolvedValue({ status: 'ready', stale: false, snapshot: {
      kind: 'zhipu-coding-plan-quota', noPlan: false, level: null, fetchedAt: now,
      fiveHour: { usedPercent: 100, resetsAt: now + 60_000 },
      weekly: { usedPercent: 100, resetsAt: now + 120_000 },
    } });
    await expect(readZhipuLimitAfterError('session', 'claude-code', 'plan', 'glm-5.3-flash'))
      .resolves.toEqual({ limited: true, resetAtMs: now + 120_000 });
    expect(api.read).toHaveBeenCalledWith({ providerId: 'plan', agent: 'claude-code', forceRefresh: true }, 'after-limit');
  });

  it.each(['stale', 'missing', 'no-plan', 'other-origin'] as const)('fails closed for %s quota data', async kind => {
    const now = Date.now();
    if (kind === 'other-origin') {
      api.route.upstream = 'https://api.z.ai/api/anthropic';
      api.read.mockResolvedValue({ status: 'ready', stale: false, snapshot: {
        kind: 'zhipu-coding-plan-quota', noPlan: false, level: null, fetchedAt: now,
        fiveHour: { usedPercent: 100, resetsAt: now + 60_000 }, weekly: null,
      } });
    } else {
      api.read.mockResolvedValue({ status: 'ready', stale: kind === 'stale', snapshot: {
        kind: 'zhipu-coding-plan-quota', noPlan: kind === 'no-plan', level: null, fetchedAt: now,
        fiveHour: { usedPercent: 100, resetsAt: kind === 'missing' ? null : now + 60_000 }, weekly: null,
      } });
    }
    await expect(readZhipuLimitAfterError('session', 'claude-code', 'plan', 'glm-5.3-flash')).resolves.toBeUndefined();
    if (kind === 'other-origin') expect(api.read).not.toHaveBeenCalled();
  });
});
