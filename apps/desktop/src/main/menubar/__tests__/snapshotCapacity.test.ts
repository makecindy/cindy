import { describe, expect, it } from 'vitest';
import {
  CAPACITY_FIVE_HOUR_POOL_KEY,
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
  capacityShortPoolKey,
  type SubscriptionCapacityEstimate,
} from '@cindy/maker-shared/subscription-capacity';
import { DEFAULT_MENUBAR_SETTINGS } from '../../../shared/menubarQuota.js';
import {
  buildMenubarView,
  type MenubarBuildInput,
  type MenubarSubscriptionInput,
} from '../snapshot.js';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const RESET_WEEK = NOW + 4 * 86_400_000;
const RESET_5H = NOW + 3 * 3_600_000;

const t: MenubarBuildInput['t'] = (key, vars) => {
  if (!vars) return key;
  return `${key}(${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(',')})`;
};

function makeInput(sources: MenubarSubscriptionInput[], moneySymbol = '$'): MenubarBuildInput {
  return {
    nowMs: NOW,
    locale: 'en-US',
    moneySymbol,
    settings: DEFAULT_MENUBAR_SETTINGS,
    sources,
    tasks: [],
    usage: {
      days: ['2026-12-02'],
      scopes: {
        local: { daily: [{ money: [0, 0, 0], paid: 0, tokens: [0, 0, 0] }], models: { '7': [], '30': [], '90': [] }, devices: [{ name: 'Mac', isSelf: true, syncedAtMs: null }] },
        all: { daily: [{ money: [0, 0, 0], paid: 0, tokens: [0, 0, 0] }], models: { '7': [], '30': [], '90': [] }, devices: [{ name: 'Mac', isSelf: true, syncedAtMs: null }] },
      },
    },
    updatedAtMs: NOW,
    harnessLogos: { 'claude-code': '<svg/>', codex: '<svg/>', pi: '<svg/>', acp: '<svg/>' },
    uiStrings: { listPlans: 'Plans', plansNote: 'Local note' },
    t,
  };
}

function readyEstimate(overrides: Partial<SubscriptionCapacityEstimate> = {}): SubscriptionCapacityEstimate {
  return {
    poolKey: CAPACITY_WEEKLY_POOL_KEY,
    windowMinutes: 10_080,
    status: 'ready',
    fullUsd: 220,
    fullTokens: 42_000_000,
    remainingUsd: 110,
    remainingTokens: 21_000_000,
    remainingPercent: 50,
    currentWindowUsd: 110,
    currentWindowTokens: 21_000_000,
    cacheReadRatio: 0.82,
    sampleCount: 5,
    observedDeltaPercent: 32,
    requiredDeltaPercent: 10,
    updatedAtMs: NOW,
    ...overrides,
  };
}

function warmingEstimate(overrides: Partial<SubscriptionCapacityEstimate> = {}): SubscriptionCapacityEstimate {
  return {
    poolKey: CAPACITY_WEEKLY_POOL_KEY,
    windowMinutes: 10_080,
    status: 'warming',
    fullUsd: null,
    fullTokens: null,
    remainingUsd: null,
    remainingTokens: null,
    remainingPercent: 90,
    currentWindowUsd: 4,
    currentWindowTokens: 800_000,
    cacheReadRatio: null,
    sampleCount: 1,
    observedDeltaPercent: 4,
    requiredDeltaPercent: 10,
    updatedAtMs: NOW,
    ...overrides,
  };
}

describe('menubar snapshot capacity presentation', () => {
  it.each([false, true])('pairs a named plugin cycle only with its own short window (independent: %s)', (independent) => {
    const plugin: MenubarSubscriptionInput = {
      kind: 'subscription', id: 'engine', providerId: 'engine', family: 'plugin', brand: 'Engine', logoSvg: '',
      account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: NOW,
      windows: [
        { kind: 'week', label: 'Gemini Models · Weekly', models: ['gemini'], usedPercent: 20, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
        { kind: 'session', label: independent ? 'Gemini Models · 5h' : '5h', ...(independent ? { models: ['other'] } : {}), usedPercent: 100, resetsAtMs: RESET_5H, windowMinutes: 300 },
      ],
      capacity: [
        readyEstimate({ fullTokens: 1_000_000_000 }),
        readyEstimate({ poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullTokens: 100_000_000 }),
      ],
    };
    const other: MenubarSubscriptionInput = {
      ...plugin,
      id: 'other',
      providerId: 'other',
      windows: [
        { kind: 'week', label: 'Gemini Models · Weekly', models: ['gemini'], usedPercent: 20, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
        { kind: 'session', label: independent ? 'Gemini Models · 5h' : '5h', ...(independent ? { models: ['other'] } : {}), usedPercent: 20, resetsAtMs: RESET_5H, windowMinutes: 300 },
      ],
    };
    const view = buildMenubarView({ ...makeInput([plugin, other]), routes: [{
      kind: 'merged', id: 'team', name: 'Team', members: [plugin, other].map(({ providerId, brand }) => ({
        providerId, name: brand, logoSvg: '',
      })),
    }] });
    expect(view.routing?.nodes['m:team']?.cell.value).toBe(independent ? '40' : '80');
    if (!independent) expect(view.sources.find((cell) => cell.id === plugin.id)).toMatchObject({ value: '0', cycleFill: 0.8 });
    const recovery = view.details.engine?.facts.find((fact) => fact.label === 'fact.nextRecovery');
    expect(recovery?.value).toBe(independent ? 'fact.nextRecoveryRefill(percent=80)' : 'fact.nextRecoveryUnlock(percent=80)');
    expect(recovery?.sub).toContain(independent ? 'fact.nextRecoverySubPlain' : 'tokens=100M');
  });

  it('keeps generic Codex calibration off the Spark row of a custom route', () => {
    const generic = { id: 'gpt-5.3-codex', name: 'Codex' };
    const spark = { id: 'gpt-5.3-codex-spark', name: 'Spark' };
    const window = { kind: 'week', usedPercent: 0, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 } as const;
    const account: MenubarSubscriptionInput = {
      kind: 'subscription', id: 'openai', providerId: 'openai', family: 'codex', brand: 'Codex', logoSvg: '',
      account: null, plan: 'Plus', credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: NOW,
      windows: [window],
      codexBuckets: { codex: { limitName: 'Codex' }, codex_bengalfox: {
        limitName: 'GPT-5.3-Codex-Spark', windows: [{ ...window, usedPercent: 100 }],
      } },
      capacity: [readyEstimate({ fullUsd: 900 })],
    };
    const view = buildMenubarView({ ...makeInput([account]), routes: [{
      kind: 'custom', id: 'daily', name: 'Daily', sources: [generic, spark].map((model) => ({
        model, name: model.name, logoSvg: '', members: [{ providerId: account.providerId, name: 'Codex', logoSvg: '', models: [model] }],
      })),
    }] });
    expect(view.routing?.nodes['r:daily']?.cell.value).toBe('96');
  });

  it.each([false, true])('uses the invited bucket for an account also listed on its own (reversed: %s)', (reversed) => {
    const claude = { id: 'claude', name: 'Claude' };
    const plugin: MenubarSubscriptionInput = {
      kind: 'subscription', id: 'engine', providerId: 'engine', family: 'plugin', brand: 'Engine', logoSvg: '',
      label: 'Same name', accountKeys: ['verified-engine'], account: null, plan: null,
      credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: NOW,
      windows: [
        { kind: 'week', label: 'Claude · Weekly', models: ['claude'], usedPercent: 20, resetsAtMs: NOW + 21_600_000, windowMinutes: 10_080 },
        { kind: 'week', label: 'Gemini · Weekly', models: ['gemini'], usedPercent: 80, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
      ],
      capacity: [readyEstimate({ poolKey: capacityGroupPoolKey('Claude'), fullUsd: 100 }), readyEstimate({ poolKey: capacityGroupPoolKey('Gemini'), fullUsd: 900 })],
    };
    const other: MenubarSubscriptionInput = {
      ...plugin, id: 'other', providerId: 'other', family: 'claude', accountKeys: ['verified-other'],
      windows: [{ kind: 'week', usedPercent: 30, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 }],
      capacity: [readyEstimate({ fullUsd: 900 })],
    };
    const view = buildMenubarView({ ...makeInput(reversed ? [other, plugin] : [plugin, other]), routes: [{
      kind: 'merged', id: 'team', name: 'Team', members: [
        { providerId: 'engine', name: 'Engine', logoSvg: '', models: [claude], partial: true },
        { providerId: 'other', name: 'Other', logoSvg: '' },
      ],
    }] });
    const scope = view.routing?.scopes[0];
    expect(scope?.expiringItems?.map((item) => item.detailId)).toEqual(['engine']);
    expect(scope?.headlineExpiringPercent).toBe(8);
    expect(view.routing?.nodes['m:team']?.headlineExpiringPercent).toBe(8);
  });

  it('counts in the pie exactly the quota the use-freely list shows', () => {
    const claude = { id: 'claude', name: 'Claude' };
    const gemini = { id: 'gemini', name: 'Gemini' };
    const engine: MenubarSubscriptionInput = {
      kind: 'subscription', id: 'engine', providerId: 'engine', family: 'plugin', brand: 'Engine', logoSvg: '',
      accountKeys: ['verified-engine'], account: null, plan: null,
      credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: NOW,
      windows: [
        { kind: 'week', label: 'Claude · Weekly', models: ['claude'], usedPercent: 20, resetsAtMs: NOW + 6 * 3_600_000, windowMinutes: 10_080 },
        { kind: 'session', label: 'Claude · 5h', models: ['claude'], usedPercent: 5, resetsAtMs: RESET_5H, windowMinutes: 300 },
        { kind: 'week', label: 'Gemini · Weekly', models: ['gemini'], usedPercent: 40, resetsAtMs: NOW + 10 * 3_600_000, windowMinutes: 10_080 },
      ],
      capacity: [readyEstimate({ poolKey: capacityGroupPoolKey('Claude'), fullUsd: 100 }), readyEstimate({ poolKey: capacityGroupPoolKey('Gemini'), fullUsd: 300 })],
    };
    const other: MenubarSubscriptionInput = {
      ...engine, id: 'other', providerId: 'other', family: 'claude', accountKeys: ['verified-other'],
      windows: [{ kind: 'week', usedPercent: 30, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 }],
      capacity: [readyEstimate({ fullUsd: 600 })],
    };
    const view = buildMenubarView({ ...makeInput([engine, other]), routes: [{
      kind: 'custom', id: 'daily', name: 'Daily', sources: [
        { model: claude, name: 'Claude', logoSvg: '', members: [{ providerId: 'engine', name: 'Engine', logoSvg: '', models: [claude] }] },
        { model: gemini, name: 'Gemini', logoSvg: '', members: [
          { providerId: 'engine', name: 'Engine', logoSvg: '', models: [gemini] },
          { providerId: 'other', name: 'Other', logoSvg: '' },
        ] },
      ],
    }] });
    const invitation = {
      headlineExpiringPercent: 8,
      headlineExpiringBadge: 'routing.expiringBadge(count=1,n=1)',
      expiringItems: [{ detailId: 'engine', detailGroupId: 'claude', resetsAtMs: NOW + 6 * 3_600_000 }],
    };
    expect(view.routing?.nodes['r:daily']).toMatchObject({ ...invitation, cell: { expiringPercent: 8 } });
    expect(view.routing?.scopes.find((scope) => scope.id === 'routes')).toMatchObject(invitation);
    expect(view.details.engine?.groups?.map((group) => [group.id, group.expiringPercent])).toEqual([['claude', 80], ['gemini', 60]]);
  });

  it.each(['a model row', 'the whole account'])('reads the one estimate of an account whose windows name one group (%s)', (shape) => {
    const claude = { id: 'claude', name: 'Claude' };
    const engine: MenubarSubscriptionInput = {
      kind: 'subscription', id: 'engine', providerId: 'engine', family: 'plugin', brand: 'Engine', logoSvg: '',
      account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: NOW,
      windows: [
        { kind: 'week', label: 'Claude · Weekly', models: ['claude'], usedPercent: 80, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
        { kind: 'session', label: 'Claude · 5h', models: ['claude'], usedPercent: 10, resetsAtMs: RESET_5H, windowMinutes: 300 },
      ],
      capacity: [readyEstimate({ fullUsd: 400 })],
    };
    const other: MenubarSubscriptionInput = {
      ...engine, id: 'other', providerId: 'other', family: 'claude',
      windows: [{ kind: 'week', usedPercent: 0, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 }],
      capacity: [readyEstimate({ fullUsd: 100 })],
    };
    const view = buildMenubarView({ ...makeInput([engine, other]), routes: [shape === 'a model row' ? {
      kind: 'custom', id: 'daily', name: 'Daily', sources: [{
        model: claude, name: 'Claude', logoSvg: '', members: [
          { providerId: 'engine', name: 'Engine', logoSvg: '', models: [claude] },
          { providerId: 'other', name: 'Other', logoSvg: '' },
        ],
      }],
    } : {
      kind: 'merged', id: 'daily', name: 'Daily', members: [
        { providerId: 'engine', name: 'Engine', logoSvg: '' },
        { providerId: 'other', name: 'Other', logoSvg: '' },
      ],
    }] });
    expect(view.routing?.nodes[shape === 'a model row' ? 'r:daily' : 'm:daily']?.cell.value).toBe('36');
  });

  it('weights a routed model with its capacity group instead of the first calibrated group', () => {
    const plugin: MenubarSubscriptionInput = {
      kind: 'subscription', id: 'engine', providerId: 'engine', family: 'plugin', brand: 'Engine', logoSvg: '',
      account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: NOW,
      windows: [
        { kind: 'week', label: 'Claude · Weekly', models: ['claude'], usedPercent: 10, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
        { kind: 'week', label: 'Gemini · Weekly', models: ['gemini'], usedPercent: 80, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
      ],
      capacity: [readyEstimate({ poolKey: capacityGroupPoolKey('Claude'), fullUsd: 100 }), readyEstimate({ poolKey: capacityGroupPoolKey('Gemini'), fullUsd: 400 })],
    };
    const other: MenubarSubscriptionInput = {
      ...plugin, id: 'other', providerId: 'other', family: 'claude',
      windows: [{ kind: 'week', usedPercent: 0, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 }],
      capacity: [readyEstimate({ fullUsd: 100 })],
    };
    const gemini = { id: 'gemini', name: 'Gemini' };
    const view = buildMenubarView({ ...makeInput([plugin, other]), routes: [{
      kind: 'custom', id: 'daily', name: 'Daily', sources: [{
        model: gemini, name: 'Gemini', logoSvg: '', members: [
          { providerId: 'engine', name: 'Engine', logoSvg: '', models: [gemini] },
          { providerId: 'other', name: 'Other', logoSvg: '' },
        ],
      }],
    }] });
    expect(view.routing?.nodes['r:daily']?.cell.value).toBe('36');
  });

  it('adds weekly capacity FactCard with provenance detail on single-pool subscription detail', () => {
    const claude: MenubarSubscriptionInput = {
      kind: 'subscription',
      id: 'anthropic',
      providerId: 'anthropic',
      family: 'claude',
      logoSvg: '<svg/>',
      brand: 'Claude',
      account: null,
      plan: 'Max',
      windows: [
        { kind: 'session', usedPercent: 20, resetsAtMs: RESET_5H, windowMinutes: 300 },
        { kind: 'week', usedPercent: 50, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
      ],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW,
      capacity: [readyEstimate()],
    };

    const view = buildMenubarView(makeInput([claude]));
    const capacityFact = view.details.anthropic!.facts.find((f) => f.label === 'fact.weeklyCapacity');
    expect(capacityFact).toBeDefined();
    expect(capacityFact?.value).toBe('~$220');
    expect(capacityFact?.sub).toContain('~$110');
    expect(capacityFact?.sub).toContain('42M');
    expect(capacityFact?.detail).toContain('samples=5');
    expect(capacityFact?.detail).toContain('cache=82');
  });

  it('attaches independent per-pool capacity FactCards on grouped plugin detail (Antigravity)', () => {
    const agy: MenubarSubscriptionInput = {
      kind: 'subscription',
      id: 'acp-plugin:agy:antigravity',
      providerId: 'acp-plugin:agy:antigravity',
      family: 'plugin',
      logoSvg: '<svg/>',
      brand: 'Antigravity',
      account: null,
      plan: 'Pro',
      windows: [
        { kind: 'session', label: 'Gemini Models · 5h', displayLabel: 'Gemini Models · 5h', usedPercent: 100, resetsAtMs: RESET_5H, windowMinutes: 300 },
        { kind: 'week', label: 'Gemini Models · Weekly', displayLabel: 'Gemini Models · Weekly', usedPercent: 10, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
        { kind: 'session', label: 'Claude and GPT Models · 5h', displayLabel: 'Claude and GPT Models · 5h', usedPercent: 40, resetsAtMs: RESET_5H, windowMinutes: 300 },
        { kind: 'week', label: 'Claude and GPT Models · Weekly', displayLabel: 'Claude and GPT Models · Weekly', usedPercent: 60, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
      ],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW,
      capacity: [
        readyEstimate({ poolKey: capacityShortPoolKey(capacityGroupPoolKey('Claude & GPT')), windowMinutes: 300, fullTokens: 500_000_000 }),
        readyEstimate({ poolKey: capacityShortPoolKey(capacityGroupPoolKey('Gemini')), windowMinutes: 300, fullTokens: 40_000_000 }),
        readyEstimate({
          poolKey: capacityGroupPoolKey('Gemini'),
          poolLabel: 'Gemini',
          fullUsd: 140,
          remainingUsd: 126,
          remainingPercent: 90,
          fullTokens: 65_000_000,
        }),
        warmingEstimate({
          poolKey: capacityGroupPoolKey('Claude & GPT'),
          poolLabel: 'Claude & GPT',
          remainingPercent: 40,
          observedDeltaPercent: 6,
        }),
      ],
    };

    const view = buildMenubarView(makeInput([agy]));
    const detail = view.details['acp-plugin:agy:antigravity']!;
    expect(detail.groups).toHaveLength(2);
    const geminiGroup = detail.groups!.find((g) => g.label === 'Gemini')!;
    const claudeGptGroup = detail.groups!.find((g) => g.label === 'Claude & GPT')!;
    expect(geminiGroup.facts.find((f) => f.label === 'fact.weeklyCapacity')?.value).toBe('~$140');
    expect(geminiGroup.facts.find((f) => f.label === 'fact.nextRecovery')).toMatchObject({
      value: 'fact.nextRecoveryUnlock(percent=90)',
      sub: expect.stringContaining('tokens=40M'),
    });
    const warmingFact = claudeGptGroup.facts.find((f) => f.label === 'fact.weeklyCapacity');
    expect(warmingFact?.value).toBe('fact.estimating');
    expect(warmingFact?.sub).toContain('current=6');
  });

  it('populates usage.plans ranked by full capacity, expands multi-pool accounts, and excludes remote/shared accounts', () => {
    const sources: MenubarSubscriptionInput[] = [
      {
        kind: 'subscription',
        id: 'openai',
        providerId: 'openai',
        family: 'codex',
        logoSvg: '<svg/>',
        brand: 'Codex',
        account: 'dash@example.com',
        plan: 'Plus',
        windows: [{ kind: 'week', usedPercent: 25, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 }],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW,
        capacity: [readyEstimate({ fullUsd: 120, remainingUsd: 90, remainingPercent: 75 })],
      },
      {
        kind: 'subscription',
        id: 'anthropic',
        providerId: 'anthropic',
        family: 'claude',
        logoSvg: '<svg/>',
        brand: 'Claude',
        account: 'dash@example.com',
        plan: 'Max',
        windows: [{ kind: 'week', usedPercent: 50, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 }],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW,
        capacity: [readyEstimate({ fullUsd: 260, remainingUsd: 130, remainingPercent: 50 })],
      },
      {
        kind: 'subscription',
        id: 'xai',
        providerId: 'xai',
        family: 'grok',
        logoSvg: '<svg/>',
        brand: 'Grok',
        account: null,
        plan: 'SuperGrok',
        windows: [{ kind: 'week', usedPercent: 10, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 }],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW,
        capacity: [warmingEstimate()],
      },
      {
        kind: 'subscription',
        id: 'remote-claude',
        providerId: 'anthropic',
        family: 'claude',
        logoSvg: '<svg/>',
        brand: 'Claude',
        account: null,
        plan: 'Max',
        windows: [{ kind: 'week', usedPercent: 10, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 }],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW,
        device: { id: 'dev-2', name: 'M5 Pro' },
        capacity: [readyEstimate({ fullUsd: 999 })],
      },
    ];

    const view = buildMenubarView(makeInput(sources));
    const plans = view.usage.plans ?? [];
    expect(plans.map((p) => p.sourceId)).toEqual(['anthropic', 'openai', 'xai']);
    expect(plans.map((p) => p.name)).toEqual(['Claude', 'Codex', 'Grok']);
    expect(plans[0]!.valueLabel).toBe('~$260');
    expect(plans[1]!.valueLabel).toBe('~$120');
    expect(plans[2]!.ready).toBe(false);
    expect(plans[2]!.valueLabel).toBe('fact.estimating');
  });

  it.each([false, true])('shows the weekly waterline and calibrated short-window unlock tokens (5h calibrated: %s)', (calibrated) => {
    const throttled: MenubarSubscriptionInput = {
      kind: 'subscription',
      id: 'anthropic',
      providerId: 'anthropic',
      family: 'claude',
      logoSvg: '<svg/>',
      brand: 'Claude',
      account: 'dash@example.com',
      plan: 'Max',
      windows: [
        { kind: 'session', usedPercent: 100, resetsAtMs: RESET_5H, windowMinutes: 300 },
        { kind: 'week', usedPercent: 30, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
      ],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW,
      capacity: [
        readyEstimate({ fullUsd: 1000, remainingUsd: 700, remainingPercent: 70, fullTokens: 2_000_000_000 }),
        ...(calibrated ? [readyEstimate({ poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullTokens: 100_000_000 })] : []),
      ],
    };

    const view = buildMenubarView(makeInput([throttled]));
    expect(view.sources[0]).toMatchObject({ fill: 0, cycleFill: 0.7, value: '0' });
    const recovery = view.details.anthropic!.facts.find((fact) => fact.label === 'fact.nextRecovery');
    expect(recovery).toBeDefined();
    expect(recovery!.value).toContain('percent=70');
    expect(recovery!.sub).toContain(calibrated ? 'tokens=100M' : 'fact.nextRecoverySubPlain');

    const healthy = {
      ...throttled,
      windows: [
        { kind: 'session' as const, usedPercent: 90, resetsAtMs: RESET_5H, windowMinutes: 300 },
        { kind: 'week' as const, usedPercent: 30, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
      ],
    };
    const healthyView = buildMenubarView(makeInput([healthy]));
    expect(healthyView.sources[0]).toMatchObject({ fill: 0.7, value: '70' });
    expect(healthyView.sources[0]?.cycleFill).toBeUndefined();
    expect(healthyView.details.anthropic!.facts.some((fact) => fact.label === 'fact.nextRecovery')).toBe(false);
  });

  it('shows a plan measured on unpriced models in tokens, and keeps per-model limits out of the next-recovery fact', () => {
    const base = {
      kind: 'subscription' as const,
      logoSvg: '<svg/>',
      account: null,
      plan: 'Pro',
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW,
    };
    const tokenOnly: MenubarSubscriptionInput = {
      ...base,
      id: 'glm',
      providerId: 'zhipu',
      family: 'zhipu',
      brand: 'GLM',
      windows: [{ kind: 'week', usedPercent: 50, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 }],
      capacity: [readyEstimate({ fullUsd: null, remainingUsd: null, currentWindowUsd: 0 })],
    };
    const scoped: MenubarSubscriptionInput = {
      ...base,
      id: 'anthropic',
      providerId: 'anthropic',
      family: 'claude',
      brand: 'Claude',
      windows: [
        { kind: 'session', usedPercent: 10, resetsAtMs: RESET_5H, windowMinutes: 300 },
        { kind: 'week', usedPercent: 20, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
        { kind: 'scoped', label: 'Fable', usedPercent: 100, resetsAtMs: NOW + 3_600_000, windowMinutes: 10_080 },
      ],
    };

    const view = buildMenubarView(makeInput([tokenOnly, scoped]));
    expect(view.details.glm!.facts.find((fact) => fact.label === 'fact.weeklyCapacity')).toMatchObject({
      value: 'fact.capacityTokensOnly(tokens=42M)',
      sub: 'fact.capacityLocalOnly',
    });
    expect(view.usage.plans).toMatchObject([
      { sourceId: 'glm', ready: true, fullValue: 0, valueLabel: 'fact.capacityTokensOnly(tokens=42M)', meta: '50%' },
    ]);
    expect(view.details.anthropic!.facts.some((fact) => fact.label === 'fact.nextRecovery')).toBe(false);
  });

  it('keeps menubar detail values, recovery facts, and model-scoped routes consistent on per-model Antigravity windows', () => {
    const pro = { id: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro' };
    const agy: MenubarSubscriptionInput = {
      kind: 'subscription',
      id: 'acp-plugin:agy:1',
      providerId: 'acp-plugin:agy',
      family: 'plugin',
      brand: 'Google Gemini',
      account: 'a@example.com',
      plan: 'Google AI Pro',
      logoSvg: '',
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW,
      windows: [
        { kind: 'session', label: 'Gemini Models · 5h', models: ['gemini-3.1-pro-high'], usedPercent: 100, resetsAtMs: RESET_5H, windowMinutes: 300 },
        { kind: 'session', label: 'Gemini Models · 5h', models: ['gemini-3-flash'], usedPercent: 0, resetsAtMs: RESET_5H, windowMinutes: 300 },
        { kind: 'week', label: 'Gemini Models · weekly', models: ['gemini-3.1-pro-high', 'gemini-3-flash'], usedPercent: 92, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
        { kind: 'week', label: 'Claude and GPT models · weekly', models: ['claude-opus-4-6-thinking'], usedPercent: 100, resetsAtMs: RESET_WEEK, windowMinutes: 10_080 },
      ],
    };

    const view = buildMenubarView({
      ...makeInput([agy]),
      routes: [{
        kind: 'custom',
        id: 'pro-route',
        name: 'Pro Route',
        sources: [{
          model: pro,
          name: 'Google Gemini',
          logoSvg: '',
          members: [{ providerId: agy.providerId, name: 'Google Gemini', logoSvg: '', models: [pro] }],
        }],
      }],
    });
    expect(view.routing?.nodes['r:pro-route']?.cell).toMatchObject({ value: '0', cycleFill: 0.08 });
    const geminiGroup = view.details['acp-plugin:agy:1']?.groups?.find((group) => group.label === 'Gemini');
    expect(geminiGroup?.bigValue).toBe('0');
    expect(geminiGroup?.facts.find((fact) => fact.label === 'fact.nextRecovery')?.value).toBe('fact.nextRecoveryUnlock(percent=8)');
  });
});
