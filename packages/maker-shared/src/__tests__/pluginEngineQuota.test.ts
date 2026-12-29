import { describe, expect, it } from 'vitest';

import {
  effectivePluginWindowMinutes,
  formatPluginQuotaPercent,
  matchPluginEngineQuotaPool,
  orderPluginUsageCardWindows,
  parsePluginQuotaWindowLabel,
  pickActivePluginEngineQuotaPool,
  pickPluginEngineQuotaPools,
  pickPluginEngineWeeklyQuota,
  pickPluginModelPickerWindow,
  selectPluginWindowsForModel,
  type PluginQuotaSnapshot,
  type PluginQuotaWindow,
} from '../pluginEngineQuota';

const NOW = Date.UTC(2026, 10, 27, 2, 0, 0);
const FIVE_HOURS_LATER = NOW + 4 * 3_600_000 + 18 * 60_000;
const SEVEN_DAYS_LATER = NOW + 6 * 86_400_000 + 23 * 3_600_000;

const ANTIGRAVITY_WINDOWS: PluginQuotaWindow[] = [
  {
    label: 'Gemini Models · weekly',
    remainingPercent: 94.92,
    resetsAt: SEVEN_DAYS_LATER,
    windowMinutes: 10080,
  },
  {
    label: 'Gemini Models · 5h',
    remainingPercent: 79.69,
    resetsAt: FIVE_HOURS_LATER,
    windowMinutes: 300,
  },
  {
    label: 'Claude and GPT models · weekly',
    remainingPercent: 91.87,
    resetsAt: SEVEN_DAYS_LATER + 17 * 60_000,
    windowMinutes: 10080,
  },
  {
    label: 'Claude and GPT models · 5h',
    remainingPercent: 83.73,
    resetsAt: FIVE_HOURS_LATER + 17 * 60_000,
    windowMinutes: 300,
  },
];

describe('pluginEngineQuota', () => {
  it('parses group prefixes and period durations without hardcoding plugin names', () => {
    expect(parsePluginQuotaWindowLabel('Gemini Models · 5h')).toEqual({
      groupName: 'Gemini Models',
      periodText: '5h',
      inferredMinutes: 300,
    });
    expect(parsePluginQuotaWindowLabel('Claude and GPT models · weekly')).toEqual({
      groupName: 'Claude and GPT models',
      periodText: 'weekly',
      inferredMinutes: 10080,
    });
    expect(parsePluginQuotaWindowLabel('5h')).toEqual({
      groupName: null,
      periodText: '5h',
      inferredMinutes: 300,
    });
    expect(parsePluginQuotaWindowLabel('Shared quota')).toEqual({
      groupName: null,
      periodText: null,
      inferredMinutes: null,
    });
    expect(effectivePluginWindowMinutes({ label: 'Custom · 24h' })).toBe(1440);
    expect(effectivePluginWindowMinutes({ label: 'Custom', windowMinutes: 300 })).toBe(300);
    expect(parsePluginQuotaWindowLabel('Gemini Models · 5 小时')).toEqual({
      groupName: 'Gemini Models',
      periodText: '5 小时',
      inferredMinutes: 300,
    });
    expect(parsePluginQuotaWindowLabel('Gemini Models · 周限')).toEqual({
      groupName: 'Gemini Models',
      periodText: '周限',
      inferredMinutes: 10080,
    });
    expect(parsePluginQuotaWindowLabel('Claude and GPT models · 周限')).toEqual({
      groupName: 'Claude and GPT models',
      periodText: '周限',
      inferredMinutes: 10080,
    });
    const zhSelected = selectPluginWindowsForModel(
      [
        { label: 'Gemini Models · 5 小时', remainingPercent: 98, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300 },
        { label: 'Gemini Models · 周限', remainingPercent: 95, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080 },
        { label: 'Claude and GPT models · 5 小时', remainingPercent: 100, windowMinutes: 300 },
        { label: 'Claude and GPT models · 周限', remainingPercent: 20, resetsAt: FIVE_HOURS_LATER + 24 * 3_600_000, windowMinutes: 10080 },
      ],
      { id: 'gemini', displayName: 'Gemini' },
      NOW,
      { strictModelMatch: true, includeExpired: false, knownMultiPool: true },
    );
    expect(zhSelected.matchedModel).toBe(true);
    expect(zhSelected.windows.map((w) => w.label)).toEqual([
      'Gemini Models · 5 小时',
      'Gemini Models · 周限',
    ]);
  });

  it('matches the active model group and sorts short windows before weekly windows', () => {
    const gemini = selectPluginWindowsForModel(
      ANTIGRAVITY_WINDOWS,
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      NOW,
    );
    expect(gemini.matchedModel).toBe(true);
    expect(gemini.groupName).toBe('Gemini Models');
    expect(gemini.windows.map((w) => w.label)).toEqual([
      'Gemini Models · 5h',
      'Gemini Models · weekly',
    ]);

    const claude = selectPluginWindowsForModel(
      ANTIGRAVITY_WINDOWS,
      { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
      NOW,
    );
    expect(claude.matchedModel).toBe(true);
    expect(claude.groupName).toBe('Claude and GPT models');
    expect(claude.windows.map((w) => w.label)).toEqual([
      'Claude and GPT models · 5h',
      'Claude and GPT models · weekly',
    ]);

    const gpt = selectPluginWindowsForModel(
      ANTIGRAVITY_WINDOWS,
      { id: 'gpt-oss-120b', displayName: 'GPT-OSS 120B' },
      NOW,
    );
    expect(gpt.matchedModel).toBe(true);
    expect(gpt.groupName).toBe('Claude and GPT models');
  });

  it('retains generic single-group windows for unrelated model names', () => {
    const snapshot: PluginQuotaSnapshot = { updatedAt: NOW, windows: [
      { label: 'Premium · weekly', remainingPercent: 63, windowMinutes: 10080 },
    ] };
    expect(pickPluginModelPickerWindow(snapshot, { id: 'model-a', displayName: 'Model A' }, NOW).primary?.remainingPercent).toBe(63);
  });

  it('prefers explicit models[] declarations and refuses to borrow another model group in strict mode', () => {
    const scopedWindows: PluginQuotaWindow[] = [
      { label: 'Pro · weekly', remainingPercent: 90, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080, models: ['model-a'] },
      { label: 'Pro · 5h', remainingPercent: 40, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: ['model-a'] },
      { label: 'Flash · 5h', remainingPercent: 98, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: ['model-b'] },
    ];
    const hit = selectPluginWindowsForModel(scopedWindows, { id: 'model-a', displayName: 'Model A' }, NOW, {
      strictModelMatch: true,
    });
    expect(hit.windows.map((w) => w.label)).toEqual(['Pro · 5h', 'Pro · weekly']);

    const missStrict = selectPluginWindowsForModel(scopedWindows, { id: 'model-c', displayName: 'Model C' }, NOW, {
      strictModelMatch: true,
    });
    expect(missStrict.windows).toEqual([]);

    const missDisplay = selectPluginWindowsForModel(scopedWindows, { id: 'model-c', displayName: 'Model C' }, NOW);
    expect(missDisplay.windows).toEqual([]);
  });

  it('falls back to the tightest group for unmatched models on status surfaces, but stays empty in strict picker rows', () => {
    const fallbackStatus = selectPluginWindowsForModel(
      ANTIGRAVITY_WINDOWS,
      { id: 'orchestrator-neon', displayName: 'Orchestrator (Neon)' },
      NOW,
    );
    expect(fallbackStatus.matchedModel).toBe(false);
    expect(fallbackStatus.windows.map((w) => w.label)).toEqual([
      'Gemini Models · 5h',
      'Gemini Models · weekly',
    ]);

    const strictRow = selectPluginWindowsForModel(
      ANTIGRAVITY_WINDOWS,
      { id: 'orchestrator-neon', displayName: 'Orchestrator (Neon)' },
      NOW,
      { strictModelMatch: true },
    );
    expect(strictRow.windows).toEqual([]);
  });

  it('resolves model groups on the full snapshot before dropping expired windows so an expired group never borrows another group', () => {
    const geminiExpiredWindows: PluginQuotaWindow[] = [
      { label: 'Gemini Models · weekly', remainingPercent: 10, resetsAt: NOW - 60_000, windowMinutes: 10080 },
      { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: NOW - 60_000, windowMinutes: 300 },
      { label: 'Claude and GPT models · weekly', remainingPercent: 92, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080 },
      { label: 'Claude and GPT models · 5h', remainingPercent: 84, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300 },
    ];
    const snapshot: PluginQuotaSnapshot = { updatedAt: NOW, windows: geminiExpiredWindows };

    const geminiStrict = selectPluginWindowsForModel(
      geminiExpiredWindows,
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      NOW,
      { strictModelMatch: true, includeExpired: false },
    );
    expect(geminiStrict.matchedModel).toBe(true);
    expect(geminiStrict.groupName).toBe('Gemini Models');
    expect(geminiStrict.windows).toEqual([]);

    const geminiStatus = selectPluginWindowsForModel(
      geminiExpiredWindows,
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      NOW,
      { strictModelMatch: false, includeExpired: false },
    );
    expect(geminiStatus.windows).toEqual([]);

    const unmatchedStrict = selectPluginWindowsForModel(
      geminiExpiredWindows,
      { id: 'orchestrator-neon', displayName: 'Orchestrator (Neon)' },
      NOW,
      { strictModelMatch: true, includeExpired: false },
    );
    expect(unmatchedStrict.windows).toEqual([]);

    expect(
      pickPluginModelPickerWindow(snapshot, { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }, NOW, {
        prefer: 'weekly',
      }).primary,
    ).toBeNull();
    expect(
      pickPluginModelPickerWindow(snapshot, { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' }, NOW, {
        prefer: 'weekly',
      }).primary?.label,
    ).toBe('Claude and GPT models · weekly');

    const explicitExpired: PluginQuotaWindow[] = [
      { label: 'Pro · 5h', remainingPercent: 5, resetsAt: NOW - 60_000, windowMinutes: 300, models: ['model-a'] },
      { label: 'Flash · 5h', remainingPercent: 95, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: ['model-b'] },
    ];
    expect(
      selectPluginWindowsForModel(explicitExpired, { id: 'model-a', displayName: 'Model A' }, NOW, {
        strictModelMatch: true,
        includeExpired: false,
      }).windows,
    ).toEqual([]);
  });

  it('orders full usage card windows with the active model group first and short-before-long within each group', () => {
    const ordered = orderPluginUsageCardWindows(ANTIGRAVITY_WINDOWS, {
      id: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
    });
    expect(ordered.map((w) => w.label)).toEqual([
      'Claude and GPT models · 5h',
      'Claude and GPT models · weekly',
      'Gemini Models · 5h',
      'Gemini Models · weekly',
    ]);
  });

  it('builds weekly engine overview for rail bars and headers, plus short-window warning status', () => {
    const usage: PluginQuotaSnapshot = { updatedAt: NOW, windows: ANTIGRAVITY_WINDOWS };
    const overview = pickPluginEngineWeeklyQuota(usage, NOW);
    expect(overview.primary?.label).toBe('Claude and GPT models · weekly');
    expect(overview.primaryWindowMinutes).toBe(10080);
    expect(overview.shortWindow?.label).toBe('Gemini Models · 5h');
    expect(overview.limited).toBe(false);
    expect(overview.shortLow).toBe(false);

    const lowUsage: PluginQuotaSnapshot = {
      updatedAt: NOW,
      windows: [
        { label: '5h', remainingPercent: 8, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300 },
        { label: 'weekly', remainingPercent: 70, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080 },
      ],
    };
    const lowOverview = pickPluginEngineWeeklyQuota(lowUsage, NOW);
    expect(lowOverview.primary?.label).toBe('weekly');
    expect(lowOverview.shortLow).toBe(true);
    expect(lowOverview.limited).toBe(false);

    const limitedUsage: PluginQuotaSnapshot = {
      updatedAt: NOW,
      windows: [
        { label: '5h', remainingPercent: 0, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300 },
        { label: 'weekly', remainingPercent: 60, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080 },
      ],
    };
    const limitedOverview = pickPluginEngineWeeklyQuota(limitedUsage, NOW);
    expect(limitedOverview.limited).toBe(true);
    expect(limitedOverview.recoveryResetsAt).toBe(FIVE_HOURS_LATER);
  });

  it('picks tightest window for Desktop picker rows and weekly window for Mobile picker rows', () => {
    const usage: PluginQuotaSnapshot = { updatedAt: NOW, windows: ANTIGRAVITY_WINDOWS };
    const desktop = pickPluginModelPickerWindow(
      usage,
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      NOW,
      { prefer: 'tightest' },
    );
    expect(desktop.primary?.label).toBe('Gemini Models · 5h');
    expect(desktop.windows.map((w) => w.label)).toEqual([
      'Gemini Models · 5h',
      'Gemini Models · weekly',
    ]);

    const mobile = pickPluginModelPickerWindow(
      usage,
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      NOW,
      { prefer: 'weekly' },
    );
    expect(mobile.primary?.label).toBe('Gemini Models · weekly');
  });

  it('formats quota percentages matching TodaySpendChip without rounding 99.5% up to 100%', () => {
    expect(formatPluginQuotaPercent(84)).toBe('84%');
    expect(formatPluginQuotaPercent(79.69)).toBe('79.7%');
    expect(formatPluginQuotaPercent(79.96)).toBe('80%');
    expect(formatPluginQuotaPercent(99.5)).toBe('99.5%');
    expect(formatPluginQuotaPercent(99.94)).toBe('99.9%');
    expect(formatPluginQuotaPercent(100)).toBe('100%');
    expect(formatPluginQuotaPercent(-5)).toBe('0%');
  });

  it('keeps separate model pools apart, tracks exhaustedWindow, and resolves focused active pool', () => {
    const usage: PluginQuotaSnapshot = {
      updatedAt: NOW,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 95, resetsAt: NOW + 6 * 86_400_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 80, resetsAt: NOW + 3_600_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 60, resetsAt: NOW + 5 * 86_400_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 0, resetsAt: NOW + 7_200_000 },
      ],
    };
    const pools = pickPluginEngineQuotaPools(usage, NOW);
    expect(pools?.map((pool) => [pool.label, pool.remaining, pool.level, pool.overview.limited])).toEqual([
      ['Gemini', 95, 'normal', false],
      ['Claude & GPT', 60, 'normal', true],
    ]);
    expect(pools?.[1]?.overview.recoveryResetsAt).toBe(NOW + 7_200_000);
    expect(pools?.[1]?.overview.exhaustedWindow?.label).toBe('Claude and GPT models · 5h');

    const models = [
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
    ];
    expect(matchPluginEngineQuotaPool(usage, pools, models[0], NOW)?.label).toBe('Gemini');
    expect(matchPluginEngineQuotaPool(usage, pools, models[1], NOW)?.label).toBe('Claude & GPT');
    expect(pickActivePluginEngineQuotaPool(usage, pools, models, 'gemini-4-neon', NOW)?.label).toBe('Gemini');
    expect(pickActivePluginEngineQuotaPool(usage, pools, models, 'claude-opus-4-6', NOW)?.label).toBe('Claude & GPT');
    expect(pickActivePluginEngineQuotaPool(usage, pools, [models[1]!], 'gemini-4-neon', NOW)?.label).toBe('Claude & GPT');
    expect(pickActivePluginEngineQuotaPool(usage, pools, models, null, NOW)?.label).toBe('Gemini');

    const geminiExpiredUsage: PluginQuotaSnapshot = {
      updatedAt: NOW,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 19, resetsAt: NOW - 60_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 50, resetsAt: NOW + 6 * 86_400_000 },
      ],
    };
    const claudeOnlyPools = pickPluginEngineQuotaPools(geminiExpiredUsage, NOW);
    expect(claudeOnlyPools?.map((pool) => pool.label)).toEqual(['Claude & GPT']);
    expect(pickActivePluginEngineQuotaPool(geminiExpiredUsage, claudeOnlyPools, models, 'gemini-4-neon', NOW)).toBeNull();
    expect(pickActivePluginEngineQuotaPool(geminiExpiredUsage, claudeOnlyPools, [models[0]!], null, NOW)).toBeNull();
    expect(pickActivePluginEngineQuotaPool(geminiExpiredUsage, claudeOnlyPools, models, null, NOW)).toBeNull();
    expect(pickActivePluginEngineQuotaPool(geminiExpiredUsage, claudeOnlyPools, models, 'claude-opus-4-6', NOW)?.label).toBe('Claude & GPT');

    const edgeUsage: PluginQuotaSnapshot = {
      updatedAt: NOW,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 0.4, resetsAt: NOW + 3 * 86_400_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 50, resetsAt: NOW + 6 * 86_400_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 0, resetsAt: Number.NaN },
      ],
    };
    const edgePools = pickPluginEngineQuotaPools(edgeUsage, NOW);
    expect(edgePools?.[0]).toMatchObject({ label: 'Gemini', remaining: 0, level: 'normal' });
    expect(edgePools?.[1]?.overview.limited).toBe(true);
    expect(edgePools?.[1]?.overview.exhaustedWindow?.label).toBe('Claude and GPT models · 5h');
    expect(edgePools?.[1]?.overview.recoveryResetsAt).toBeNull();

    expect(pickPluginEngineQuotaPools({ updatedAt: NOW, windows: [
      { label: 'Weekly', windowMinutes: 10080, remainingPercent: 70, resetsAt: NOW + 86_400_000 },
    ] }, NOW)).toBeNull();
  });

  it('uses only the focused model’s applicable windows in its matched pool', () => {
    const weekly = { label: 'Gemini Models · weekly', remainingPercent: 75 };
    const proOnly = { label: 'Gemini Models · 5h', remainingPercent: 0, models: ['gemini-pro'] };
    const otherPool = { label: 'Claude and GPT models · weekly', remainingPercent: 19, models: ['gemini-pro', 'claude-opus'] };
    const usage = { updatedAt: NOW, windows: [weekly, proOnly, otherPool] };
    const pools = pickPluginEngineQuotaPools(usage, NOW);
    const flash = { id: 'gemini-flash' };
    const pro = { id: 'gemini-pro' };

    expect(matchPluginEngineQuotaPool(usage, pools, flash, NOW)).toMatchObject({
      label: 'Gemini', remaining: 75, level: 'normal', overview: { limited: false, liveWindows: [weekly] },
    });
    expect(pickActivePluginEngineQuotaPool(usage, pools, [pro, flash], flash.id, NOW)).toMatchObject({
      label: 'Gemini', remaining: 75, overview: { limited: false, liveWindows: [weekly] },
    });
    expect(pickActivePluginEngineQuotaPool(usage, pools, [pro, flash], null, NOW)).toMatchObject({
      label: 'Gemini', remaining: 75, overview: { limited: true, liveWindows: [proOnly, weekly] },
    });
  });

  it('keeps focused pool details separate while enforcing live account caps until their exact reset', () => {
    const model = { id: 'gemini-pro' };
    const shared = { label: 'Weekly', remainingPercent: 0, resetsAt: FIVE_HOURS_LATER };
    const own = { label: 'Gemini Models · 5h', remainingPercent: 90, models: [model.id] };
    const usage = { updatedAt: NOW, windows: [
      shared, own,
      { label: 'Gemini Models · daily', remainingPercent: 0, models: [] },
      { label: 'Other · weekly', remainingPercent: 0, models: ['other'] },
    ] };
    const pools = pickPluginEngineQuotaPools(usage, NOW);
    expect(pickActivePluginEngineQuotaPool(usage, pools, [model], model.id, NOW)).toMatchObject({
      label: 'Gemini', remaining: 90, level: 'normal',
      overview: { limited: true, exhaustedWindow: shared, recoveryResetsAt: FIVE_HOURS_LATER, liveWindows: [own] },
    });
    const after = pickPluginEngineQuotaPools(usage, FIVE_HOURS_LATER);
    expect(matchPluginEngineQuotaPool(usage, after, model, FIVE_HOURS_LATER)).toMatchObject({
      label: 'Gemini', remaining: 90, overview: { limited: false, recoveryResetsAt: null, liveWindows: [own] },
    });
  });

  it('applies the default cap to legacy named pools without mixing their balances or limits', () => {
    const shared = { label: 'Weekly', remainingPercent: 0, resetsAt: FIVE_HOURS_LATER };
    const own = { label: 'Gemini Models · 5h', remainingPercent: 90 };
    const other = { label: 'Claude Models · weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER };
    const usage = { updatedAt: NOW, windows: [own, shared, other] };
    const focus = (now: number) => matchPluginEngineQuotaPool(usage, pickPluginEngineQuotaPools(usage, now), { id: 'gemini-pro' }, now);
    expect(focus(NOW)).toMatchObject({
      label: 'Gemini', remaining: 90, overview: { limited: true, recoveryResetsAt: FIVE_HOURS_LATER, liveWindows: [own] },
    });
    expect(focus(FIVE_HOURS_LATER)?.overview.limited).toBe(false);
  });

  it('keeps the shared cap visible when an unresolved model group is ineligible', () => {
    const shared = { label: 'Weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER };
    const usage = { updatedAt: NOW, windows: [
      shared,
      { label: 'Gemini Models · 5h', remainingPercent: 90, models: [] },
      { label: 'Other · 5h', remainingPercent: 60, models: ['other'] },
    ] };
    expect(matchPluginEngineQuotaPool(usage, pickPluginEngineQuotaPools(usage, NOW), { id: 'gemini-pro' }, NOW))
      .toMatchObject({ id: 'default', overview: { limited: true, exhaustedWindow: shared, liveWindows: [shared] } });
  });

  it('waits for every applicable exhausted window and never guesses an unknown reset', () => {
    const model = { id: 'gemini-pro' };
    const own = { label: 'Gemini Models · 5h', remainingPercent: 0, models: [model.id], resetsAt: FIVE_HOURS_LATER };
    const shared = { label: 'Account · weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER };
    const focus = (cap: PluginQuotaWindow) => {
      const usage = { updatedAt: NOW, windows: [own, cap] };
      return matchPluginEngineQuotaPool(usage, pickPluginEngineQuotaPools(usage, NOW), model, NOW)?.overview;
    };
    expect(focus(shared)).toMatchObject({ exhaustedWindow: shared, recoveryResetsAt: SEVEN_DAYS_LATER });
    expect(focus({ ...shared, resetsAt: undefined })).toMatchObject({ limited: true, recoveryResetsAt: null });
    expect(focus({ ...shared, remainingPercent: 40 })).toMatchObject({ exhaustedWindow: own, recoveryResetsAt: FIVE_HOURS_LATER });
  });

  it('keeps account-wide caps shared when empty model scopes fall back to group labels', () => {
    const shared: PluginQuotaWindow = { label: 'Account · weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080 };
    const gemini: PluginQuotaWindow = { label: 'Gemini models · 5h', remainingPercent: 90, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: [] };
    const windows = [shared, gemini];
    const matched = selectPluginWindowsForModel(windows, { id: 'gemini-4-neon' }, NOW, { strictModelMatch: true });
    expect(matched.windows).toEqual([gemini, shared]);
    expect(matched.groupName).toBe('Gemini models');
    const usage = { updatedAt: NOW, windows };
    expect(matchPluginEngineQuotaPool(usage, pickPluginEngineQuotaPools(usage, NOW), { id: 'gemini-4-neon' }, NOW))
      .toMatchObject({ label: 'Gemini', overview: { limited: true, exhaustedWindow: shared, liveWindows: [gemini] } });
    const unmatched = selectPluginWindowsForModel(windows, { id: 'claude-opus-4-7' }, NOW, { strictModelMatch: true });
    expect(unmatched.windows).toEqual([shared]);
    expect(unmatched.matchedModel).toBe(false);
  });

  it('falls back to group-name matching when all plugin windows carry unresolved empty models[] arrays', () => {
    const unresolvedWindows: PluginQuotaWindow[] = [
      { label: 'Gemini models · weekly', remainingPercent: 82, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080, models: [] },
      { label: 'Gemini models · 5h', remainingPercent: 45, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: [] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080, models: [] },
      { label: 'Unused', remainingPercent: 0, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: [] },
    ];
    const gemini = selectPluginWindowsForModel(
      unresolvedWindows,
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      NOW,
      { strictModelMatch: true, includeExpired: false, knownMultiPool: true },
    );
    expect(gemini.matchedModel).toBe(true);
    expect(gemini.groupName).toBe('Gemini models');
    expect(gemini.windows.map((w) => w.label)).toEqual(['Gemini models · 5h', 'Gemini models · weekly']);

    const claude = selectPluginWindowsForModel(
      unresolvedWindows,
      { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
      NOW,
      { strictModelMatch: true, includeExpired: false, knownMultiPool: true },
    );
    expect(claude.matchedModel).toBe(true);
    expect(claude.windows.map((w) => w.label)).toEqual(['Claude and GPT models · weekly']);

    const ungroupedEmptyOnly = selectPluginWindowsForModel(
      [{ label: 'Unused', remainingPercent: 0, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: [] }],
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      NOW,
    );
    expect(ungroupedEmptyOnly.windows).toEqual([]);

    const singleGroupEmpty = selectPluginWindowsForModel(
      [{ label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080, models: [] }],
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      NOW,
      { strictModelMatch: true },
    );
    expect(singleGroupEmpty.windows).toEqual([]);

    const mixedResolved = selectPluginWindowsForModel(
      [
        { label: 'Gemini models · 5h', remainingPercent: 80, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: ['gemini-4-neon'] },
        { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080, models: [] },
      ],
      { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
      NOW,
      { strictModelMatch: true },
    );
    expect(mixedResolved.windows).toEqual([]);
  });

  it('keeps unnamed limits applicable to the same named quota group on default fallback', () => {
    const short = { label: '5h', remainingPercent: 40, resetsAt: FIVE_HOURS_LATER, models: ['a', 'b'] };
    const weekly = { label: 'weekly', remainingPercent: 60, resetsAt: SEVEN_DAYS_LATER - 1000, models: ['a', 'b'] };
    const opus = { label: 'Opus · weekly', remainingPercent: 20, resetsAt: SEVEN_DAYS_LATER, models: ['a'] };
    for (const rows of [
      [short, { ...opus, models: ['b', 'a'] }],
      [short, opus],
      [{ ...short, remainingPercent: 10 }, weekly, opus],
    ]) {
      for (const knownMultiPool of [undefined, true]) {
        expect(selectPluginWindowsForModel(rows, { id: 'default' }, NOW, { includeExpired: true, knownMultiPool }))
          .toMatchObject({ windows: rows, groupName: 'Opus', singleGroup: !knownMultiPool });
      }
    }
  });

  it('keeps both named limits when the tightest window covers both groups', () => {
    const short = { label: '5h', remainingPercent: 0, models: ['opus', 'sonnet'] };
    const opus = { label: 'Opus · weekly', remainingPercent: 80, models: ['opus'] };
    const sonnet = { label: 'Sonnet · weekly', remainingPercent: 0, models: ['sonnet'] };
    for (const rows of [
      [short, opus, sonnet],
      [{ ...short, remainingPercent: 10 }, opus, { ...sonnet, remainingPercent: 20 }],
    ]) {
      for (const knownMultiPool of [undefined, true]) {
        expect(selectPluginWindowsForModel(rows, { id: 'default' }, NOW, { includeExpired: true, knownMultiPool }))
          .toMatchObject({ windows: rows, groupName: null, singleGroup: false });
      }
    }
  });

  it('keeps the broad named limit for the tightest scope in either input order', () => {
    const short = { label: '5h', remainingPercent: 30, models: ['a'] };
    const weekly = { label: 'weekly', remainingPercent: 10, models: ['b'] };
    const monthly = { label: 'All · monthly', remainingPercent: 20, models: ['a', 'b'], windowMinutes: 43200 };
    for (const rows of [[short, weekly, monthly], [weekly, short, monthly]]) {
      expect(selectPluginWindowsForModel(rows, { id: 'default' }, NOW, { knownMultiPool: true }).windows)
        .toEqual([weekly, monthly]);
    }
  });

  it('keeps overlapping unnamed limits together', () => {
    const short = { label: '5h', remainingPercent: 40, models: ['a', 'b'] };
    const weekly = { label: 'weekly', remainingPercent: 20, models: ['a'] };
    expect(selectPluginWindowsForModel([short, weekly], { id: 'default' }, NOW).windows)
      .toEqual([short, weekly]);
  });

  it('isolates unnamed model pools when selecting the tightest default quota', () => {
    const gemini = [
      { label: '5h', remainingPercent: 80, resetsAt: FIVE_HOURS_LATER, models: ['pro', 'flash'] },
      { label: 'weekly', remainingPercent: 40, resetsAt: SEVEN_DAYS_LATER - 1000, models: ['flash', 'pro'] },
    ];
    const claude = [
      { label: 'Claude · 5h', remainingPercent: 70, resetsAt: FIVE_HOURS_LATER, models: ['claude'] },
      { label: 'Claude · weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER, models: ['claude'] },
    ];
    const rows = [...gemini, ...claude];
    expect(selectPluginWindowsForModel(rows, { id: 'default' }, NOW, { knownMultiPool: true }))
      .toMatchObject({ windows: claude, groupName: 'Claude', singleGroup: false });
    expect(selectPluginWindowsForModel(rows, null, NOW).windows).toEqual(claude);

    const other = { label: '5h', remainingPercent: 60, models: ['other'] };
    expect(selectPluginWindowsForModel([...gemini, other], null, NOW))
      .toMatchObject({ windows: gemini, groupName: null, singleGroup: false });
  });

  it('keeps non-empty ungrouped scopes and excludes resolved empty scopes on default status fallback', () => {
    const ungroupedResolved: PluginQuotaWindow[] = [
      { label: '5h', remainingPercent: 80, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: ['gemini-4-neon'] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080, models: [] },
    ];
    expect(
      selectPluginWindowsForModel(ungroupedResolved, { id: 'default' }, NOW, {
        strictModelMatch: false,
        includeExpired: true,
        knownMultiPool: true,
      }).windows.map((w) => w.label),
    ).toEqual(['5h']);

    const groupedMixed: PluginQuotaWindow[] = [
      { label: 'Gemini models · 5h', remainingPercent: 80, resetsAt: FIVE_HOURS_LATER, windowMinutes: 300, models: ['gemini-4-neon'] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: SEVEN_DAYS_LATER, windowMinutes: 10080, models: [] },
    ];
    expect(
      selectPluginWindowsForModel(groupedMixed, { id: 'default' }, NOW, {
        strictModelMatch: false,
        includeExpired: true,
        knownMultiPool: true,
      }).windows.map((w) => w.label),
    ).toEqual(['Gemini models · 5h']);
  });
});
