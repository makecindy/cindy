import { describe, expect, it } from 'vitest';

import type { MenubarSourceInput } from '../../menubar/snapshot.js';
import { nextResetDeadlineMs, quotaResetReads } from '../resetDeadline.js';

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

  it('refreshes windowless quota at reset and rebuilds at balance expiry', () => {
    const copilot: MenubarSourceInput = {
      kind: 'subscription', id: 'copilot', providerId: 'copilot', family: 'copilot', logoSvg: '', brand: 'Copilot',
      account: null, plan: null, windows: [], credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: NOW,
      quotaFacts: { unlimited: true, unlimitedResetsAtMs: NOW + 30_000 },
    };
    const plan: MenubarSourceInput = {
      ...copilot, id: 'plan', providerId: 'plan', family: 'stepfun-plan', quotaFacts: { balances: [
        { currency: 'credits', remaining: 25, total: 50, resetsAt: NOW + 60_000, expiresAt: NOW + 10_000 },
        { currency: 'credits', remaining: 0, total: 10, resetsAt: NOW + 40_000 },
      ] },
    };
    const sources = [copilot, plan];
    expect(nextResetDeadlineMs(sources, NOW)).toBe(NOW + 10_000);
    expect(quotaResetReads(sources, NOW + 10_000, NOW + 10_000).providers).toEqual(new Set());
    expect(nextResetDeadlineMs(sources, NOW + 10_000)).toBe(NOW + 30_000);
    expect(quotaResetReads(sources, NOW + 30_000, NOW + 30_000).providers).toEqual(new Set(['copilot']));
    expect(nextResetDeadlineMs(sources, NOW + 30_000)).toBe(NOW + 40_000);
    expect(quotaResetReads(sources, NOW + 40_000, NOW + 40_000).providers).toEqual(new Set(['plan']));
  });
});
