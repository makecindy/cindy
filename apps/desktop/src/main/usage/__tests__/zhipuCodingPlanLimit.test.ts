import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { readZhipuCodingPlanAccountUsage } from '../../maker-host/provider-account-usage';
import { readZhipuLimitAfterError } from '../zhipuCodingPlanLimit';

const api = vi.hoisted(() => ({
  read: vi.fn<typeof readZhipuCodingPlanAccountUsage>(),
  base: { upstream: 'https://open.bigmodel.cn/api/anthropic' },
  route: { upstream: 'https://open.bigmodel.cn/api/anthropic' },
}));

vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: [{ id: 'plan', auth: { method: 'apiKey' }, routing: { 'claude-code': api.base } }] }),
}));
vi.mock('../../maker-host/provider-route.js', () => ({ sessionProviderRoutingForModel: () => api.route }));
vi.mock('../../maker-host/provider-account-usage.js', () => ({ readZhipuCodingPlanAccountUsage: api.read }));

describe('Zhipu Coding Plan quota after a usage error', () => {
  const read = () => readZhipuLimitAfterError('s1', 'claude-code', 'plan', 'glm-5.3-flash');

  beforeEach(() => {
    api.read.mockReset();
    api.base.upstream = api.route.upstream = 'https://open.bigmodel.cn/api/anthropic';
  });

  it.each([
    ['five hours', 100, 80, 1],
    ['weekly', 42, 100, 2],
    ['both', 100, 100, 2],
    ['neither', 99, 70, 0],
  ] as const)('checks the latest exhausted window: %s', async (_, short, week, last) => {
    const now = Date.now();
    api.read.mockResolvedValue({ status: 'ready', stale: false, snapshot: {
      kind: 'zhipu-coding-plan-quota', noPlan: false, level: null, fetchedAt: now,
      fiveHour: { usedPercent: short, resetsAt: now + 60_000 },
      weekly: { usedPercent: week, resetsAt: now + 120_000 },
    } });
    expect(await read()).toEqual({ limited: last > 0, resetAtMs: last ? now + last * 60_000 : null });
    expect(api.read).toHaveBeenCalledWith({ providerId: 'plan', agent: 'claude-code', forceRefresh: true });
  });

  it.each(['missing', 'past', 'stale', 'no-plan'] as const)('does not schedule from a %s reset', async kind => {
    const now = Date.now();
    api.read.mockResolvedValue({ status: 'ready', stale: kind === 'stale', snapshot: {
      kind: 'zhipu-coding-plan-quota', noPlan: kind === 'no-plan', level: null, fetchedAt: now,
      fiveHour: { usedPercent: 100, resetsAt: kind === 'missing' ? null : kind === 'past' ? now - 1 : now + 60_000 },
      weekly: kind === 'missing' ? { usedPercent: 100, resetsAt: now + 120_000 } : null,
    } });
    expect((await read())?.resetAtMs ?? null).toBeNull();
  });

  it('never borrows a quota from another origin or a pay-as-you-go route', async () => {
    api.route.upstream = 'https://api.z.ai/api/anthropic';
    expect(await read()).toBeNull();
    api.base.upstream = api.route.upstream = 'https://open.bigmodel.cn/api/paas/v4';
    expect(await read()).toBeUndefined();
    expect(api.read).not.toHaveBeenCalled();
  });
});
