import { describe, expect, it } from 'vitest';

import type { MenubarSourceInput } from '../../menubar/snapshot.js';
import { nextResetDeadlineMs, quotaResetReads } from '../resetDeadline.js';

// 测试价值
// - 生产入口与可观察结果：nextResetDeadlineMs 决定 QuotaOverviewService 去掉手动刷新按钮后，
//   在最近一次窗口重置到点时自动触发重算的精确时刻。
// - 规则依据：docs/design-rules/macos-menu-bar-quota.md「Routing tree」自动刷新规则：
//   只取未过期的本机/远端订阅窗口及周期额度重置时间，忽略已过期与已有独立定时器的分享来源。
// - 现有覆盖缺口：此前没有重置到点自动触发逻辑及单测。
// - 最小失败输入：混合未来窗口、已过期窗口、分享窗口与周期额度。
// - tier：unit（纯函数，无 I/O）。
describe('nextResetDeadlineMs', () => {
  const NOW = Date.UTC(2026, 11, 4, 0, 0, 0);

  it('picks the earliest future reset across subscriptions and period quotas, ignoring past and shared sources', () => {
    const sources: MenubarSourceInput[] = [
      {
        kind: 'subscription',
        id: 'anthropic',
        providerId: 'anthropic',
        family: 'claude',
        logoSvg: '',
        brand: 'Claude',
        account: null,
        plan: null,
        windows: [
          { kind: 'session', usedPercent: 100, resetsAtMs: NOW - 5_000, windowMinutes: 300 },
          { kind: 'week', usedPercent: 80, resetsAtMs: NOW + 120_000, windowMinutes: 10_080 },
        ],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW,
      },
      {
        kind: 'subscription',
        id: 'share:s1',
        providerId: 'anthropic',
        family: 'shared',
        logoSvg: '',
        brand: 'Claude',
        shared: { label: 'Magi', note: '' },
        account: null,
        plan: null,
        windows: [{ kind: 'week', usedPercent: 50, resetsAtMs: NOW + 10_000, windowMinutes: 10_080 }],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW,
      },
      {
        kind: 'balance',
        id: 'cindy',
        logoSvg: '',
        available: 50,
        fullAmount: 100,
        burnPerDay: null,
        observedAtMs: NOW,
        currency: 'CNY',
        quota: { resetsAtMs: NOW + 60_000, todaySpend: 10 },
      },
    ];
    expect(nextResetDeadlineMs(sources, NOW)).toBe(NOW + 60_000);
    const local = sources[0];
    if (local.kind !== 'subscription') throw new Error('Expected a subscription fixture');
    const remote: MenubarSourceInput = {
      ...local, id: 'peer-claude', device: { id: 'peer', name: 'Peer' },
      windows: [{ ...local.windows[0], resetsAtMs: NOW + 70_000 }],
    };
    expect(quotaResetReads([...sources, remote], NOW + 60_000, NOW + 70_000)).toEqual({
      providers: new Set(), remote: true, periodQuota: true,
    });
    expect(quotaResetReads([...sources, remote], NOW + 120_000, NOW + 121_500)).toEqual({
      providers: new Set(['anthropic']), remote: false, periodQuota: false,
    });
    const stepPlan: MenubarSourceInput = {
      ...local, id: 'step-plan', providerId: 'step-plan', family: 'stepfun-plan',
      windows: [{ kind: 'custom', usedPercent: 10, resetsAtMs: null, expiresAtMs: NOW + 30_000, windowMinutes: 0 }],
    };
    expect(nextResetDeadlineMs([...sources, stepPlan], NOW)).toBe(NOW + 30_000);
    expect(nextResetDeadlineMs([...sources, stepPlan], NOW + 30_000)).toBe(NOW + 60_000);
    expect(quotaResetReads([stepPlan], NOW + 30_000, NOW + 31_500)).toEqual({
      providers: new Set(), remote: false, periodQuota: false,
    });
  });

  it('returns null when every reset time is already in the past or absent', () => {
    const sources: MenubarSourceInput[] = [
      {
        kind: 'subscription',
        id: 'openai',
        providerId: 'openai',
        family: 'codex',
        logoSvg: '',
        brand: 'Codex',
        account: null,
        plan: null,
        windows: [{ kind: 'week', usedPercent: 10, resetsAtMs: NOW - 1_000, windowMinutes: 10_080 }],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW,
      },
    ];
    expect(nextResetDeadlineMs(sources, NOW)).toBeNull();
  });
});
