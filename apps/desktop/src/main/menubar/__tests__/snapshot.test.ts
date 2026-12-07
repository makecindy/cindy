import { describe, expect, it } from 'vitest';

import { DEFAULT_MENUBAR_SETTINGS, type MenubarSettings } from '../../../shared/menubarQuota';
import type { SupportedLocale } from '../../../shared/locale';
import { mainStringKeysUnder, rawMainString } from '../../i18n.desktop';
import { ANTIGRAVITY_LOGO, familyLogo, MENUBAR_CINDY_LOGO, MENUBAR_HARNESS_LOGOS } from '../logos';
import { menubarRouteInputs, type MenubarRouteInput, type MenubarRouteMemberInput } from '../routing';
import {
  allModelsDiffer,
  buildMenubarView,
  isLowOnEverything,
  type MenubarBuildInput,
  type MenubarSourceInput,
  type MenubarSubscriptionInput,
} from '../snapshot';
import { buildMenubarUiStrings, createMenubarTranslate, fillTemplate } from '../strings';
import { codexSource, pluginEngineSource } from '../collect';
import { getAgentIslandQuotaChipWidth, getAgentIslandQuotaTextWidth } from '../../../shared/agentIsland';
import { buildAgentIslandQuota, buildAgentIslandQuotaForOverview } from '../../agent-island/quota';
import { buildUsageWidgetSnapshot } from '../../quota-overview/widgetSnapshot';

const NOW = Date.UTC(2026, 9, 11, 3, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function codex(id: string, usedPercent: number, extra: Partial<MenubarSubscriptionInput> = {}): MenubarSubscriptionInput {
  return {
    kind: 'subscription',
    id,
    providerId: `codex-${id}`,
    family: 'codex',
    logoSvg: familyLogo('codex'),
    brand: 'Codex',
    account: `${id}@example.com`,
    plan: 'Pro',
    windows: [{ kind: 'week', usedPercent, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 }],
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: NOW - 60_000,
    ...extra,
  };
}

function cindyBalance(): MenubarSourceInput {
  return {
    kind: 'balance', id: 'cindy', logoSvg: MENUBAR_CINDY_LOGO, available: 12, fullAmount: 20,
    burnPerDay: null, observedAtMs: NOW, currency: 'USD', quota: null,
  };
}

function input(sources: MenubarSourceInput[], options: { locale?: SupportedLocale; settings?: Partial<MenubarSettings> } = {}): MenubarBuildInput {
  const locale = options.locale ?? 'en';
  const raw = (key: string) => rawMainString(key, locale);
  const days = Array.from({ length: 90 }, (_, i) => new Date(NOW - (89 - i) * DAY).toISOString().slice(0, 10));
  const daily = days.map(() => ({ money: [1, 1, 0] as [number, number, number], paid: 0, tokens: [10, 10, 0] as [number, number, number] }));
  const scope = { daily, models: { '7': [], '30': [], '90': [] }, devices: [{ name: 'Mac', isSelf: true, syncedAtMs: null }] };
  return {
    nowMs: NOW,
    locale,
    moneySymbol: '$',
    settings: { ...DEFAULT_MENUBAR_SETTINGS, ...options.settings },
    sources,
    tasks: [],
    usage: { days, scopes: { local: scope, all: scope } },
    updatedAtMs: NOW - 60_000,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, locale),
    t: createMenubarTranslate(locale, raw),
  };
}

describe('buildMenubarView', () => {
  // Unit: selecting all devices preserves local task currency metadata while status text reports tokens.
  it('preserves task currency metadata and formats status bar usage by tokens', () => {
    const data = input([], { settings: { scope: 'all' } });
    data.moneySymbol = '¥';
    data.usage.scopes.local = { ...data.usage.scopes.local, currency: 'USD' };
    data.usage.scopes.all = { ...data.usage.scopes.all, currency: 'CNY' };
    data.tasks = [{ sessionId: 'one', title: 'Task', harness: 'codex', model: 'gpt', tokensToday: 1_500_000,
      valueToday: 2, contextPercent: null, running: true, startedAtMs: NOW, lastActiveAtMs: NOW }];
    const view = buildMenubarView(data);
    expect(view).toMatchObject({ moneySymbol: '¥', taskMoneySymbol: '$', tasks: [{ value: 2, tokens: 1_500_000 }] });
    expect(view.statusTextByMode).toMatchObject({ task: '1.5M', today: '20' });
  });

  // 单测：今日状态栏用量计入全部 token 槽位（含 ACP 插件槽位 tokens[4]），且任务按 token 降序排列。
  it('includes ACP tokens in today status text and ranks tasks by tokens', () => {
    const data = input([]);
    const daily = data.usage.scopes.all.daily.map((day, idx, arr) =>
      idx === arr.length - 1 ? { ...day, tokens: [1_000_000, 2_000_000, 0, 500_000, 1_500_000] as [number, number, number, ...number[]] } : day,
    );
    data.usage.scopes.all = { ...data.usage.scopes.all, daily };
    data.usage.scopes.local = { ...data.usage.scopes.local, daily };
    data.tasks = [
      { sessionId: 'expensive-small', title: 'Small', harness: 'claude-code', model: 'opus', tokensToday: 50_000,
        valueToday: 20, contextPercent: null, running: false, startedAtMs: null, lastActiveAtMs: NOW },
      { sessionId: 'acp-large', title: 'Large ACP', harness: 'acp', model: 'gemini-4-neon', tokensToday: 2_500_000,
        valueToday: 0, contextPercent: 40, running: true, startedAtMs: NOW, lastActiveAtMs: NOW },
    ];
    const view = buildMenubarView(data);
    expect(view.statusTextByMode.today).toBe('5.0M');
    expect(view.statusTextByMode.task).toBe('2.5M');
    expect(view.tasks.map((t) => t.sessionId)).toEqual(['acp-large', 'expensive-small']);
    expect(view.tasks[0].meta).toBe('Plugin engine · gemini-4-neon · context 40%');
    expect(view.usage.scopes.all.monthLine).toBe(view.usage.scopes.all.monthSummary?.join(' · '));
  });

  // 单测：30 天摘要行与 token 紧凑格式覆盖 0 用量、实付叠加、进位边界（不产出 1000 / 100.0K / 1000K / 1000M）。
  it('formats token-first monthSummary/monthLine across zero, recorded spend, and rounding boundaries', () => {
    const emptyDaily = [{ money: [0, 0, 0] as [number, number, number], paid: 0, tokens: [0, 0, 0] as [number, number, number] }];
    const zeroData = input([]);
    zeroData.usage = {
      days: ['2026-04-17'],
      scopes: {
        local: { daily: emptyDaily, models: { '7': [], '30': [], '90': [] }, devices: [] },
        all: { daily: emptyDaily, models: { '7': [], '30': [], '90': [] }, devices: [], monthAmounts: { recorded: 12.5, estimated: 99 } },
      },
    };
    const zeroView = buildMenubarView(zeroData);
    expect(zeroView.usage.scopes.local.monthSummary).toEqual(['0 tokens']);
    expect(zeroView.usage.scopes.local.monthLine).toBe('0 tokens');
    expect(zeroView.usage.scopes.all.monthSummary).toEqual(['0 tokens', 'Recorded spend $12.50']);
    expect(zeroView.usage.scopes.all.monthLine).toBe('0 tokens · Recorded spend $12.50');

    const cases: Array<[number, string]> = [
      [999.4, '999'],
      [999.5, '1.0K'],
      [99_950, '100K'],
      [999_500, '1.0M'],
      [99_950_000, '100M'],
      [999_500_000, '1.0B'],
    ];
    for (const [tokens, expected] of cases) {
      const data = input([]);
      data.tasks = [{ sessionId: 'b', title: 'Boundary', harness: 'codex', model: 'gpt', tokensToday: tokens,
        valueToday: 0, contextPercent: null, running: true, startedAtMs: NOW, lastActiveAtMs: NOW }];
      expect(buildMenubarView(data).statusTextByMode.task).toBe(expected);
    }
  });

  // #10110, unit: two accounts on one peer must have distinct labels in both panel and
  // widget. Provider-only fixtures could not catch identical device labels or a task
  // action falsely promising to pick the displayed pool account.
  it('names pooled peer accounts individually and keeps new-task actions at provider scope', () => {
    const peer = { id: 'peer', name: 'Same computer' };
    const sources = [codex('alpha', 80, { pooled: true, device: peer }), codex('beta', 20, { pooled: true, device: peer }),
      codex('local', 40, { pooled: true, providerId: 'openai' })];
    const view = buildMenubarView(input(sources, { settings: { privacy: false } }));
    expect(view.sources.map(source => source.name)).toEqual(expect.arrayContaining(['alpha · Same computer', 'beta · Same computer', 'local']));
    expect(view.details.local.action).toEqual({ kind: 'new-task', providerId: 'openai' });
    expect(view.details.local.actionLabel).not.toContain('local');
    expect(buildUsageWidgetSnapshot(view, NOW, key => rawMainString(key, 'en'))?.sources.map(source => source.name))
      .toEqual(expect.arrayContaining(['alpha · Same computer', 'beta · Same computer', 'local']));
    const privateView = buildMenubarView(input(sources, { settings: { privacy: true } }));
    expect(JSON.stringify(privateView)).not.toContain('alpha@example.com');
    expect(privateView.sources.find(source => source.id === 'alpha')?.name).toBe('a•••a · Same computer');
  });

  // #10204 review / #10110, unit: different handles were covered above, but two
  // workspaces with the same email produced an ambiguous recommendation and widget.
  // Exercise the real panel/widget projections, including privacy and missing plans.
  it.each([false, true])('distinguishes pooled workspaces by plan in every short label (privacy=%s)', privacy => {
    const sources = [codex('personal', 80, { pooled: true, account: 'same@example.com', plan: 'Plus' }),
      codex('work', 20, { pooled: true, account: 'same@example.com', plan: 'Team' })];
    const view = buildMenubarView(input(sources, { settings: { privacy } }));
    const handle = privacy ? 's•••e' : 'same';
    const names = [`Plus · ${handle}`, `Team · ${handle}`];
    expect(view.sources.map(source => source.name)).toEqual(names);
    expect(view.headlinePrimary).toBe(`${names[1]} has the most left.`);
    expect(view.manage.map(source => source.title)).toEqual(names);
    expect(buildUsageWidgetSnapshot(view, NOW, key => rawMainString(key, 'en'))?.sources.map(source => source.name)).toEqual(names);
    if (privacy) expect(JSON.stringify(view)).not.toContain('same@example.com');
  });

  it.each(['Team', null])('keeps same-name pool labels distinct and stable when plans match (%s)', plan => {
    const sources = [codex('pool-a', 80, { pooled: true, account: 'same@example.com', plan }),
      codex('pool-b', 20, { pooled: true, account: 'same@example.com', plan })];
    const namesById = (view: ReturnType<typeof buildMenubarView>) => Object.fromEntries(view.sources.map(source => [source.id, source.name]));
    const view = buildMenubarView(input(sources));
    const prefix = plan ? `${plan} ` : '';
    expect(namesById(view)).toEqual({ 'pool-a': `${prefix}1 · same`, 'pool-b': `${prefix}2 · same` });
    const reordered = buildMenubarView(input([...sources].reverse(), { settings: { order: ['pool-b', 'pool-a'] } }));
    expect(namesById(reordered)).toEqual(namesById(view));
    expect(reordered.headlinePrimary).toBe(`${prefix}2 · same has the most left.`);
  });

  it('recommends the source with the most room and outlines its tube', () => {
    const view = buildMenubarView(input([codex('alpha', 80), codex('beta', 20)]));
    expect(view.headlinePrimary).toBe('beta has the most left.');
    const beta = view.sources.find((s) => s.id === 'beta');
    expect(beta).toMatchObject({ value: '80', valueUnit: '%', level: 'normal', fill: 0.8, emphasized: true });
    expect(view.sources.find((s) => s.id === 'alpha')?.emphasized).toBe(false);
  });

  // Shared rule (quota-level): 30% or less left is yellow, 10% or less is red.
  it('turns yellow at 30% left and red at 10% left', () => {
    const view = buildMenubarView(input([codex('plenty', 69), codex('low', 70), codex('empty', 90)]));
    expect(view.sources.map((cell) => [cell.id, cell.value, cell.level])).toEqual([
      ['plenty', '31', 'normal'], ['low', '30', 'warn'], ['empty', '10', 'error'],
    ]);
  });

  it('hatches a used-up window that still has extra credits', () => {
    const view = buildMenubarView(input([codex('alpha', 100, { credits: 61_838 }), codex('beta', 10)]));
    const alpha = view.sources.find((s) => s.id === 'alpha');
    expect(alpha).toMatchObject({ value: '61.8K', valueUnit: 'credits', reserve: true, fill: 0, level: 'error' });
    expect(alpha?.accessibilityLabel).toContain('61,838');
    // PR #8622: the new value/unit shape must stay readable through the real island projection.
    // Unit tier; old hand-built island fixtures missed the minimal 61_838-credit regression.
    expect(buildAgentIslandQuota(view).find((item) => item.id === 'alpha')?.text).toBe('61.8K credits');
    expect(view.details.alpha.action).toEqual({ kind: 'new-task', providerId: 'codex-alpha' });
  });

  // Regression: exhausted subscriptions must expose the usable balance, never a
  // rounded zero or a percentage. The same values feed the mobile widget snapshot.
  it.each([
    { credits: 128, creditsUnlimited: false, value: '128' },
    { credits: 0.04, creditsUnlimited: false, value: '0.04' },
    { credits: null, creditsUnlimited: true, value: '∞' },
  ])('shows remaining credits in the panel and widget: $value', ({ value, ...credits }) => {
    const view = buildMenubarView(input([codex('alpha', 100, credits)]));
    expect(view.sources[0]).toMatchObject({ value, valueUnit: 'credits', fill: 0, reserve: true });
    const widget = buildUsageWidgetSnapshot(view, NOW, () => null);
    expect(widget?.sources[0]).toMatchObject({ value, unit: 'credits', fill: 0, reserve: true });
  });

  // PR #8622: buildMenubarView must expose fractional Credits to screen readers.
  // Existing unit coverage only checked an integer label; 0.0004 was read as zero.
  it.each([0.0004, 128.1234])('preserves fractional credit precision in accessibility labels: %s', (credits) => {
    const view = buildMenubarView(input([codex('alpha', 100, { credits })]));
    expect(view.sources[0].accessibilityLabel).toContain(`${credits} credits`);
  });

  it('follows the saved order and hides pay-as-you-go connections until shown', () => {
    const payg: MenubarSourceInput = { kind: 'payg', id: 'glm', providerId: 'glm', logoSvg: '', name: 'GLM', billing: 'api' };
    const sources = [codex('alpha', 10), codex('beta', 10), payg];
    const ordered = buildMenubarView(input(sources, { settings: { order: ['beta', 'alpha'] } }));
    expect(ordered.sources.map((s) => s.id)).toEqual(['beta', 'alpha']);
    expect(ordered.manage.find((row) => row.id === 'glm')?.hidden).toBe(true);
    const shown = buildMenubarView(input(sources, { settings: { shown: ['glm'] } }));
    expect(shown.sources.map((s) => s.id)).toContain('glm');
  });

  it('masks account names in privacy mode', () => {
    const view = buildMenubarView(input([codex('alpha', 10)], { settings: { privacy: true } }));
    expect(view.sources[0].name).not.toContain('alpha');
  });

  it('sends the balance detail to top-up instead of a new task', () => {
    const balance: MenubarSourceInput = {
      kind: 'balance', id: 'cindy', logoSvg: MENUBAR_CINDY_LOGO, available: 12, fullAmount: 20,
      burnPerDay: 3, observedAtMs: NOW, currency: 'USD', quota: null,
    };
    const view = buildMenubarView(input([balance]));
    expect(view.details.cindy.action).toEqual({ kind: 'open-billing' });
    expect(view.sources[0].fill).toBeCloseTo(0.6);
    // A user with only Cindy balance and no subscriptions must not see "Subscriptions are used up."
    expect(view.headlineSecondary).toBeNull();
    expect(view.headlineAlert).toBe(false);
    // Once a subscription is actually measured empty, the alert appears.
    const withEmptySub = buildMenubarView(input([balance, codex('a', 100)]));
    expect(withEmptySub.headlineSecondary).toContain('Subscriptions are used up');
    expect(withEmptySub.headlineAlert).toBe(true);
  });

  // Unit: the public view builder must keep monthly quota while hiding disabled
  // daily limits; undefined is the pre-switch gateway contract.
  it.each([true, false, undefined])('shows quota details for dailyLimitEnabled=%s', (dailyLimitEnabled) => {
    const quota: MenubarSourceInput = {
      kind: 'balance', id: 'cindy', logoSvg: MENUBAR_CINDY_LOGO, available: 19_996.38, fullAmount: 20_000,
      burnPerDay: null, observedAtMs: NOW, currency: 'USD', quota: { resetsAtMs: NOW + 20 * DAY + 3 * HOUR, todaySpend: 3.62, dailyLimitEnabled },
    };
    const view = buildMenubarView(input([quota], { locale: 'zh-CN' }));
    expect(view.sources[0]).toMatchObject({ when: '20天3时' });
    expect(view.sources[0].fill).toBeCloseTo(0.9998);
    expect(view.headlinePrimary).toBe('Cindy 本期配额还能用。');
    expect(view.details.cindy).toMatchObject({ title: 'Cindy 本期配额', action: { kind: 'open-settings' } });
    const dailyFact = view.details.cindy.facts.find(fact => fact.label === '今日已用');
    if (dailyLimitEnabled === false) expect(dailyFact).toBeUndefined();
    else expect(dailyFact).toEqual({ label: '今日已用', value: '$3.62', sub: '每日建议 $3,000 以内' });
  });

  it('splits a wallet into its pools and names the gift that expires first', () => {
    const wallet: MenubarSourceInput = {
      kind: 'balance', id: 'cindy', logoSvg: MENUBAR_CINDY_LOGO, available: 17, fullAmount: 20,
      burnPerDay: 1, observedAtMs: NOW, currency: 'USD', quota: null,
      pools: { plan: 0, purchased: 12, promotional: 5 },
      promoExpiry: { amount: 5, expiresAtMs: NOW + 9 * DAY },
    };
    const facts = buildMenubarView(input([wallet])).details.cindy.facts;
    expect(facts.map((fact) => fact.label)).toEqual(['Balance', 'Daily spend', 'Runs out', 'Top-up balance', 'Promo balance', 'Used for']);
    expect(facts.find((fact) => fact.label === 'Promo balance')).toMatchObject({ value: '$5.00' });
    expect(facts.find((fact) => fact.label === 'Promo balance')?.sub).toMatch(/^Expires /);
  });

  it('offers a Codex reset when the window is used up and resets are left', () => {
    const view = buildMenubarView(input([codex('alpha', 100, { resetCredits: { count: 2, earliestExpiryMs: NOW + 5 * DAY } })]));
    const detail = view.details.alpha;
    expect(detail.saySecondary).toBe('2 resets are available; using one refills right away.');
    expect(detail.action).toEqual({ kind: 'open-settings' });
    expect(detail.facts).toContainEqual(expect.objectContaining({ label: 'Usage limit resets', value: '2 resets' }));
  });

  it('names an account on another computer by its name there plus that computer and does not start a task on it', () => {
    const remote = codex('alpha', 30, {
      id: 'remote:dev-2:anthropic', account: null, device: { id: 'dev-2', name: 'Studio' },
    });
    const view = buildMenubarView(input([remote]));
    expect(view.sources[0].name).toBe('Codex · Studio');
    expect(view.manage[0].subtitle).toBe('Studio · Codex · Pro');
    expect(view.details[remote.id].action).toEqual({ kind: 'open-app' });
    expect(view.details[remote.id].facts).toContainEqual(expect.objectContaining({ label: 'Computer', value: 'Studio' }));
  });

  // Owner request 2026-11-29, unit: an account read from another computer showed only that
  // computer's name, so several tubes from one computer were indistinguishable and lost the name
  // shown there. Real entry: buildMenubarView. Minimal failing input: two signed-in accounts and
  // one plugin-style brand-only source on the same peer. Tier: unit.
  it('names signed-in accounts on another computer by their handle there plus that computer', () => {
    const device = { id: 'dev-2', name: 'Studio' };
    const sources = [
      codex('alpha', 30, { id: 'remote:dev-2:openai', device }),
      codex('beta', 40, { id: 'remote:dev-2:xai', device }),
      codex('gamma', 50, { id: 'remote:dev-2:plugin', account: null, brand: 'Antigravity', device }),
    ];
    const view = buildMenubarView(input(sources, { settings: { privacy: false } }));
    expect(view.sources.map(source => source.name).sort()).toEqual(['Antigravity · Studio', 'alpha · Studio', 'beta · Studio']);
    expect(view.details['remote:dev-2:openai'].title).toBe('alpha · Studio');
    expect(view.details['remote:dev-2:plugin'].title).toBe('Antigravity · Studio');
    const privateView = buildMenubarView(input(sources, { settings: { privacy: true } }));
    expect(privateView.sources.find(source => source.id === 'remote:dev-2:openai')?.name).toBe('a•••a · Studio');
    expect(JSON.stringify(privateView)).not.toContain('alpha@example.com');
  });

  // Owner rule 2026-10-31: the reset time colors only when a long window will reset with quota
  // unused at the current pace — a day or less yellow, six hours or less red; numbers keep ink.
  it('colors the reset time when a long window will reset with quota unused', () => {
    const week = (id: string, used: number, leftMs: number, extra: Partial<MenubarSubscriptionInput> = {}) =>
      codex(id, used, { windows: [{ kind: 'week', usedPercent: used, resetsAtMs: NOW + leftMs, windowMinutes: 10_080 }], ...extra });
    const view = buildMenubarView(input([
      week('soon', 20, 5 * HOUR),
      week('tomorrow', 20, 20 * HOUR),
      week('later', 20, 2 * DAY),
      week('pace', 90, 20 * HOUR),
      week('low', 75, 5 * HOUR),
      codex('session', 20, { windows: [{ kind: 'session', usedPercent: 20, resetsAtMs: NOW + HOUR, windowMinutes: 300 }] }),
    ]));
    const levels = Object.fromEntries(view.sources.map((cell) => [cell.id, [cell.whenLevel, cell.unusedAtReset ?? false]]));
    expect(levels).toEqual({
      soon: ['error', true],
      tomorrow: ['warn', true],
      later: ['normal', true],
      // 90% used over ~6 days runs out before the reset: nothing goes to waste.
      pace: ['normal', false],
      // A yellow liquid still resets with a quarter unused at this pace: use it now.
      low: ['error', true],
      session: ['normal', false],
    });
    // The Cindy period quota is a budget: plenty left hours before its reset is not a reminder.
    const quota: MenubarSourceInput = {
      kind: 'balance', id: 'cindy', logoSvg: MENUBAR_CINDY_LOGO, available: 38_000, fullAmount: 40_000, burnPerDay: 16,
      observedAtMs: NOW, currency: 'USD', quota: { resetsAtMs: NOW + 5 * HOUR, todaySpend: null },
    };
    expect(buildMenubarView(input([quota])).sources[0]).toMatchObject({ whenLevel: 'normal' });
    expect(buildMenubarView(input([quota])).sources[0].unusedAtReset).toBeUndefined();
  });

  it('shows an offline computer’s last reading with its age and never recommends it', () => {
    const offline = codex('alpha', 10, {
      id: 'remote:dev-2:openai', device: { id: 'dev-2', name: 'Studio' }, lastSeenAtMs: NOW - 3 * HOUR,
    });
    const view = buildMenubarView(input([offline, codex('beta', 70)]));
    expect(view.sources.find((s) => s.id === offline.id)).toMatchObject({
      value: '90', when: '3 hr ago', stale: true, resetsAtMs: null, emphasized: false,
    });
    expect(view.sources.find((s) => s.id === 'beta')?.emphasized).toBe(true);
  });

  it('does not call a positive offline reading "used up" when it is the only one', () => {
    const offline = codex('alpha', 10, {
      id: 'remote:dev-2:openai', device: { id: 'dev-2', name: 'Studio' }, lastSeenAtMs: NOW - 3 * HOUR,
    });
    const view = buildMenubarView(input([offline]));
    expect(view.headlinePrimary).toBe('Quota not read yet.');
    expect(view.headlineAlert).toBe(false);
    expect(view.statusTextByMode.lowest).toBeNull();
  });

  it('says nothing was read instead of "used up" when no level is known', () => {
    const unread = buildMenubarView(input([codex('alpha', 0, { windows: [] })]));
    expect(unread.headlinePrimary).toBe('Quota not read yet.');
    expect(unread.sources[0].fill).toBeNull();
    const empty = buildMenubarView(input([]));
    expect(empty.headlinePrimary).toBe('Nothing with a quota yet.');
    const usedUp = buildMenubarView(input([codex('alpha', 100)]));
    expect(usedUp.headlinePrimary).toBe('Everything is used up.');
  });

  it('carries the sign-in gate with no status text', () => {
    const view = buildMenubarView({ ...input([]), gate: 'sign-in' });
    expect(view.gate).toBe('sign-in');
    expect(Object.values(view.statusTextByMode).every((text) => text === null)).toBe(true);
    expect(view.strings.gateTitle).toBeTruthy();
    expect(buildMenubarView(input([codex('alpha', 10)])).gate).toBeUndefined();
  });

  it('counts down to the reset of the window each cell shows', () => {
    const claude = codex('alpha', 0, {
      windows: [
        { kind: 'session', usedPercent: 0, resetsAtMs: NOW + 4 * HOUR + 46 * 60_000, windowMinutes: 300 },
        { kind: 'week', usedPercent: 10, resetsAtMs: NOW + 6 * DAY + 7 * HOUR + 30 * 60_000, windowMinutes: 10_080 },
      ],
    });
    const view = buildMenubarView(input([claude], { locale: 'zh-CN' }));
    expect(view.sources[0]).toMatchObject({ value: '90', when: '6天7时', whenLevel: 'normal' });
    // Plenty left: the headline does not narrate a reset.
    expect(view.headlineSecondary).toBeNull();
  });

  it('shows cycle remaining while 5h is healthy and omits dashed cycleFill until 5h hits 0%', () => {
    const idle = codex('alpha', 0, {
      windows: [
        { kind: 'session', usedPercent: 0, resetsAtMs: null, windowMinutes: 300 },
        { kind: 'week', usedPercent: 0, resetsAtMs: NOW + 4 * DAY + 22 * HOUR, windowMinutes: 10_080 },
      ],
    });
    const healthyTightShort = codex('beta', 0, {
      windows: [
        { kind: 'session', usedPercent: 95, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'week', usedPercent: 40, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      ],
    });
    const healthyGeminiStyle = codex('gamma', 0, {
      windows: [
        { kind: 'session', usedPercent: 7, resetsAtMs: NOW + 3 * HOUR + 8 * 60_000, windowMinutes: 300 },
        { kind: 'week', usedPercent: 2, resetsAtMs: NOW + 6 * DAY + 22 * HOUR, windowMinutes: 10_080 },
      ],
    });
    const fractionalNearZeroShort = codex('delta', 0, {
      windows: [
        { kind: 'session', usedPercent: 99.6, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'week', usedPercent: 20, resetsAtMs: NOW + 18 * HOUR, windowMinutes: 10_080 },
      ],
    });
    const view = buildMenubarView(input([idle, healthyTightShort, healthyGeminiStyle, fractionalNearZeroShort], { locale: 'zh-CN' }));
    expect(view.sources.find((cell) => cell.id === 'alpha')).toMatchObject({ value: '100', when: '4天22时' });
    expect(view.sources.find((cell) => cell.id === 'alpha')?.cycleFill).toBeUndefined();
    expect(view.sources.find((cell) => cell.id === 'beta')).toMatchObject({
      value: '60',
      fill: 0.6,
      when: '3天',
      whenLevel: 'normal',
    });
    expect(view.sources.find((cell) => cell.id === 'beta')?.cycleFill).toBeUndefined();
    expect(view.sources.find((cell) => cell.id === 'gamma')).toMatchObject({
      value: '98',
      fill: 0.98,
      when: '6天22时',
      whenLevel: 'normal',
    });
    expect(view.sources.find((cell) => cell.id === 'gamma')?.cycleFill).toBeUndefined();
    // Fractional near-zero 5h (0.4% left) is not exhausted yet: stays on weekly 80% without cycleFill.
    expect(view.sources.find((cell) => cell.id === 'delta')).toMatchObject({
      value: '80',
      fill: 0.8,
      when: '18时',
      whenLevel: 'warn',
    });
    expect(view.sources.find((cell) => cell.id === 'delta')?.cycleFill).toBeUndefined();
    expect(view.details.delta).toMatchObject({ bigValue: '80' });
  });

  it.each([false, true])('prefers weekly exhaustion over another group 5h throttle regardless of group order on non-Antigravity plugins (reversed: %s)', (reversed) => {
    const windows = [
      { label: 'Alpha Models · weekly', remainingPercent: 90, resetsAt: NOW + 5 * DAY, windowMinutes: 10_080 },
      { label: 'Alpha Models · 5h', remainingPercent: 0, resetsAt: NOW + HOUR, windowMinutes: 300 },
      { label: 'Beta Models · weekly', remainingPercent: 0, resetsAt: NOW + 5 * DAY, windowMinutes: 10_080 },
      { label: 'Beta Models · 5h', remainingPercent: 80, resetsAt: NOW + 2 * HOUR, windowMinutes: 300 },
    ];
    const source = pluginEngineSource(
      { key: 'multi:tie', providerId: 'acp-plugin:multi:tie', name: 'MultiPool' },
      { updatedAt: NOW, windows: reversed ? [...windows].reverse() : windows },
      NOW,
    );
    const view = buildMenubarView(input([source]));
    expect(view.sources[0]).toMatchObject({ value: '0', fill: 0, when: '5d', resetsAtMs: NOW + 5 * DAY });
    expect(view.sources[0]?.cycleFill).toBeUndefined();
  });

  it('shows 0% usable with weekly cycleFill upper layer when 5h is exhausted and keeps reset action on detail', () => {
    const blocked = codex('alpha', 0, {
      resetCredits: { count: 1, earliestExpiryMs: NOW + 5 * DAY },
      windows: [
        { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'week', usedPercent: 40, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      ],
    });
    const view = buildMenubarView(input([blocked]));
    expect(view.sources[0]).toMatchObject({ value: '0', fill: 0, cycleFill: 0.6 });
    expect(view.details.alpha).toMatchObject({ bigValue: '0', action: { kind: 'open-settings' } });
  });

  it('draws cycleFill only when a short (<=6h) window is exhausted at 0%, capped by remaining cycle limits', () => {
    const cell = (source: MenubarSubscriptionInput) => buildMenubarView(input([source])).sources[0];
    // A monthly limit below the weekly one is the cycle itself: no recovery waterline.
    const cappedByMonth = cell(codex('alpha', 0, {
      windows: [
        { kind: 'week', usedPercent: 20, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
        { kind: 'period', usedPercent: 80, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200 },
      ],
    }));
    expect(cappedByMonth).toMatchObject({ value: '20', fill: 0.2, when: '12d', whenLevel: 'normal' });
    expect(cappedByMonth.cycleFill).toBeUndefined();
    // 5h=0% on a monthly plan without a weekly window: the 5h reset opens up to what the month holds.
    expect(cell(codex('beta', 0, {
      windows: [
        { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'period', usedPercent: 30, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200 },
      ],
    }))).toMatchObject({ value: '0', fill: 0, cycleFill: 0.7, when: '2h', whenLevel: 'normal' });
    // Healthy 5h (10% left) on a monthly plan stays on monthly 70% with no hatched waterline.
    const healthyShortMonthly = cell(codex('beta-healthy', 0, {
      windows: [
        { kind: 'session', usedPercent: 90, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'period', usedPercent: 30, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200 },
      ],
    }));
    expect(healthyShortMonthly).toMatchObject({ value: '70', fill: 0.7, when: '12d', whenLevel: 'normal' });
    expect(healthyShortMonthly.cycleFill).toBeUndefined();
    // A weekly reset within the hour is not a 5h throttle: no hatched waterline on the tube.
    const imminentWeekly = cell(codex('gamma', 0, {
      windows: [
        { kind: 'week', usedPercent: 95, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
        { kind: 'period', usedPercent: 60, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200 },
      ],
    }));
    expect(imminentWeekly).toMatchObject({ value: '5', when: '1h' });
    expect(imminentWeekly.cycleFill).toBeUndefined();
  });

  it('names when a nearly empty source resets', () => {
    const low = codex('alpha', 92, {
      windows: [{ kind: 'session', usedPercent: 92, resetsAtMs: NOW + 3 * HOUR + 5 * 60_000, windowMinutes: 300 }],
    });
    const view = buildMenubarView(input([low, codex('beta', 20)]));
    expect(view.sources.find((cell) => cell.id === 'alpha')).toMatchObject({ when: '3h 5m', whenLevel: 'normal', level: 'error' });
    expect(view.headlineSecondary).toBe('alpha resets in 3h 5m.');
    expect(view.headlineAlert).toBe(true);
  });

  it('ripples only the tubes of sources a running task draws on', () => {
    const view = buildMenubarView(input([codex('alpha', 50, { consuming: true }), codex('beta', 20)]));
    expect(view.sources.map((cell) => [cell.id, cell.active])).toEqual([
      ['alpha', true],
      ['beta', false],
    ]);
    // Nothing is low, so the headline carries no warning mark.
    expect(view.headlineAlert).toBe(false);
  });

  // #14976: an independently authorized account is visible but cannot guide model use.
  it('shows Bailian quota without recommending it, starting tasks, or animating consumption', () => {
    const bailian = codex('personal', 10, { family: 'bailian-personal', brand: 'Bailian Token Plan', consuming: true });
    const view = buildMenubarView(input([bailian, codex('usable', 40)]));
    expect(view.sources.find(cell => cell.id === bailian.id)).toMatchObject({
      value: '90', resetsAtMs: NOW + 3 * DAY, active: false, emphasized: false,
    });
    expect(view.headlinePrimary).toBe('usable has the most left.');
    expect(view.details.personal.action).toEqual({ kind: 'open-settings' });
    expect(view.details.usable.action).toEqual({ kind: 'new-task', providerId: 'codex-usable' });
    const emptyBailian = { ...bailian, windows: [{ ...bailian.windows[0]!, usedPercent: 100 }] };
    expect(buildMenubarView(input([emptyBailian])).headlineAlert).toBe(false);
    // Used up, it is still not something Cindy runs on: no quota alert either way.
    expect(buildMenubarView(input([emptyBailian])).quotaAlert).toBeUndefined();
    expect(buildMenubarView(input([emptyBailian, codex('usable', 40)])).quotaAlert).toBeUndefined();
    expect(isLowOnEverything(input([emptyBailian]))).toBe(false);
  });

  // Rule: docs/design-rules/macos-menu-bar-quota.md, usage page (no note under the models or tasks
  // list since the token-first update; which devices "All devices" covers is the tooltip of the
  // scope caption; owner decision 2026-12-05). Real entry: buildMenubarView → usage.scopes, which
  // the Mac usage page and the Windows card draw as they come. Gap: nothing read the note, and the
  // device list was a line under the page, one entry per device. Minimal failing input: two
  // devices in the all-devices scope. Tier: unit.
  it('leaves no note under the usage list and names the devices in a separate tooltip', () => {
    const data = input([]);
    data.usage.scopes.all = { ...data.usage.scopes.all, devices: [
      { name: 'Mac', isSelf: true, syncedAtMs: null }, { name: 'iMac', isSelf: false, syncedAtMs: null },
    ] };
    const { all, local } = buildMenubarView(data).usage.scopes;
    expect(all.note).toBe('');
    expect(all.devicesNote).toBe('All devices = this Mac (live) + iMac (not synced yet).');
    expect(local.note).toBe('');
    expect(local.devicesNote).toBeUndefined();
  });

  it('localizes the headline', () => {
    const view = buildMenubarView(input([codex('alpha', 80), codex('beta', 20)], { locale: 'zh-CN' }));
    expect(view.headlinePrimary).toBe('beta 余量最足。');
  });

  // Rule: docs/design-rules/macos-menu-bar-quota.md, "Quota alert" (owner decisions 2026-12-04 &
  // 2026-12-05: no all-clear, no "running low", and no partial "{n} used up" pill because each
  // tube's own 0% and red glow already show it; only total exhaustion — "Everything is used up" or
  // "Subscriptions are used up" — raises the alert pill). Real entry: buildMenubarView → `quotaAlert`.
  // Tier: unit.
  it.each([
    { name: 'running low, none used up', sources: () => [codex('alpha', 80), codex('beta', 95), codex('gamma', 20)], alert: undefined },
    { name: 'one used up beside one running low', sources: () => [codex('alpha', 100), codex('beta', 95), codex('gamma', 20)], alert: undefined },
    { name: 'one used up beside healthy', sources: () => [codex('alpha', 100), codex('beta', 20)], alert: undefined },
    { name: 'one used up, reset unknown beside healthy', sources: () => [codex('alpha', 100, { windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: null, windowMinutes: 10_080 }] }), codex('beta', 20)], alert: undefined },
    { name: 'all fine', sources: () => [codex('alpha', 69), codex('beta', 20)], alert: undefined },
    { name: 'credits in reserve', sources: () => [codex('alpha', 100, { credits: 500 }), codex('beta', 20)], alert: undefined },
    { name: 'offline reading', sources: () => [codex('alpha', 20), codex('beta', 100, { lastSeenAtMs: NOW - HOUR })], alert: undefined },
    { name: 'empty window backed by a balance', sources: () => [codex('alpha', 100, { windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: null, windowMinutes: 10_080 }], balances: [{ currency: 'USD', amount: 5 }] })], alert: undefined },
    { name: 'balance only', sources: () => [codex('alpha', 100), cindyBalance()], alert: { level: 'error', badge: 'Subscriptions are used up', detail: 'Your Cindy balance still works.' } },
    { name: 'nothing left', sources: () => [codex('alpha', 100)], alert: { level: 'error', badge: 'Everything is used up', detail: 'Codex · alpha resets in 3 days.' } },
    { name: 'nothing left, soonest reset on an unreachable computer', sources: () => [codex('alpha', 100), codex('beta', 100, { lastSeenAtMs: NOW - HOUR, windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: NOW + DAY, windowMinutes: 10_080 }] })], alert: { level: 'error', badge: 'Everything is used up', detail: 'Codex · alpha resets in 3 days.' } },
    { name: 'not read yet', sources: () => [codex('alpha', 0, { windows: [] })], alert: undefined },
  ])('raises the quota alert for the flat row only when all quota or subscriptions are exhausted: $name', ({ sources, alert }) => {
    expect(buildMenubarView(input(sources())).quotaAlert).toEqual(alert);
  });

  it('localizes the quota alert', () => {
    expect(buildMenubarView(input([codex('alpha', 100), codex('beta', 100)], { locale: 'zh-CN' })).quotaAlert)
      .toEqual({ level: 'error', badge: '余量都用完了', detail: 'Codex · alpha 3 天后重置。' });
  });
});

describe('isLowOnEverything', () => {
  it('is true only when every readable source is nearly empty', () => {
    expect(isLowOnEverything(input([codex('alpha', 95), codex('beta', 99)]))).toBe(true);
    expect(isLowOnEverything(input([codex('alpha', 95), codex('beta', 50)]))).toBe(false);
  });

  it('ignores sources it cannot read and stays quiet with nothing known', () => {
    const unread = codex('alpha', 0, { windows: [] });
    expect(isLowOnEverything(input([unread]))).toBe(false);
  });

  it('reads the cycle: a 5h window that reopens within hours is not running low', () => {
    const windows = (weekUsed: number): MenubarSubscriptionInput['windows'] => [
      { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
      { kind: 'week', usedPercent: weekUsed, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
    ];
    expect(isLowOnEverything(input([codex('alpha', 0, { windows: windows(40) })]))).toBe(false);
    expect(isLowOnEverything(input([codex('alpha', 0, { windows: windows(95) })]))).toBe(true);
  });
});

describe('menubar strings', () => {
  it('fills known placeholders and leaves unknown ones visible', () => {
    expect(fillTemplate('{{a}} and {{b}}', { a: 1 })).toBe('1 and {{b}}');
  });

  it('picks plural variants by count', () => {
    const table: Record<string, string> = { 'menubar.x_one': 'one item', 'menubar.x_other': '{{count}} items' };
    const t = createMenubarTranslate('en', (key) => table[key] ?? null);
    expect(t('x', { count: 1 })).toBe('one item');
    expect(t('x', { count: 3 })).toBe('3 items');
    expect(t('missing')).toBe('menubar.missing');
  });

  it('sends plural families to the helper with both forms', () => {
    const table: Record<string, string> = { 'menubar.ui.n_one': 'a', 'menubar.ui.n_other': 'b', 'menubar.ui.plain': 'p' };
    const strings = buildMenubarUiStrings(['n_one', 'n_other', 'plain'], (key) => table[key] ?? null, 'en');
    expect(strings).toEqual({ n: 'b', n_one: 'a', n_other: 'b', plain: 'p' });
  });

  it('never takes a fallback-locale singular for locales without one', () => {
    const raw = (key: string) => rawMainString(key, 'zh-CN');
    const strings = buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'zh-CN');
    expect(strings.updatedMinutes_one).toBe(strings.updatedMinutes_other);
    expect(strings.updatedMinutes_one).not.toMatch(/Updated/);
  });

  it('sends the localized usage history auxiliary label to the panel', () => {
    const raw = (key: string) => rawMainString(key, 'zh-CN');
    const label = raw('usageHistory.auxiliary.label');
    expect(label).toBeTruthy();
    expect(buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'zh-CN')['harness.auxiliary']).toBe(label);
  });
});

// Unit: new monthly Kimi limits must remain monthly in the actual native-panel VM.
it('projects Kimi monthly windows as remaining percentages with their real period label', () => {
  const view = buildMenubarView(input([codex('kimi', 0, {
    family: 'kimi', brand: 'Kimi Code', account: null, plan: null,
    windows: [{ kind: 'period', label: 'limit_month_code', usedPercent: 35, resetsAtMs: null, windowMinutes: 0 }],
  })]));
  expect(view.sources[0]).toMatchObject({ value: '65', valueUnit: '%', fill: 0.65 });
  expect(JSON.stringify(view.details.kimi)).toContain('Monthly Coding');
});

it('projects OpenCode Go rolling and monthly windows under its own provider', () => {
  const view = buildMenubarView(input([codex('opencode', 0, {
    family: 'opencode-go', logoSvg: familyLogo('opencode-go'), brand: 'OpenCode Go', account: null, plan: null,
    windows: [
      { kind: 'session', usedPercent: 30, resetsAtMs: NOW + 2 * 60 * 60_000, windowMinutes: 300 },
      { kind: 'period', label: 'monthly', usedPercent: 10, resetsAtMs: NOW + 20 * DAY, windowMinutes: 0 },
    ],
  })]));
  expect(view.sources[0]).toMatchObject({ id: 'opencode', name: 'OpenCode Go', value: '90', valueUnit: '%' });
  expect(view.sources[0]?.cycleFill).toBeUndefined();
  expect(JSON.stringify(view.details.opencode)).toContain('Monthly Total');
});

// iPhone widgets show the panel's tubes only: rows without a level stay out, and the reset
// time travels with each tube so the widget can keep the countdown current between refreshes.
describe('buildUsageWidgetSnapshot', () => {
  it('keeps measured sources in panel order with their logo and reset time', () => {
    const payg: MenubarSourceInput = { kind: 'payg', id: 'glm', providerId: 'glm', logoSvg: '', name: 'GLM', billing: 'api' };
    const view = buildMenubarView(input([codex('alpha', 30), payg, codex('beta', 95)]));
    const snapshot = buildUsageWidgetSnapshot(view, NOW, (key) => rawMainString(key, 'en'));
    expect(snapshot?.sources.map((s) => [s.id, s.logo, s.value, s.level, s.resetsAtMs])).toEqual([
      ['alpha', 'codex', '70', 'normal', NOW + 3 * DAY],
      ['beta', 'codex', '5', 'error', NOW + 3 * DAY],
    ]);
    expect(snapshot?.usage.days).toHaveLength(30);
    expect(snapshot?.usage.days.at(-1)).toBe(view.usage.days.at(-1));
    expect(snapshot?.strings['durationShort.daysHours']).toContain('{{d}}');
  });

  it('carries a period quota reset so the widget counts it down like the subscriptions', () => {
    const quota: MenubarSourceInput = {
      kind: 'balance', id: 'cindy', logoSvg: MENUBAR_CINDY_LOGO, available: 20, fullAmount: 40, burnPerDay: null,
      observedAtMs: NOW, currency: 'USD', quota: { resetsAtMs: NOW + DAY, todaySpend: null },
    };
    const view = (source: MenubarSourceInput) => buildMenubarView(input([source]));
    const snapshot = buildUsageWidgetSnapshot(view(quota), NOW, () => null);
    expect(snapshot?.sources[0]).toMatchObject({ logo: 'cindy', resetsAtMs: NOW + DAY });
    // A lone source is drawn as the panel's detail ring.
    expect(snapshot?.sources[0].detail).toMatchObject({ bigValue: view(quota).details.cindy.bigValue, rings: [{ fraction: 0.5 }] });
  });

  it('has nothing to show behind the sign-in gate', () => {
    const view = buildMenubarView({ ...input([]), gate: 'sign-in' });
    expect(buildUsageWidgetSnapshot(view, NOW, () => null)).toBeNull();
  });
});

// Shared quota details are read-only and must not offer a local task on the host's provider id.
it('shows the account-wide sharing notice and no local subscription management actions', () => {
  const source = codex('share:one', 54, {
    family: 'shared', account: null, brand: 'Claude', plan: 'Shared',
    shared: { label: 'Claude', note: 'Account-wide allowance' },
  });
  const view = buildMenubarView(input([source]));
  expect(view.sources[0]).toMatchObject({ value: '46', name: 'Claude' });
  expect(view.details[source.id]).toMatchObject({ plan: 'Shared', saySecondary: 'Account-wide allowance', action: { kind: 'open-app' } });
  expect(view.details[source.id].facts.some(fact => /credits|resets left/i.test(fact.label))).toBe(false);
});

// Equal provider labels must remain distinguishable by the names already present in the
// received-share directory; anonymous quota account identity stays undisclosed.
it('distinguishes shares of the same provider by their sharers', () => {
  const sources = ['dash', 'Chris'].map(name => codex(`share:${name}`, 18, {
    family: 'shared', account: null, brand: 'Anthropic', plan: 'Shared',
    shared: { label: name, ownerName: name, note: 'Account-wide allowance' },
  }));
  const view = buildMenubarView(input(sources));
  expect(view.sources.map(source => source.name)).toEqual(['dash', 'Chris']);
  expect(view.details['share:dash'].title).toBe('dash · Anthropic');
  expect(view.details['share:Chris'].title).toBe('Chris · Anthropic');
  expect(view.details['share:dash'].facts).toContainEqual(expect.objectContaining({ label: 'Shared by dash' }));
});

// Unit regression: new share identity bypassed the existing privacy setting in native
// cells/headlines/manage/detail facts. Exercise both detail branches and legacy label-only input.
it.each(['ready', 'no-windows', 'label-only'])('hides sharer identity across the native view in privacy mode (%s)', kind => {
  const source = codex('share:one', 18, {
    family: 'shared', account: null, brand: 'Anthropic', plan: 'Shared',
    shared: { label: 'Private sharer', ownerName: kind === 'label-only' ? undefined : 'Private sharer', note: 'Account-wide allowance' },
    ...(kind === 'no-windows' ? { windows: [] } : {}),
  });
  const visible = buildMenubarView(input([source]));
  expect(visible.sources[0].name).toBe('Private sharer');
  const hidden = buildMenubarView(input([source], { settings: { privacy: true } }));
  expect(hidden.sources[0].name).toBe('Anthropic');
  expect(hidden.manage.find(row => row.id === source.id)?.title).toBe('Anthropic');
  expect(hidden.details[source.id].title).toBe('Anthropic');
  expect(hidden.details[source.id].facts).toContainEqual(expect.objectContaining({ label: 'Anthropic' }));
  expect(hidden.sources[0].value).toBe(visible.sources[0].value);
  expect(JSON.stringify(hidden)).not.toContain('Private sharer');
  // Projection must not overwrite the received name or lose it when privacy is turned off.
  expect(buildMenubarView(input([source]))).toEqual(visible);
});

// Unit: plugin engines may report custom percentage windows, currency balances, or both;
// all forms must project cleanly into the menu bar panel, management rows, low-quota check,
// and the shared mobile/desktop widget snapshot. Minimal failing input: balance-only plugin
// falls through to fill=null and disappears from tubes/widgets.
describe('plugin engine menubar and widget projection', () => {
  it('renders custom window labels and balance facts for a plugin engine with windows + balance', () => {
    const source: MenubarSubscriptionInput = {
      kind: 'subscription',
      id: 'acp-plugin:dsh:dsh',
      providerId: 'acp-plugin:dsh:dsh',
      family: 'plugin',
      logoSvg: familyLogo('plugin'),
      brand: 'DeepSeek Harness',
      account: null,
      plan: null,
      windows: [
        { kind: 'custom', label: 'Pro quota', usedPercent: 25, resetsAtMs: NOW + 2 * DAY, windowMinutes: 0 },
        { kind: 'custom', label: 'Fast lane', usedPercent: 60, resetsAtMs: NOW + 3 * HOUR, windowMinutes: 0 },
      ],
      balances: [{ currency: 'CNY', amount: 42.5 }],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW - 60_000,
    };
    const view = buildMenubarView(input([source]));
    expect(view.sources[0]).toMatchObject({ id: source.id, name: 'DeepSeek Harness', value: '40', valueUnit: '%', fill: 0.4 });
    expect(view.details[source.id]).toMatchObject({
      title: 'DeepSeek Harness',
      bigValue: '40',
      bigUnit: '%',
      action: { kind: 'new-task', providerId: source.providerId },
    });
    expect(view.details[source.id].legend.map((item) => item.label)).toEqual(['Pro quota 75%', 'Fast lane 40%']);
    expect(view.details[source.id].facts).toContainEqual(expect.objectContaining({ value: '¥42.50' }));
    const widget = buildUsageWidgetSnapshot(view, NOW, () => null);
    expect(widget?.sources[0]).toMatchObject({ id: source.id, kind: 'subscription', name: 'DeepSeek Harness', monogram: 'D', value: '40', unit: '%', fill: 0.4 });
  });

  // 2026-12-06 unified dual-layer quota rule: agy-like plugins with both 5h and weekly windows
  // stay on weekly (80%) without cycleFill while 5h is healthy (>0%), and switch to 0% + weekly
  // cycleFill (0.8) only when 5h is exhausted at 0%.
  // End-to-end: pluginEngineSource -> buildMenubarView -> buildUsageWidgetSnapshot.
  it('#14509: plugin headline reads weekly while 5h is healthy and switches to 0% + cycleFill only when 5h is exhausted', () => {
    const healthy = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:agy:agy', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 40, resetsAt: NOW + 3 * HOUR, windowMinutes: 300 },
        { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: NOW + 5 * DAY, windowMinutes: 10080 },
      ] },
      NOW,
    );
    const healthyView = buildMenubarView(input([healthy]));
    expect(healthyView.sources[0]).toMatchObject({ id: healthy.id, value: '80', valueUnit: '%', fill: 0.8 });
    expect(healthyView.sources[0]?.cycleFill).toBeUndefined();
    expect(healthyView.details[healthy.id]).toMatchObject({ bigValue: '80', bigUnit: '%' });
    const healthyWidget = buildUsageWidgetSnapshot(healthyView, NOW, () => null);
    expect(healthyWidget?.sources[0]).toMatchObject({ value: '80', unit: '%', fill: 0.8 });
    expect(healthyWidget?.sources[0]?.cycleFill).toBeUndefined();

    const blocked = pluginEngineSource(
      { key: 'agy:blocked', providerId: 'acp-plugin:agy:blocked', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: NOW + 3 * HOUR, windowMinutes: 300 },
        { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: NOW + 5 * DAY, windowMinutes: 10080 },
      ] },
      NOW,
    );
    const blockedView = buildMenubarView(input([blocked]));
    expect(blockedView.sources[0]).toMatchObject({ id: blocked.id, value: '0', valueUnit: '%', fill: 0, cycleFill: 0.8 });
    expect(blockedView.details[blocked.id]).toMatchObject({ bigValue: '0', bigUnit: '%' });
    const blockedWidget = buildUsageWidgetSnapshot(blockedView, NOW, () => null);
    expect(blockedWidget?.sources[0]).toMatchObject({ value: '0', unit: '%', fill: 0, cycleFill: 0.8 });
  });

  it('#14509: plugin windows without period info still fall back to the tightest window', () => {
    const source = pluginEngineSource(
      { key: 'dsh:dsh', providerId: 'acp-plugin:dsh:dsh', name: 'DeepSeek Harness' },
      { updatedAt: NOW, windows: [
        { label: 'Pro quota', remainingPercent: 75, resetsAt: NOW + 2 * DAY },
        { label: 'Fast lane', remainingPercent: 40, resetsAt: NOW + 3 * HOUR },
      ] },
      NOW,
    );
    const view = buildMenubarView(input([source]));
    expect(view.sources[0]).toMatchObject({ value: '40', valueUnit: '%', fill: 0.4 });
  });

  // review:30 天窗口不得被当成周窗口;只有日+月窗口时主数字仍取最紧(日 5%),低额度提醒不被抑制。
  it('#14509: monthly window does not outrank the tighter daily window', () => {
    const source = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:agy:agy', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Monthly', remainingPercent: 90, resetsAt: NOW + 30 * DAY, windowMinutes: 43200 },
        { label: 'Daily', remainingPercent: 5, resetsAt: NOW + DAY, windowMinutes: 1440 },
      ] },
      NOW,
    );
    const view = buildMenubarView(input([source]));
    expect(view.sources[0]).toMatchObject({ value: '5', valueUnit: '%', fill: 0.05 });
    expect(isLowOnEverything(input([source]))).toBe(true);
  });

  // review:单池（未触发多池分组）的已分类插件保留原始标签且 5h 窗口不显示成 0 小时；跨多池 3+ 窗口进入模型池分组，同样不显示成 0 小时。
  it('#14509: detail legend keeps original plugin labels for classified windows', () => {
    const singlePool = pluginEngineSource(
      { key: 'agy:single', providerId: 'acp-plugin:agy:single', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 40, resetsAt: NOW + 3 * HOUR },
        { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: NOW + 5 * DAY },
      ] },
      NOW,
    );
    const singleView = buildMenubarView(input([singlePool]));
    expect(singleView.details[singlePool.id].groups).toBeUndefined();
    expect(singleView.details[singlePool.id].legend.map((item) => item.label)).toEqual([
      'Gemini Models · 5h 40%', 'Gemini Models · weekly 80%',
    ]);

    const multiPool = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:agy:agy', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 40, resetsAt: NOW + 3 * HOUR },
        { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: NOW + 5 * DAY },
        { label: 'Claude and GPT models · weekly', remainingPercent: 60, resetsAt: NOW + 5 * DAY },
      ] },
      NOW,
    );
    const multiView = buildMenubarView(input([multiPool]));
    expect(multiView.details[multiPool.id].groups?.map((g) => [g.label, g.value])).toEqual([
      ['Gemini', '80%'],
      ['Claude & GPT', '60%'],
    ]);
    expect(multiView.details[multiPool.id].groups?.find((g) => g.label === 'Gemini')?.legend.map((item) => item.label)).toEqual([
      'Weekly 80%', '5-hour 40%',
    ]);
  });

  it('renders a balance-only plugin engine as a filled tube and keeps it in widgets and low-quota checks', () => {
    const positive: MenubarSubscriptionInput = {
      kind: 'subscription',
      id: 'acp-plugin:gem:cli',
      providerId: 'acp-plugin:gem:cli',
      family: 'plugin',
      logoSvg: familyLogo('plugin'),
      brand: 'Gemini CLI',
      account: null,
      plan: null,
      windows: [],
      balances: [{ currency: 'USD', amount: 12.5 }],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW - 60_000,
    };
    const view = buildMenubarView(input([positive]));
    expect(view.sources[0]).toMatchObject({ id: positive.id, name: 'Gemini CLI', value: '$12.50', valueUnit: null, fill: 1, level: 'normal' });
    expect(view.details[positive.id]).toMatchObject({ bigValue: '$12.50', bigUnit: null, rings: [{ fraction: 1, color: 'ink' }] });
    expect(view.manage[0]).toMatchObject({ id: positive.id, value: '$12.50' });
    expect(isLowOnEverything(input([positive]))).toBe(false);
    const widget = buildUsageWidgetSnapshot(view, NOW, () => null);
    expect(widget?.sources[0]).toMatchObject({ id: positive.id, kind: 'subscription', value: '$12.50', unit: null, fill: 1 });

    const depleted: MenubarSubscriptionInput = { ...positive, balances: [{ currency: 'USD', amount: 0 }] };
    const depletedView = buildMenubarView(input([depleted]));
    expect(depletedView.sources[0]).toMatchObject({ value: '$0.00', fill: 0, level: 'error' });
    expect(isLowOnEverything(input([depleted]))).toBe(true);
  });

  /* 测试价值：菜单栏 snapshot.ts 此前无条件用 source.account.split('@')[0] 覆盖订阅名称，用户无法改掉邮箱前缀。
   * 真实入口：buildMenubarView -> buildUsageWidgetSnapshot（含隐私模式）。
   * 可观察结果：自定义 label 替代邮箱前缀出现在柱体标题、顶部推荐句、管理列表、详情标题与桌面小组件，详情账号栏仍保留登录邮箱并在隐私模式下脱敏。
   * 最小失败输入：account='pricky@gmail.com' 且 label='主力订阅' 的订阅输入。tier：unit。 */
  it('uses custom subscription labels instead of email prefixes and masks email-shaped labels in privacy mode', () => {
    const named = codex('openai', 22, {
      providerId: 'openai',
      account: 'pricky@gmail.com',
      label: '主力订阅',
      providerName: '主力订阅',
      pooled: true,
    });
    const view = buildMenubarView(input([named], { settings: { privacy: false } }));
    expect(view.sources[0]?.name).toBe('主力订阅');
    expect(view.headlinePrimary).toBe('主力订阅 has the most left.');
    expect(view.manage[0]?.title).toBe('主力订阅');
    expect(view.details.openai).toMatchObject({
      title: '主力订阅',
      actionLabel: 'Start a task with 主力订阅',
    });
    expect(view.details.openai.facts).toContainEqual(expect.objectContaining({ value: 'pricky@gmail.com' }));
    expect(buildUsageWidgetSnapshot(view, NOW, () => null)?.sources[0]?.name).toBe('主力订阅');

    const emailNamed = codex('openai', 22, {
      providerId: 'openai',
      account: 'pricky@gmail.com',
      label: 'work@corp.example',
      providerName: 'work@corp.example',
    });
    const privateView = buildMenubarView(input([emailNamed], { settings: { privacy: true } }));
    expect(JSON.stringify(privateView)).not.toContain('pricky@gmail.com');
    expect(JSON.stringify(privateView)).not.toContain('work@corp.example');
    expect(privateView.sources[0]?.name).toBe('w•••k@corp.example');
  });

  // Unit: multi-pool plugin engines (e.g. Antigravity Gemini + Claude & GPT × weekly/5h) previously
  // stacked 4 identical gray rings that collided with the center caption and truncated all legend items;
  // pluginEngineSource also classifies weekly/5h labels into week/session while keeping displayLabel.
  // Minimal failing input: 4 `<pool> · <period>` windows constructed via pluginEngineSource across 2 pools.
  it('groups multi-pool plugin windows into two-ring tabs and preserves widget color compatibility', () => {
    const antigravity: MenubarSubscriptionInput = {
      ...pluginEngineSource(
        { key: 'antigravity', providerId: 'acp-plugin:antigravity', name: 'Antigravity' },
        {
          updatedAt: NOW - 3 * 60_000,
          windows: [
            { label: 'Gemini Models · 5h', remainingPercent: 96, resetsAt: NOW + 4 * HOUR },
            { label: 'Gemini Models · weekly', remainingPercent: 94, resetsAt: NOW + 6 * DAY },
            { label: 'Claude and GPT models · weekly', remainingPercent: 92, resetsAt: NOW + 5 * DAY },
            { label: 'Claude and GPT models · 5h', remainingPercent: 100 },
          ],
        },
        NOW,
        'grok-bot',
      ),
      id: 'remote:grok-bot:antigravity',
      device: { id: 'grok-bot', name: 'grok-bot' },
    };
    // Verify the test exercises the real classified week/session windows emitted by pluginEngineSource.
    expect(antigravity.windows.map((window) => window.kind)).toEqual(['session', 'week', 'week', 'session']);
    const view = buildMenubarView(input([antigravity]));
    const detail = view.details[antigravity.id];
    expect(detail.defaultGroupId).toBe('claude and gpt models');
    expect(detail.groups?.map((g) => [g.label, g.value])).toEqual([
      ['Gemini', '94%'],
      ['Claude & GPT', '92%'],
    ]);
    // Top-level mirrors the tightest pool so older consumers also get a clean 2-ring view.
    expect(detail.rings).toEqual([
      { fraction: 0.92, color: 'fill' },
      { fraction: 1, color: 'fill2' },
    ]);
    expect(detail.bigValue).toBe('92');
    expect(detail.bigCaption).toBe('Weekly left');
    expect(detail.legend.map((item) => item.label)).toEqual(['Weekly 92%', '5-hour 100%']);
    // Unstarted 100% 5h window still gets a paired reset fact instead of disappearing.
    expect(detail.facts).toHaveLength(2);
    expect(detail.facts[1]).toMatchObject({ value: 'Full', sub: 'Starts on use' });
    expect(detail.footnote).toContain('grok-bot');
    // Older mobile widgets map fill2 down to ink3 and retain the active pool name in plan.
    const widget = buildUsageWidgetSnapshot(view, NOW, () => null);
    expect(widget?.sources[0].detail).toMatchObject({
      title: 'Antigravity · grok-bot',
      plan: 'Claude & GPT',
      rings: [
        { fraction: 0.92, color: 'fill' },
        { fraction: 1, color: 'ink3' },
      ],
    });

    // Standard multi-ring accounts (e.g. Claude 5h + weekly + scoped model) stay ungrouped with original shades.
    const claudeThreeRing: MenubarSubscriptionInput = {
      kind: 'subscription',
      id: 'claude-max',
      providerId: 'anthropic',
      family: 'claude',
      logoSvg: familyLogo('claude'),
      brand: 'Claude',
      account: 'kiro@example.com',
      plan: 'Max',
      windows: [
        { kind: 'session', usedPercent: 78, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'week', usedPercent: 40, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 },
        { kind: 'scoped', label: 'Sonnet', usedPercent: 20, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 },
      ],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW - 60_000,
    };
    const claudeDetail = buildMenubarView(input([claudeThreeRing])).details[claudeThreeRing.id];
    expect(claudeDetail.groups).toBeUndefined();
    expect(claudeDetail.footnote).toBeUndefined();
    expect(claudeDetail.rings.map((ring) => ring.color)).toEqual(['claude', 'claude2', 'claude3']);
  });

  it('uses the tightest long limit for each plugin group invitation', () => {
    const source = pluginEngineSource(
      { key: 'antigravity', providerId: 'acp-plugin:antigravity', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 75, resetsAt: NOW + 5 * HOUR, windowMinutes: 10_080 },
        { label: 'Gemini Models · monthly', remainingPercent: 90, resetsAt: NOW + 10 * DAY, windowMinutes: 43_200 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 92, resetsAt: NOW + 5 * DAY },
      ] },
      NOW,
    );
    const view = buildMenubarView(input([source]));
    expect(view.details[source.id].groups?.find((group) => group.label === 'Gemini')?.expiringPercent).toBe(75);
  });

  // Regression / unit: Antigravity (Google AI Ultra / Google Gemini) defaults its flat tube,
  // widget snapshot, and grouped detail defaultGroupId to Gemini Models (aligned with #15939),
  // across English and Chinese labels, local/remote/pooled sources, and even when focusModels
  // points at Claude/GPT; detail.groups still keeps both Gemini and Claude & GPT.
  it.each([
    { locale: 'en' as const, fiveHour: '5h', weekly: 'weekly', expectedWhen: '5d 20h' },
    { locale: 'zh-CN' as const, fiveHour: '5 小时', weekly: '周限', expectedWhen: '5天20时' },
  ])('defaults Antigravity flat tube, widget and detail defaultGroupId to Gemini ($locale) while keeping both detail groups', ({ locale, fiveHour, weekly, expectedWhen }) => {
    const gemini5hReset = NOW + 4 * HOUR + 25 * 60_000;
    const geminiWeekReset = NOW + 5 * DAY + 20 * HOUR;
    const claudeWeekReset = NOW + DAY + 10 * HOUR;
    const antigravity: MenubarSubscriptionInput = {
      ...pluginEngineSource(
        { key: 'agy:agy', providerId: 'acp-plugin:antigravity:agy', name: 'Google Gemini' },
        {
          updatedAt: NOW - 60_000,
          windows: [
            { label: `Gemini Models · ${fiveHour}`, remainingPercent: 98, resetsAt: gemini5hReset, windowMinutes: 300 },
            { label: `Gemini Models · ${weekly}`, remainingPercent: 95, resetsAt: geminiWeekReset, windowMinutes: 10_080 },
            { label: `Claude and GPT models · ${fiveHour}`, remainingPercent: 100, windowMinutes: 300 },
            { label: `Claude and GPT models · ${weekly}`, remainingPercent: 20, resetsAt: claudeWeekReset, windowMinutes: 10_080 },
          ],
        },
        NOW,
      ),
      plan: 'Google AI Ultra',
      focusModels: [{ id: 'claude-opus-4-6' }],
    };
    const view = buildMenubarView(input([antigravity], { locale }));
    expect(view.sources[0]).toMatchObject({
      id: antigravity.id,
      value: '95',
      valueUnit: '%',
      fill: 0.95,
      level: 'normal',
      when: expectedWhen,
      resetsAtMs: geminiWeekReset,
    });
    expect(view.sources[0]?.cycleFill).toBeUndefined();
    expect(view.sources[0]?.low).toBeUndefined();
    expect(view.statusTextByMode.lowest).toBe('95%');
    expect(isLowOnEverything(input([antigravity], { locale }))).toBe(false);

    const detail = view.details[antigravity.id]!;
    expect(detail.defaultGroupId).toBe('gemini models');
    expect(detail.bigValue).toBe('95');
    expect(detail.groups?.map((g) => [g.label, g.value])).toEqual([
      ['Gemini', '95%'],
      ['Claude & GPT', '20%'],
    ]);

    const widget = buildUsageWidgetSnapshot(view, NOW, () => null);
    expect(widget?.sources[0]).toMatchObject({
      id: antigravity.id,
      value: '95',
      unit: '%',
      fill: 0.95,
      resetsAtMs: geminiWeekReset,
      detail: expect.objectContaining({
        plan: 'Google AI Ultra · Gemini',
        bigValue: '95',
      }),
    });

    // Gemini 5h=0% switches to 0% + 5h unlock countdown + weekly cycleFill waterline even when Claude & GPT weekly is 0%.
    const throttledAgy = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:antigravity:agy', name: 'Google Gemini' },
      {
        updatedAt: NOW - 60_000,
        windows: [
          { label: `Gemini Models · ${fiveHour}`, remainingPercent: 0, resetsAt: gemini5hReset, windowMinutes: 300 },
          { label: `Gemini Models · ${weekly}`, remainingPercent: 95, resetsAt: geminiWeekReset, windowMinutes: 10_080 },
          { label: `Claude and GPT models · ${weekly}`, remainingPercent: 0, resetsAt: claudeWeekReset, windowMinutes: 10_080 },
          { label: `Claude and GPT models · ${fiveHour}`, remainingPercent: 100, windowMinutes: 300 },
        ],
      },
      NOW,
    );
    const throttledView = buildMenubarView(input([throttledAgy], { locale }));
    expect(throttledView.sources[0]).toMatchObject({
      value: '0',
      fill: 0,
      cycleFill: 0.95,
      resetsAtMs: gemini5hReset,
    });
    expect(throttledView.details[throttledAgy.id]?.defaultGroupId).toBe('gemini models');
    expect(throttledView.details[throttledAgy.id]?.bigValue).toBe('0');

    // Antigravity source without any Gemini windows gracefully falls back to surviving windows
    // across flat sources, routing (Providers tab), and widget snapshots instead of blanking out.
    const claudeOnlyAgy = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:antigravity:agy', name: 'Google Gemini' },
      {
        updatedAt: NOW - 60_000,
        windows: [
          { label: `Gemini Models · ${weekly}`, remainingPercent: 95, resetsAt: NOW - 60_000, windowMinutes: 10_080 },
          { label: `Claude and GPT models · ${fiveHour}`, remainingPercent: 100, windowMinutes: 300 },
          { label: `Claude and GPT models · ${weekly}`, remainingPercent: 20, resetsAt: claudeWeekReset, windowMinutes: 10_080 },
        ],
      },
      NOW,
    );
    const otherRoute: MenubarRouteInput = {
      kind: 'custom',
      id: 'daily',
      name: 'Daily',
      sources: [{ model: { id: 'codex-1', name: 'Codex' }, name: 'Codex', logoSvg: familyLogo('codex'), members: [{ providerId: 'openai', name: 'Codex', logoSvg: familyLogo('codex') }] }],
    };
    const fallbackView = buildMenubarView({ ...input([claudeOnlyAgy, codex('openai', 30, { providerId: 'openai' })], { locale }), routes: [otherRoute] });
    expect(fallbackView.sources[0]).toMatchObject({ value: '20', fill: 0.2, resetsAtMs: claudeWeekReset });
    expect(fallbackView.routing?.nodes['a:' + claudeOnlyAgy.id]?.cell).toMatchObject({ value: '20', fill: 0.2, resetsAtMs: claudeWeekReset });
    expect(buildUsageWidgetSnapshot(fallbackView, NOW, () => null)?.sources[0]).toMatchObject({ value: '20', fill: 0.2, resetsAtMs: claudeWeekReset });

    // Even when both pools' 5h windows have expired (leaving only 2 live weekly windows), detail
    // still groups both pools independently and defaults to Gemini.
    const twoWeeklyOnlyAgy = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:antigravity:agy', name: 'Google Gemini' },
      {
        updatedAt: NOW - 60_000,
        windows: [
          { label: `Gemini Models · ${fiveHour}`, remainingPercent: 98, resetsAt: NOW - 60_000, windowMinutes: 300 },
          { label: `Gemini Models · ${weekly}`, remainingPercent: 95, resetsAt: geminiWeekReset, windowMinutes: 10_080 },
          { label: `Claude and GPT models · ${fiveHour}`, remainingPercent: 100, resetsAt: NOW - 60_000, windowMinutes: 300 },
          { label: `Claude and GPT models · ${weekly}`, remainingPercent: 20, resetsAt: claudeWeekReset, windowMinutes: 10_080 },
        ],
      },
      NOW,
    );
    const twoWeeklyView = buildMenubarView(input([twoWeeklyOnlyAgy], { locale }));
    expect(twoWeeklyView.sources[0]).toMatchObject({ value: '95', fill: 0.95, resetsAtMs: geminiWeekReset });
    expect(twoWeeklyView.details[twoWeeklyOnlyAgy.id]?.defaultGroupId).toBe('gemini models');
    expect(twoWeeklyView.details[twoWeeklyOnlyAgy.id]?.groups?.map((g) => [g.label, g.value])).toEqual([
      ['Gemini', '95%'],
      ['Claude & GPT', '20%'],
    ]);
  });

  // Regression / unit: when a 5h window throttles below an expiring weekly window (resets within
  // 24h), the widget source must carry `cycleFill` (weekly) and `fill` (5h) while NEVER attaching
  // `unusedAtReset: true` to the 5h `resetsAtMs` (otherwise widgets paint the 5h countdown red).
  it('forwards cycleFill to widgets and does not mark 5h reset as unusedAtReset when weekly is expiring', () => {
    const throttledWithExpiringWeek: MenubarSubscriptionInput = {
      kind: 'subscription',
      id: 'claude-throttled-expiring',
      providerId: 'anthropic',
      family: 'claude',
      logoSvg: familyLogo('claude'),
      brand: 'Claude',
      account: 'alice@example.com',
      plan: 'Max',
      windows: [
        { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'week', usedPercent: 25, resetsAtMs: NOW + 5 * HOUR, windowMinutes: 10_080 },
      ],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW - 60_000,
    };
    const view = buildMenubarView(input([throttledWithExpiringWeek]));
    const source = view.sources[0]!;
    expect(source.fill).toBeCloseTo(0, 5);
    expect(source.cycleFill).toBeCloseTo(0.75, 5);
    expect(source.resetsAtMs).toBe(NOW + 2 * HOUR);
    expect(source.unusedAtReset).toBeFalsy();

    const widget = buildUsageWidgetSnapshot(view, NOW, () => null);
    expect(widget?.sources[0]).toMatchObject({
      fill: 0,
      cycleFill: 0.75,
      resetsAtMs: NOW + 2 * HOUR,
    });
    expect(widget?.sources[0].unusedAtReset).toBeFalsy();
  });
});

// Routing tree (owner request 2026-12-03; docs/design-rules/macos-menu-bar-quota.md「Routing tree」).
// 测试价值
// - 生产入口与可观察结果：buildMenubarView 的 `routing`，即面板逐层画出的管子、数字、标题与可点开的详情。
// - 规则依据：上述设计规则——合并的供应商优先、每层数字等于下一层的平均、只有「尽情用」是外层提示、
//   只读到一个账号时不画合并管、只借同名模型的引擎保留自己的管子。
// - 现有覆盖缺口：此前视图没有 `routing`，相邻用例只覆盖平铺的 `sources`。
// - 最小失败输入：见各用例的两三个来源加一条路由。
// - tier：unit（纯函数，无 I/O）。实测耗时见 PR。
describe('buildMenubarView routing tree', () => {
  const fable = { id: 'claude-fable-5-2', name: 'Fable 5.2' };
  const pooled = (id: string, providerId: string, usedPercent: number, extra: Partial<MenubarSubscriptionInput> = {}) =>
    codex(id, usedPercent, { providerId, pooled: true, account: `${id.split(':').pop()}@example.com`, plan: null, ...extra });
  const member = (providerId: string, accountId?: string, extra: Partial<MenubarRouteMemberInput> = {}): MenubarRouteMemberInput =>
    ({ providerId, ...(accountId ? { accountId } : {}), name: providerId, logoSvg: '', ...extra });
  const routed = (sources: MenubarSourceInput[], routes: MenubarRouteInput[], settings: Partial<MenubarSettings> = {}) =>
    buildMenubarView({ ...input(sources, { settings }), routes });
  const anthropicPool = [pooled('anthropic', 'anthropic', 100), pooled('anthropic:account:sub2', 'anthropic', 8)];
  const anthropicRoute: MenubarRouteInput = {
    kind: 'merged', id: 'auto:anthropic', name: 'Anthropic', members: [member('anthropic', 'default'), member('anthropic', 'sub2')],
  };

  it('keeps Qianfan visible without counting it in merged or custom routes', () => {
    const mimo = codex('mixed', 20, { providerId: 'mixed', family: 'mimo-token-plan', brand: 'MiMo' });
    const qianfan = codex('qianfan-personal:mixed', 95, {
      providerId: 'mixed', family: 'qianfan-personal', brand: 'Qianfan', plan: null,
    });
    const other = codex('other', 40, { providerId: 'other' });
    const routes: MenubarRouteInput[] = [
      { kind: 'merged', id: 'team', name: 'Team', members: [member('mixed'), member('other')] },
      { kind: 'custom', id: 'daily', name: 'Daily', sources: [
        { model: fable, name: 'MiMo', logoSvg: '', members: [member('mixed')] },
      ] },
    ];
    const baseline = routed([mimo, other], routes).routing!;
    const view = routed([mimo, qianfan, other], routes);
    expect(view.sources).toContainEqual(expect.objectContaining({ id: qianfan.id, value: '5' }));
    expect(view.routing!.nodes[`a:${qianfan.id}`]?.cell.value).toBe('5');
    for (const id of ['m:team', 'r:daily', 'r:daily/c:0']) {
      expect(baseline.nodes[id]).toBeDefined();
      expect(view.routing!.nodes[id]).toEqual(baseline.nodes[id]);
    }
  });

  it('opens on Providers: one tube averaging merged accounts beside standalone providers, with each account one layer down', () => {
    const view = routed([...anthropicPool, codex('solo', 40)], [anthropicRoute]);
    const routing = view.routing!;
    expect(routing).toMatchObject({
      defaultScope: 'merged',
      scopes: [{ id: 'merged', label: 'Providers', nodeIds: ['m:auto:anthropic', 'a:solo'], headlinePrimary: 'Codex has the most left.' }],
    });
    const merged = routing.nodes['m:auto:anthropic'];
    expect(merged).toMatchObject({
      cell: { name: 'Anthropic', value: '46', valueUnit: '%', fill: 0.46, level: 'normal', when: '3d', whenLevel: 'normal', emphasized: false, accountCount: 2 },
      subtitle: '2 accounts',
      headlinePrimary: 'Anthropic has 46% left.',
      headlineSecondary: 'sub2 has the most left.',
    });
    expect(merged.cell.expiringPercent).toBeUndefined();
    // Standalone provider keeps a single tube with its provider name when unique on the row.
    expect(routing.nodes['a:solo']).toMatchObject({ title: 'Codex', cell: { name: 'Codex' }, detailId: 'solo' });
    expect(routing.nodes['a:solo'].cell.accountCount).toBeUndefined();
    // Colliding standalone accounts of the same brand keep their account handles so they stay distinguishable.
    const colliding = routed([...anthropicPool, codex('alpha', 40), codex('beta', 20)], [anthropicRoute]).routing!;
    expect([colliding.nodes['a:alpha'].cell.name, colliding.nodes['a:beta'].cell.name]).toEqual(['alpha', 'beta']);
    // One layer down each account has its own tube, and opens the same detail as its flat tube.
    const accounts = merged.childIds.map((id) => routing.nodes[id]);
    // No tube of the tree is singled out as the one to use, not even the roomiest of a layer
    // (owner decision, 2026-12-05); the flat list below keeps its mark for the Windows card and the widgets.
    expect(accounts.map((node) => [node.cell.value, node.cell.level, node.cell.emphasized, node.detailId])).toEqual([
      ['0', 'error', false, 'anthropic'], ['92', 'normal', false, 'anthropic:account:sub2'],
    ]);
    for (const node of accounts) expect(view.details[node.detailId!]).toBeDefined();
    // Older helpers, the Windows card and the widgets keep reading the flat list.
    expect(view.sources.map((cell) => cell.id)).toEqual(['anthropic', 'anthropic:account:sub2', 'solo']);
  });

  // Rule: same document, "Quota alert" (owner decisions 2026-12-05: partial depleted/low tubes are
  // never called out in a pill because the tube's own 0% and color already show it; only total
  // exhaustion of a top-level scope raises "Everything is used up", while drilled-in layers omit
  // the pill because their breadcrumb already carries `< Providers > Name 0%`). Tier: unit.
  it('judges the quota alert on top-level scopes and omits redundant pills on drilled-in layers', () => {
    const routing = routed([...anthropicPool, codex('solo', 40)], [anthropicRoute]).routing!;
    expect(routing.scopes[0]!.quotaAlert).toBeUndefined();
    expect(routing.nodes['m:auto:anthropic'].quotaAlert).toBeUndefined();
    expect(routing.nodes['a:solo'].quotaAlert).toBeUndefined();

    const low = routed([pooled('anthropic', 'anthropic', 80), pooled('anthropic:account:sub2', 'anthropic', 75), codex('solo', 40)], [anthropicRoute]).routing!;
    expect(low.nodes['m:auto:anthropic'].cell).toMatchObject({ level: 'warn', low: true });
    expect(low.scopes[0]!.quotaAlert).toBeUndefined();
    expect(low.nodes['m:auto:anthropic'].quotaAlert).toBeUndefined();

    const emptyPool = routed([pooled('anthropic', 'anthropic', 100), pooled('anthropic:account:sub2', 'anthropic', 100), codex('solo', 40)], [anthropicRoute]).routing!;
    expect(emptyPool.scopes[0]!.quotaAlert).toBeUndefined();
    expect(emptyPool.nodes['m:auto:anthropic'].quotaAlert).toBeUndefined();

    const allEmpty = routed([pooled('anthropic', 'anthropic', 100), pooled('anthropic:account:sub2', 'anthropic', 100), codex('solo', 100)], [anthropicRoute]).routing!;
    expect(allEmpty.scopes[0]!.quotaAlert).toEqual({ level: 'error', badge: 'Everything is used up', detail: 'Anthropic resets in 3 days.' });
    expect(allEmpty.nodes['m:auto:anthropic'].quotaAlert).toBeUndefined();
  });

  // PR #15360 review (Codex, the group cell in routing.ts). Rule: same document, "Quota alert" (low
  // means not kept working by credits or the account's own balance), which a merged tube has to keep
  // one layer up. Real entry: buildMenubarView → the scope's and the node's `quotaAlert`. Tier: unit.
  it.each([
    { name: 'Codex credits', backing: { credits: 500 }, beside: () => [] },
    { name: 'its own balance', backing: { balances: [{ currency: 'USD', amount: 5 }] }, beside: () => [cindyBalance()] },
  ])('raises no alert above a used-up merged provider that $name keeps running', ({ backing, beside }) => {
    const routing = routed([pooled('anthropic', 'anthropic', 100, backing), pooled('anthropic:account:sub2', 'anthropic', 100), ...beside()], [anthropicRoute]).routing!;
    expect(routing.nodes['m:auto:anthropic'].cell).toMatchObject({ value: '0', level: 'error', reserve: false });
    expect(routing.nodes['m:auto:anthropic'].cell.low).toBeUndefined();
    expect(routing.scopes[0]!.quotaAlert).toBeUndefined();
    expect(routing.nodes['m:auto:anthropic'].quotaAlert).toBeUndefined();
  });

  // PR #15360 review (Codex, pool node ids). Contract: the native panel keeps the open layer by node
  // id across updates (`reconcileRoute`), so an id names what the tube is, never its place in the
  // list. Real entry: buildMenubarView → `routing.scopes[].nodeIds` and `nodes`. Gap: ids were only
  // read from one build. Minimal failing inputs: two unmerged pools of one provider, here and on
  // another computer, with the first down to one visible account (the second took over `p:0`), and
  // a merged provider whose first connection is switched off (the next one took `s:0`). Tier: unit.
  it('keeps the node id of a pool and of a connection when the one before it goes away', () => {
    const mini = { id: 'mini', name: 'Mac mini' };
    const pools = [...anthropicPool, pooled('remote:mini:anthropic', 'anthropic', 12, { device: mini }), pooled('remote:mini:anthropic:account:b', 'anthropic', 40, { device: mini })];
    const route: MenubarRouteInput = { kind: 'custom', id: 'daily', name: 'Daily', sources: [{ model: fable, name: 'Anthropic', logoSvg: '', members: [member('anthropic')] }] };
    const before = routed(pools, [route]).routing!;
    const after = routed(pools, [route], { hidden: ['anthropic:account:sub2'] }).routing!;
    expect(before.scopes[0]!.nodeIds).toEqual(['p:anthropic', 'p:remote:mini:anthropic']);
    expect(after.scopes[0]!.nodeIds).toEqual(['a:anthropic', 'p:remote:mini:anthropic']);
    expect(after.nodes['p:remote:mini:anthropic'].childIds).toEqual(before.nodes['p:remote:mini:anthropic'].childIds);

    const sources = [...anthropicPool, codex('solo', 20), codex('other', 40)];
    const team = (members: MenubarRouteMemberInput[]): MenubarRouteInput => ({ kind: 'merged', id: 'team', name: 'Team', members });
    const connections = [member('anthropic'), member('codex-solo'), member('codex-other')];
    const all = routed(sources, [team(connections)]).routing!.nodes['m:team'].childIds;
    expect(new Set(all).size).toBe(3);
    expect(routed(sources, [team(connections.slice(1))]).routing!.nodes['m:team'].childIds).toEqual(all.slice(1));
  });

  it('keeps Providers first without a merged provider, and reads each row of a Smart routing entry for its model', () => {
    const claude = codex('anthropic', 8, { providerId: 'anthropic', family: 'claude', brand: 'Claude', windows: [
      { kind: 'week', usedPercent: 8, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      { kind: 'scoped', label: 'Fable', usedPercent: 31, resetsAtMs: NOW + 2 * DAY, windowMinutes: 10_080 },
    ] });
    const routes: MenubarRouteInput[] = [{ kind: 'custom', id: 'daily', name: 'Daily driver', sources: [
      { model: fable, name: 'Anthropic', logoSvg: '', members: [member('anthropic', undefined, { models: [fable] })] },
      { model: { id: 'gpt-6-astra', name: 'GPT-6 Astra' }, name: 'OpenAI', logoSvg: '', members: [member('codex-solo')] },
      { model: { id: 'gone', name: 'Gone' }, name: 'Signed out', logoSvg: '', members: [member('signed-out')] },
    ] }];
    const view = routed([claude, codex('solo', 1)], routes);
    const routing = view.routing!;
    expect(routing.defaultScope).toBe('accounts');
    expect(routing.scopes.map((scope) => [scope.id, scope.label])).toEqual([['accounts', 'Providers'], ['routes', 'Smart routing']]);
    expect(routing.scopes[0]).toMatchObject({ headlinePrimary: 'Codex has the most left.', nodeIds: ['a:anthropic', 'a:solo'] });
    // The account's own tube is its weekly window (92, 3d); the Fable row reads Fable's weekly limit (69, 2d).
    expect(routing.nodes['a:anthropic'].cell).toMatchObject({ name: 'Claude', value: '92', when: '3d' });
    expect(routing.nodes['a:solo'].cell).toMatchObject({ name: 'Codex', value: '99' });
    const rows = routing.nodes['r:daily'].childIds.map((id) => routing.nodes[id]);
    expect(rows.map((node) => [node.title, node.cell.name, node.cell.value, node.cell.when])).toEqual([
      ['Fable 5.2 · Anthropic', 'Fable 5.2', '69', '2d'],
      ['GPT-6 Astra · OpenAI', 'GPT-6 Astra', '99', routing.nodes['a:solo'].cell.when],
      // A row the panel reads nothing for stays listed, out of the average: the route is the user's own list.
      ['Gone · Signed out', 'Gone', null, 'No reading'],
    ]);
    // Group nodes weight accounts by capacity (Codex Pro 10x vs Claude Pro 1x → (1*69 + 10*99)/11 = 96%),
    // show the earliest upcoming reset across their children (2d from Fable vs 3d from solo),
    // and count only measured subscription accounts (2, leaving out the unread row).
    expect(routing.nodes['r:daily']).toMatchObject({
      cell: { value: '96', when: '2d', whenLevel: 'normal', resetsAtMs: NOW + 2 * DAY, accountCount: 2 },
      subtitle: '3 models',
      headlinePrimary: 'Daily driver has 96% left.',
    });
    // The scope the user last picked in the panel wins over the default.
    expect(routed([claude, codex('solo', 1)], routes, { routingScope: 'routes' }).routing!.defaultScope).toBe('routes');
  });

  // PR #15360 review (Codex, `windowsFor`). Rule: same document, "One number per tube" (a row of a
  // custom route reads its accounts for that model only). Real entry: the collector's codexSource →
  // buildMenubarView → the row's tube and the route's average. Gap: Codex rows were only read from
  // the account's own bucket. Minimal failing input: an account with 90% left in its own bucket and
  // GPT-5.3-Codex-Spark's separate bucket used up, in a route with a row for Spark and one for
  // another model (the Spark row read 90% and the other bucket's reset). Tier: unit.
  it('reads a Codex model row from the bucket that meters that model', () => {
    const window = (usedPercent: number, days: number) => ({ usedPercent, windowMinutes: 10_080, resetsAt: (NOW + days * DAY) / 1000 });
    const account = codexSource({ id: 'openai', name: 'OpenAI' } as never, { appServerBuckets: {
      codex: { limitId: 'codex', primary: window(10, 5) },
      codex_bengalfox: { limitId: 'codex_bengalfox', limitName: 'GPT-5.3-Codex-Spark', primary: window(100, 2) },
    } } as never, NOW);
    const spark = { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark' };
    const astra = { id: 'gpt-6-astra', name: 'GPT-6 Astra' };
    const view = routed([account], [{ kind: 'custom', id: 'daily', name: 'Daily', sources: [spark, astra].map((model) => (
      { model, name: 'OpenAI', logoSvg: '', members: [member('openai', undefined, { models: [model] })] })) }]);
    const nodes = view.routing!.nodes;
    expect(nodes['r:daily'].childIds.map((id) => [nodes[id].cell.value, nodes[id].cell.when])).toEqual([['0', '2d'], ['90', '5d']]);
    expect(nodes['r:daily'].cell.value).toBe('45');
    // The account's own tube keeps reading its own bucket, as in the flat view.
    expect(view.sources.map((cell) => [cell.value, cell.when])).toEqual([['90', '5d']]);
  });

  it('keeps the whole share of an account read by two rows of a route when its quota is about to refill', () => {
    const account = codex('solo', 20, { windows: [{ kind: 'week', usedPercent: 20, resetsAtMs: NOW + 14 * HOUR, windowMinutes: 10_080 }] });
    const models = [{ id: 'gpt-6-astra', name: 'GPT-6 Astra' }, { id: 'gpt-6-nova', name: 'GPT-6 Nova' }];
    const other = codex('other', 80);
    const routing = routed([account, other], [{ kind: 'custom', id: 'daily', name: 'Daily', sources: models.map((model, index) => (
      { model, name: 'OpenAI', logoSvg: '', members: [member('codex-solo', undefined, { models: [model] }), ...(index === 0 ? [member('codex-other')] : [])] })) }]).routing!;
    expect(routing.nodes['r:daily']).toMatchObject({ cell: { value: '50', expiringPercent: 40 }, headlineExpiringPercent: 40 });
    expect(routing.nodes['r:daily'].expiringItems).toHaveLength(1);
  });

  it('counts down to the first reset that makes a throttled merged pool runnable', () => {
    const account = (id: string, usedPercent: number, hours: number) => pooled(id, 'openai', usedPercent, { windows: [
      { kind: 'week', usedPercent, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      { kind: 'session', usedPercent: 100, resetsAtMs: NOW + hours * HOUR, windowMinutes: 300 },
    ] });
    const view = routed([account('openai', 100, 1), account('openai:account:b', 20, 4)], [
      { kind: 'merged', id: 'auto:openai', name: 'OpenAI', members: [member('openai')] },
    ]);
    expect(view.routing!.nodes['m:auto:openai'].cell).toMatchObject({ value: '0', resetsAtMs: NOW + 4 * HOUR, cycleFill: 0.4 });
  });

  it.each([2, 0])('invites use-freely only when runnable, without adding a dashed waterline (%s%% 5h left)', (shortUsedHeadroom) => {
    const session = { kind: 'session' as const, usedPercent: 100 - shortUsedHeadroom, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 };
    const week = { kind: 'week' as const, usedPercent: 25, resetsAtMs: NOW + 5 * HOUR, windowMinutes: 10_080 };
    const source = codex('solo', 25, { windows: [session, week] });
    const view = routed([source], [{ kind: 'custom', id: 'daily', name: 'Daily', sources: [
      { model: fable, name: 'Codex', logoSvg: '', members: [member('codex-solo')] },
    ] }]);
    const flatItem = view.expiringItems?.[0];
    const routeItem = view.routing!.nodes['r:daily'].expiringItems?.[0];
    if (shortUsedHeadroom === 0) {
      expect(view.sources[0]?.cycleFill).toBe(0.75);
      expect(flatItem).toBeUndefined();
      expect(routeItem).toBeUndefined();
    } else {
      expect(view.sources[0]?.cycleFill).toBeUndefined();
      expect(flatItem?.cell).toMatchObject({ resetsAtMs: week.resetsAtMs, value: '75' });
      expect(flatItem?.cell.cycleFill).toBeUndefined();
      expect(routeItem?.cell).toMatchObject({ resetsAtMs: week.resetsAtMs, value: '75' });
      expect(routeItem?.cell.cycleFill).toBeUndefined();
    }
  });

  it('draws no merged tube of one: a provider read as a single account keeps that account\'s tube', () => {
    const view = routed(anthropicPool, [anthropicRoute], { hidden: ['anthropic:account:sub2'] });
    expect(view.routing).toBeUndefined();
    expect(view.sources.map((cell) => cell.id)).toEqual(['anthropic']);
  });

  it('uses the flat privacy mask in routing titles, unread rows and source details', () => {
    const providerName = 'provider-team@example.test';
    const unknownName = 'missing-team@example.test';
    const routeName = 'daily-driver@example.test';
    const mergedName = 'combined-team@example.test';
    const apiName = 'api-team@example.test';
    const sources: MenubarSourceInput[] = [
      ...anthropicPool.map((source) => ({ ...source, providerName })),
      codex('solo', 20),
      { kind: 'payg', id: 'api-1', providerId: 'api-1', logoSvg: '', name: apiName, billing: 'api' },
    ];
    const route: MenubarRouteInput = { kind: 'custom', id: 'daily', name: routeName, sources: [
      { model: fable, name: providerName, logoSvg: '', members: [member('anthropic', undefined, { name: providerName })] },
      { model: fable, name: unknownName, logoSvg: '', members: [] },
      { model: fable, name: apiName, logoSvg: '', members: [member('api-1')] },
    ] };
    const merged: MenubarRouteInput = { kind: 'merged', id: 'team', name: mergedName, members: [
      member('anthropic', undefined, { name: providerName }), member('codex-solo'),
    ] };
    const visible = routed(sources, [merged, route], { privacy: false });
    const masked = routed(sources, [merged, route], { privacy: true });
    const privateView = JSON.stringify(masked);
    for (const name of [providerName, unknownName, routeName, mergedName, apiName]) {
      expect(JSON.stringify(visible)).toContain(name);
      expect(privateView).not.toContain(name);
    }
    expect(masked.routing?.nodes['r:daily/c:0']).toMatchObject({
      title: 'Fable 5.2 · p•••m@example.test',
      headlinePrimary: 'Fable 5.2 · p•••m@example.test has 46% left.',
    });
    expect(masked.routing?.nodes['m:team/s:anthropic'].title).toBe('p•••m@example.test');
    expect(masked.details['api-1'].title).toBe('a•••m@example.test');
    expect(routed(sources, [route], { privacy: true }).routing?.nodes['p:anthropic'].title).toBe('p•••m@example.test');
  });

  it.each(['missing', 'expired'] as const)('keeps a model row unreadable when its quota window is %s', (condition) => {
    const engine = codex('plugin', 0, { family: 'plugin', windows: [
      { kind: 'week', usedPercent: 25, resetsAtMs: NOW + 5 * HOUR, windowMinutes: 10_080, models: ['another-model'] },
      ...(condition === 'expired' ? [
        { kind: 'week' as const, usedPercent: 10, resetsAtMs: NOW, windowMinutes: 10_080, models: [fable.id] },
      ] : []),
    ] });
    const view = routed([engine, codex('healthy', 40)], [{ kind: 'custom', id: 'daily', name: 'Daily', sources: [
      { model: fable, name: 'Plugin', logoSvg: '', members: [member(engine.providerId, undefined, { models: [fable] })] },
      { model: fable, name: 'Healthy', logoSvg: '', members: [member('codex-healthy', undefined, { models: [fable] })] },
    ] }]);
    expect(view.sources.find((cell) => cell.id === engine.id)?.value).not.toBeNull();
    const nodes = view.routing!.nodes;
    expect(nodes['r:daily'].cell.value).toBe('60');
    expect(nodes['r:daily/c:0']).toMatchObject({
      cell: { value: null, valueUnit: null, fill: null, when: 'No reading', whenLevel: 'normal' },
      detailId: engine.id,
    });
    expect(nodes['r:daily/c:0'].cell.accessibilityLabel).not.toContain('%');
    expect(nodes['r:daily/c:0'].cell.resetsAtMs).toBeUndefined();
    expect(nodes['r:daily'].expiringItems).toBeUndefined();
  });

  // The remote account most recently used Claude, while the open provider is Google Gemini.
  it('reads the Gemini pool for each computer, its reset, the merged total and the account detail', () => {
    const providerId = 'acp-plugin:antigravity:agy';
    const parent = { id: 'auto:antigravity', name: 'Google Gemini' };
    const sources = [{ providerId }, { providerId, agentDeviceId: 'mini' }];
    const gemini = 'gemini-4-neon';
    const routes = menubarRouteInputs({
      sourceRoutes: [{ ...parent, sources, strategy: 'expiring' }],
      routes: [gemini, fable.id].map(model => ({
        id: model, name: model, parent, strategy: 'expiring',
        candidates: sources.map(source => ({ ...source, agentKind: 'acp', model })),
      })),
    }, { providers: [], pluginEngines: [], modelName: () => null });
    const accounts = sources.map(({ agentDeviceId }, index) => {
      const account = pluginEngineSource({ key: 'agy', name: parent.name, providerId }, {
        updatedAt: NOW,
        windows: [
          { label: 'Gemini Models · weekly', models: [gemini], remainingPercent: index ? 80 : 4, resetsAt: NOW + 3 * DAY, windowMinutes: 10080 },
          { label: 'Gemini Models · 5h', models: [gemini], remainingPercent: 91, resetsAt: NOW + HOUR, windowMinutes: 300 },
          { label: 'Claude and GPT models · weekly', models: [fable.id], remainingPercent: 23, resetsAt: NOW + 5 * DAY, windowMinutes: 10080 },
        ],
      }, NOW, agentDeviceId);
      return { ...account, focusModels: [{ id: fable.id }], ...(agentDeviceId
        ? { id: 'remote:mini:' + providerId, device: { id: agentDeviceId, name: 'Mac mini' } } : {}) };
    });
    const nodes = routed(accounts, routes).routing!.nodes;
    const merged = nodes['m:auto:antigravity'];
    expect(merged.cell.value).toBe('42');
    expect(merged.childIds.map(id => nodes[id].cell.value)).toEqual(['4', '80']);
    for (const id of merged.childIds) {
      expect(nodes[id]).toMatchObject({ cell: { resetsAtMs: NOW + 3 * DAY }, detailGroupId: 'gemini models' });
    }
    const remote = accounts[1]!;
    for (const view of [routed(accounts, routes, { hidden: [accounts[0]!.id] }), routed([remote], [])]) {
      expect(view.routing?.scopes[0]?.nodeIds).toEqual(['a:' + remote.id]);
      expect(view.routing?.nodes['a:' + remote.id]).toMatchObject({
        cell: { value: '80', resetsAtMs: NOW + 3 * DAY },
        detailGroupId: 'gemini models',
      });
    }
    // Even if auto:antigravity has no child model routes yet, Gemini members still default to Gemini.
    const emptyCandidateRoutes = menubarRouteInputs({
      sourceRoutes: [{ ...parent, sources, strategy: 'expiring' }],
      routes: [],
    }, { providers: [], pluginEngines: [], modelName: () => null });
    const fallbackNodes = routed(accounts, emptyCandidateRoutes).routing!.nodes;
    expect(fallbackNodes['m:auto:antigravity'].cell.value).toBe('42');
    for (const id of fallbackNodes['m:auto:antigravity'].childIds) {
      expect(fallbackNodes[id]).toMatchObject({ cell: { resetsAtMs: NOW + 3 * DAY }, detailGroupId: 'gemini models' });
    }

    // When auto:antigravity has no child routes and an account has no live Gemini windows (only
    // Claude & GPT survives), merged leaves fall back to the account's own reading—matching flat
    // sources, widgets, and standalone Providers—while sameModelsOnly members stay strictly unread.
    const claudeWeekReset = NOW + 5 * DAY;
    const claudeOnlyLocal = pluginEngineSource({ key: 'agy', name: parent.name, providerId }, {
      updatedAt: NOW - 60_000,
      windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 95, resetsAt: NOW - 60_000, windowMinutes: 10080 },
        { label: 'Claude and GPT models · weekly', models: [fable.id], remainingPercent: 20, resetsAt: claudeWeekReset, windowMinutes: 10080 },
      ],
    }, NOW);
    const claudeOnlyRemote = {
      ...pluginEngineSource({ key: 'agy', name: parent.name, providerId }, {
        updatedAt: NOW - 60_000,
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: NOW - 60_000, windowMinutes: 10080 },
          { label: 'Claude and GPT models · weekly', models: [fable.id], remainingPercent: 20, resetsAt: claudeWeekReset, windowMinutes: 10080 },
        ],
      }, NOW, 'mini'),
      id: 'remote:mini:' + providerId,
      device: { id: 'mini', name: 'Mac mini' },
    };
    const mergedFallbackView = routed([claudeOnlyLocal, claudeOnlyRemote], emptyCandidateRoutes);
    expect(mergedFallbackView.sources.map((item) => ({ value: item.value, fill: item.fill }))).toEqual([
      { value: '20', fill: 0.2 },
      { value: '20', fill: 0.2 },
    ]);
    expect(buildUsageWidgetSnapshot(mergedFallbackView, NOW, () => null)?.sources.map((item) => ({
      value: item.value,
      fill: item.fill,
    }))).toEqual([
      { value: '20', fill: 0.2 },
      { value: '20', fill: 0.2 },
    ]);
    const mergedFallbackNodes = mergedFallbackView.routing!.nodes;
    const mergedFallback = mergedFallbackNodes['m:auto:antigravity'];
    expect(mergedFallback.cell).toMatchObject({ value: '20', fill: 0.2, resetsAtMs: claudeWeekReset });
    expect(mergedFallback.childIds.map((id) => ({
      value: mergedFallbackNodes[id].cell.value,
      fill: mergedFallbackNodes[id].cell.fill,
      resetsAtMs: mergedFallbackNodes[id].cell.resetsAtMs,
    }))).toEqual([
      { value: '20', fill: 0.2, resetsAtMs: claudeWeekReset },
      { value: '20', fill: 0.2, resetsAtMs: claudeWeekReset },
    ]);

    // Mixed merged auto:antigravity: live Gemini account still reads Gemini (80%) while an expired-
    // Gemini sibling falls back to its surviving pool (20%), instead of dropping to unreadable "—".
    const mixedFallbackNodes = routed([claudeOnlyLocal, accounts[1]!], emptyCandidateRoutes).routing!.nodes;
    expect(mixedFallbackNodes['m:auto:antigravity'].cell).toMatchObject({ value: '50', fill: 0.5 });
    expect(mixedFallbackNodes['m:auto:antigravity'].childIds.map((id) => mixedFallbackNodes[id].cell.value)).toEqual(['20', '80']);

    // A borrowed sameModelsOnly member in auto:antigravity with zero matching Google candidates must
    // remain unread rather than falling back to its unrelated Claude/GPT quota.
    const partialRoutes = menubarRouteInputs({
      sourceRoutes: [{
        ...parent,
        sources: [{ providerId }, { providerId, agentDeviceId: 'mini', sameModelsOnly: true }],
        strategy: 'expiring',
      }],
      routes: [],
    }, { providers: [], pluginEngines: [], modelName: () => null });
    const partialNodes = routed([accounts[0]!, claudeOnlyRemote], partialRoutes).routing!.nodes;
    expect(partialNodes['m:auto:antigravity'].childIds.map((id) => partialNodes[id].cell.fill)).toEqual([0.04, null]);
  });

  // A legacy peer reports only labels. Once its Gemini window expires, the surviving pool
  // must not become an account-wide weekly quota just because it is the only one left.
  it.each([
    { label: 'Claude and GPT models · weekly', expected: null },
    { label: 'Gemini Models · weekly', expected: '23' },
    { label: 'weekly', expected: '23' },
  ])('reads a lone legacy Antigravity window named "$label" for the Gemini member', ({ label, expected }) => {
    const providerId = 'acp-plugin:antigravity:agy';
    const source = pluginEngineSource({ key: 'agy', name: 'Google Gemini', providerId }, {
      updatedAt: NOW, windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 51, resetsAt: NOW, windowMinutes: 300 },
        { label, remainingPercent: 23, resetsAt: NOW + DAY, windowMinutes: 10080 },
      ],
    }, NOW);
    const remote = { ...source, id: 'remote:mini:' + providerId, device: { id: 'mini', name: 'Mac mini' } };
    const nodes = routed([codex('local', 10), remote], [{
      kind: 'merged', id: 'auto:antigravity', name: 'Google Gemini', members: [
        member('codex-local'), member(providerId, undefined, {
          agentDeviceId: 'mini', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        }),
      ],
    }]).routing!.nodes;
    const [localId, remoteId] = nodes['m:auto:antigravity'].childIds;
    expect(nodes[localId].cell.value).toBe('90');
    expect(nodes[remoteId].cell.value).toBe(expected);
    if (expected === null) expect(nodes[remoteId].cell.resetsAtMs).toBeUndefined();
  });

  it('counts an engine that lends same-named models for those models only, and leaves its own tube beside the provider', () => {
    const providerId = 'acp-plugin:antigravity:agy';
    const engine: MenubarSubscriptionInput = { ...codex(providerId, 0), providerId, family: 'plugin', brand: 'Google Gemini', windows: [
      { kind: 'week', label: 'Gemini Models', models: ['gemini-4-neon'], usedPercent: 20, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 },
      { kind: 'week', label: 'Claude and GPT models', models: [fable.id], usedPercent: 56, resetsAtMs: NOW + 14 * HOUR, windowMinutes: 10_080 },
    ] };
    const routing = routed([codex('anthropic', 50, { providerId: 'anthropic' }), engine], [{
      kind: 'merged', id: 'auto:anthropic', name: 'Anthropic',
      members: [member('anthropic'), member(providerId, undefined, { models: [fable], partial: true })],
    }]).routing!;
    expect(routing.scopes[0].nodeIds).toEqual(['m:auto:anthropic', 'a:' + providerId]);
    const provider = routing.nodes['m:auto:anthropic'];
    expect(provider.cell).toMatchObject({ value: '47', when: '14h', whenLevel: 'warn', expiringPercent: 22, resetsAtMs: NOW + 14 * HOUR });
    expect(provider.childIds.map((id) => [routing.nodes[id].cell.value, routing.nodes[id].cell.when])).toEqual([['50', '3d'], ['44', '14h']]);
    // Standalone Google Gemini tube still reads its Gemini pool beside Anthropic.
    expect(routing.nodes['a:' + providerId]).toMatchObject({ cell: { value: '80', when: '4d' } });
    // Even though the engine appears in the merged provider and beside it, the expiring quota is counted once in the scope headline.
    expect(routing.scopes[0]).toMatchObject({
      headlineSecondary: '1 quota refills soon, so use it freely.',
      headlineAlert: true,
      headlineExpiringPercent: 22,
      headlineExpiringBadge: '1 to use freely',
    });
    expect(provider.headlineExpiringBadge).toBe('1 to use freely');

    // When Antigravity has grouped pools (3+ windows), its standalone Google Gemini tube also sets
    // detailGroupId so clicking into the account opens Gemini rather than Claude & GPT.
    const groupedEngine: MenubarSubscriptionInput = { ...codex(providerId, 0), providerId, family: 'plugin', brand: 'Google Gemini', windows: [
      { kind: 'week', label: 'Gemini Models · weekly', displayLabel: 'Gemini Models · weekly', models: ['gemini-4-neon'], usedPercent: 2, resetsAtMs: NOW + 6 * DAY, windowMinutes: 10_080 },
      { kind: 'session', label: 'Gemini Models · 5h', displayLabel: 'Gemini Models · 5h', models: ['gemini-4-neon'], usedPercent: 7, resetsAtMs: NOW + 3 * HOUR, windowMinutes: 300 },
      { kind: 'week', label: 'Claude and GPT models · weekly', displayLabel: 'Claude and GPT models · weekly', models: [fable.id], usedPercent: 86, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080 },
      { kind: 'session', label: 'Claude and GPT models · 5h', displayLabel: 'Claude and GPT models · 5h', models: [fable.id], usedPercent: 10, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
    ] };
    const groupedRouting = routed([codex('anthropic', 50, { providerId: 'anthropic' }), groupedEngine], [{
      kind: 'merged', id: 'auto:anthropic', name: 'Anthropic',
      members: [member('anthropic'), member(providerId, undefined, { models: [fable], partial: true })],
    }]).routing!;
    expect(groupedRouting.nodes['a:' + providerId]).toMatchObject({
      cell: { value: '98', when: '6d' },
      detailGroupId: 'gemini models',
    });
    expect(groupedRouting.nodes['a:' + providerId].cell.cycleFill).toBeUndefined();

    // Standalone multi-account pooled Antigravity (p:...) also reads Gemini quota and sets detailGroupId on every child.
    const pooledAgy: MenubarSubscriptionInput[] = [
      { ...groupedEngine, id: providerId, pooled: true, account: 'one@example.test' },
      { ...groupedEngine, id: `${providerId}:account:sub2`, pooled: true, account: 'two@example.test' },
    ];
    const pooledRouting = routed(pooledAgy, []).routing!;
    const poolNode = pooledRouting.nodes['p:' + providerId];
    expect(poolNode.cell).toMatchObject({ value: '98', when: '6d' });
    expect(poolNode.childIds).toHaveLength(2);
    for (const childId of poolNode.childIds) {
      expect(pooledRouting.nodes[childId]).toMatchObject({
        cell: { value: '98', when: '6d' },
        detailGroupId: 'gemini models',
      });
    }

    // A non-Antigravity lending engine keeps its default overall reading beside the merged provider.
    const customId = 'acp-plugin:router:custom';
    const customEngine: MenubarSubscriptionInput = { ...codex(customId, 0), providerId: customId, family: 'plugin', brand: 'Custom Router', windows: [
      { kind: 'week', label: 'Pool A', models: ['alpha-1'], usedPercent: 20, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 },
      { kind: 'week', label: 'Pool B', models: [fable.id], usedPercent: 56, resetsAtMs: NOW + 14 * HOUR, windowMinutes: 10_080 },
    ] };
    const customRouting = routed([codex('anthropic', 50, { providerId: 'anthropic' }), customEngine], [{
      kind: 'merged', id: 'auto:anthropic', name: 'Anthropic',
      members: [member('anthropic'), member(customId, undefined, { models: [fable], partial: true })],
    }]).routing!;
    expect(customRouting.nodes['a:' + customId]).toMatchObject({ cell: { value: '44', when: '14h' } });
    expect(customRouting.nodes['a:' + customId].detailGroupId).toBeUndefined();
    expect(customRouting.scopes[0].headlineExpiringBadge).toBe('1 to use freely');
  });

  it('shows the earliest use-freely time with the model-picker pie, and the next reset time otherwise', () => {
    const openai = [
      pooled('openai', 'openai', 1, { windows: [{ kind: 'week', usedPercent: 1, resetsAtMs: NOW + 6 * DAY, windowMinutes: 10_080 }] }),
      pooled('openai:account:b', 'openai', 14, { windows: [{ kind: 'week', usedPercent: 14, resetsAtMs: NOW + 20 * HOUR, windowMinutes: 10_080 }] }),
    ];
    const routing = routed(openai, [{ kind: 'merged', id: 'auto:openai', name: 'OpenAI', members: [member('openai', 'default'), member('openai', 'b')] }]).routing!;
    // Equal-weight 2-account pool: 99% + 86% → 93% total; account b's 86% expiring = 43% of full pool capacity.
    expect(routing.nodes['m:auto:openai']).toMatchObject({
      cell: { value: '93', level: 'normal', when: '20h', whenLevel: 'warn', resetsAtMs: NOW + 20 * HOUR, unusedAtReset: true, expiringPercent: 43 },
      headlineSecondary: '1 quota refills soon, so use it freely.', headlineAlert: true, headlineExpiringPercent: 43,
    });
    expect(routing.nodes['m:auto:openai'].childIds.map((id) => routing.nodes[id].cell.expiringPercent)).toEqual([undefined, 86]);
    expect(routing.scopes[0]).toMatchObject({ headlineSecondary: '1 quota refills soon, so use it freely.', headlineAlert: true, headlineExpiringPercent: 43 });

    // Without expiring-unused quota, a depleted account's earliest replenish time surfaces on the group in neutral ink.
    const refilling = [
      pooled('anthropic', 'anthropic', 100, { windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: NOW + 2 * DAY, windowMinutes: 10_080 }] }),
      pooled('anthropic:account:sub2', 'anthropic', 100, { windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: NOW + 6 * HOUR + 50 * 60_000, windowMinutes: 10_080 }] }),
    ];
    const refillRouting = routed(refilling, [anthropicRoute]).routing!;
    expect(refillRouting.nodes['m:auto:anthropic'].cell).toMatchObject({
      value: '0', when: '6h 50m', whenLevel: 'normal', resetsAtMs: NOW + 6 * HOUR + 50 * 60_000,
    });
    expect(refillRouting.nodes['m:auto:anthropic'].cell.expiringPercent).toBeUndefined();
  });

  it('appends the remote computer name to a remote connection inside a merged provider', () => {
    const remote = [
      pooled('remote:mini:anthropic', 'anthropic', 12, { device: { id: 'mini', name: 'Mac mini' }, account: null, plan: 'Ultra' }),
      pooled('remote:mini:anthropic:account:b', 'anthropic', 0, { device: { id: 'mini', name: 'Mac mini' }, account: null, plan: 'Max 5×' }),
    ];
    const routing = routed([...anthropicPool, ...remote], [{
      kind: 'merged', id: 'auto:anthropic', name: 'Anthropic',
      members: [
        member('anthropic', 'default', { name: 'Anthropic' }),
        member('anthropic', 'sub2', { name: 'Anthropic' }),
        member('anthropic', undefined, { agentDeviceId: 'mini', name: 'Anthropic' }),
      ],
    }]).routing!;
    const sources = routing.nodes['m:auto:anthropic'].childIds.map((id) => routing.nodes[id]);
    expect(sources.map((node) => [node.cell.name, node.title, node.cell.accountCount])).toEqual([
      ['Anthropic', 'Anthropic', 2],
      ['Mac mini', 'Anthropic · Mac mini', 2],
    ]);
    expect(routing.nodes['m:auto:anthropic'].cell.accountCount).toBe(4);
    expect(routing.nodes['m:auto:anthropic'].headlineSecondary).toBe('Anthropic · Mac mini has the most left.');
  });

  it('populates unified compact flat header fields and expiring pill metadata without routes', () => {
    const own = codex('own', 20, { windows: [{ kind: 'week', usedPercent: 20, resetsAtMs: NOW + 18 * HOUR, windowMinutes: 10_080 }] });
    const shared = codex('shared', 10, {
      shared: { label: 'Alex', note: 'Shared' },
      windows: [{ kind: 'week', usedPercent: 10, resetsAtMs: NOW + 10 * HOUR, windowMinutes: 10_080 }],
    });
    const calm = codex('calm', 40, { windows: [{ kind: 'week', usedPercent: 40, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 }] });
    // 8% left four hours before the reset is as good as used up: no pill, no colored countdown (owner report 2026-12-04).
    const drained = codex('drained', 92, { windows: [{ kind: 'week', usedPercent: 92, resetsAtMs: NOW + 4 * HOUR, windowMinutes: 10_080 }] });
    const view = buildMenubarView(input([own, shared, calm, drained]));
    expect(view.routing).toBeUndefined();
    expect(view.providersLabel).toBe('Providers');
    expect(view.expiringLabel).toBe('Use freely');
    // 3 equal-tier own accounts (shared excluded): own's 80% expiring = 27% of total own capacity.
    expect(view.headlineExpiringPercent).toBe(27);
    expect(view.headlineExpiringBadge).toBe('1 to use freely');
    expect(view.headlineExpiringDetail).toBe('1 quota refills soon, so use it freely.');
    expect(view.expiringItems).toHaveLength(1);
    expect(view.expiringItems?.[0]).toMatchObject({
      id: 'own',
      title: 'Codex · own',
      detailId: 'own',
      resetsAtMs: NOW + 18 * HOUR,
      cell: { value: '80', expiringPercent: 80, whenLevel: 'warn' },
    });
    expect(view.sources.find((cell) => cell.id === 'own')?.expiringPercent).toBe(80);
    expect(view.sources.find((cell) => cell.id === 'shared')?.expiringPercent).toBeUndefined();
    expect(view.sources.find((cell) => cell.id === 'calm')?.expiringPercent).toBeUndefined();
    expect(view.sources.find((cell) => cell.id === 'drained')).toMatchObject({ value: '8', whenLevel: 'normal' });
    expect(view.sources.find((cell) => cell.id === 'drained')?.expiringPercent).toBeUndefined();

    const calmView = buildMenubarView(input([calm]));
    expect(calmView.providersLabel).toBe('Providers');
    expect(calmView.headlineExpiringPercent).toBeUndefined();
    expect(calmView.headlineExpiringBadge).toBeUndefined();
    expect(calmView.expiringItems).toBeUndefined();
  });

  it('carries the use-freely invitation onto the account detail page', () => {
    const week = { kind: 'week' as const, usedPercent: 20, resetsAtMs: NOW + 18 * HOUR, windowMinutes: 10_080 };
    // A short window running low on the way is no loss: the invitation still leads.
    const own = codex('own', 20, { windows: [{ kind: 'session', usedPercent: 85, resetsAtMs: NOW + HOUR, windowMinutes: 300 }, week] });
    // Nothing can be used right now: the page says so instead of inviting.
    const spent = codex('spent', 20, { windows: [{ kind: 'session', usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 300 }, week] });
    const calm = codex('calm', 40, { windows: [{ kind: 'week', usedPercent: 40, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 }] });
    const view = buildMenubarView(input([own, spent, calm]));
    expect(view.details.own).toMatchObject({
      sayPrimary: 'Weekly quota has 80% left and refills in 18 hours. Use it freely.',
      expiringPercent: 80,
      action: { kind: 'new-task', providerId: 'codex-own' },
    });
    expect(view.details.own.saySecondary).toBeNull();
    expect(view.details.spent.sayPrimary).toBe('5-hour usage is used up.');
    expect(view.details.spent.expiringPercent).toBeUndefined();
    expect(view.details.calm.expiringPercent).toBeUndefined();
    expect(view.details.calm.sayPrimary).not.toContain('freely');
  });

  it('deduplicates, urgency-sorts, and attaches detail pool ids to routing expiringItems', () => {
    const engine: MenubarSubscriptionInput = { ...codex('plugin:antigravity', 0), providerId: 'plugin:antigravity', family: 'plugin', brand: 'Antigravity', account: 'sub1@example.com', windows: [
      { kind: 'week', label: 'Gemini Models · weekly', displayLabel: 'Gemini Models · weekly', models: ['gemini-4-neon'], usedPercent: 92, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 },
      { kind: 'session', label: 'Gemini Models · 5h', displayLabel: 'Gemini Models · 5h', models: ['gemini-4-neon'], usedPercent: 10, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
      { kind: 'week', label: 'Claude and GPT models · weekly', displayLabel: 'Claude and GPT models · weekly', models: [fable.id], usedPercent: 56, resetsAtMs: NOW + 14 * HOUR, windowMinutes: 10_080 },
      { kind: 'session', label: 'Claude and GPT models · 5h', displayLabel: 'Claude and GPT models · 5h', models: [fable.id], usedPercent: 20, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
    ] };
    const laterCodex = pooled('openai:account:b', 'openai', 14, {
      account: 'dash@example.com', plan: 'Pro',
      windows: [{ kind: 'week', usedPercent: 14, resetsAtMs: NOW + 20 * HOUR, windowMinutes: 10_080 }],
    });
    const routing = routed([
      codex('anthropic', 50, { providerId: 'anthropic' }),
      engine,
      pooled('openai', 'openai', 1, { windows: [{ kind: 'week', usedPercent: 1, resetsAtMs: NOW + 6 * DAY, windowMinutes: 10_080 }] }),
      laterCodex,
    ], [
      { kind: 'merged', id: 'auto:anthropic', name: 'Anthropic', members: [member('anthropic'), member('plugin:antigravity', undefined, { models: [fable], partial: true })] },
      { kind: 'merged', id: 'auto:openai', name: 'OpenAI', members: [member('openai', 'default'), member('openai', 'b')] },
    ]).routing!;
    const items = routing.scopes[0].expiringItems ?? [];
    expect(items.map((item) => [item.id, item.title, item.subtitle, item.detailId, item.detailGroupId])).toEqual([
      ['plugin:antigravity', 'Antigravity · sub1', 'Claude & GPT', 'plugin:antigravity', 'claude and gpt models'],
      ['openai:account:b', 'Codex · dash', 'Pro', 'openai:account:b', undefined],
    ]);
    expect(routing.nodes['m:auto:anthropic'].expiringItems?.map((item) => item.id)).toEqual(['plugin:antigravity']);
    expect(routing.nodes['m:auto:openai'].expiringItems?.map((item) => item.id)).toEqual(['openai:account:b']);
  });

  it('weights merged providers by plan capacity and expresses expiring quota as pool-total percent', () => {
    const accounts = [
      pooled('anthropic', 'anthropic', 0, {
        family: 'claude', brand: 'Claude', plan: 'Max 20×',
        windows: [{ kind: 'week', usedPercent: 0, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080 }],
      }),
      pooled('anthropic:account:sub2', 'anthropic', 20, {
        family: 'claude', brand: 'Claude', plan: 'Max 5×',
        windows: [{ kind: 'week', usedPercent: 20, resetsAtMs: NOW + 12 * HOUR, windowMinutes: 10_080 }],
      }),
    ];
    const routing = routed(accounts, [anthropicRoute]).routing!;
    const merged = routing.nodes['m:auto:anthropic'];
    // Max 20× (80% weight, 100% left) + Max 5× (20% weight, 80% left expiring) → 96% total, 16% of pool expiring.
    expect(merged.cell).toMatchObject({
      value: '96',
      fill: 0.96,
      expiringPercent: 16,
      when: '12h',
      whenLevel: 'warn',
      unusedAtReset: true,
    });
    expect(merged.headlineExpiringPercent).toBe(16);
    // Child Max 5× retains its own 80% expiring reading.
    expect(routing.nodes[merged.childIds[1]!].cell.expiringPercent).toBe(80);
  });

  it('reads the live cycle both in the account tube and its route after a short window expires', () => {
    const account = pooled('anthropic', 'anthropic', 20, {
      family: 'claude', brand: 'Claude',
      windows: [
        { kind: 'session', usedPercent: 100, resetsAtMs: NOW, windowMinutes: 300 },
        { kind: 'week', usedPercent: 20, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 },
      ],
    });
    const view = routed([account, pooled('anthropic:account:sub2', 'anthropic', 20)], [anthropicRoute]);
    const routing = view.routing!;
    const merged = routing.nodes['m:auto:anthropic'];
    expect(merged.cell).toMatchObject({ value: '80', fill: 0.8, when: '3d' });
    expect(routing.nodes[merged.childIds[0]!].cell).toMatchObject({ value: '80', fill: 0.8, when: '4d' });
  });

  it('keeps multi-account merged tubes on weighted cycle capacity while any account is runnable, and enters dual-layer 5h mode only when all are 5h-blocked', () => {
    const partialBlocked = [
      pooled('anthropic', 'anthropic', 20, {
        family: 'claude', brand: 'Claude', plan: 'Max 20×',
        windows: [
          { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
          { kind: 'week', usedPercent: 20, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 },
        ],
      }),
      pooled('anthropic:account:sub2', 'anthropic', 20, {
        family: 'claude', brand: 'Claude', plan: 'Max 20×',
        windows: [
          { kind: 'session', usedPercent: 20, resetsAtMs: NOW + 3 * HOUR, windowMinutes: 300 },
          { kind: 'week', usedPercent: 20, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080 },
        ],
      }),
    ];
    const partialRouting = routed(partialBlocked, [anthropicRoute]).routing!;
    const partialMerged = partialRouting.nodes['m:auto:anthropic'];
    // While any account is runnable, merged tube stays on cycle capacity (80%) and counts down
    // to the earliest weekly refill (4d, NOT the child's 2h 5h reset); because 4d > 5h, no recovery
    // waterline is shown so normal distant weekly resets stay clean empty glass.
    expect(partialMerged.cell).toMatchObject({
      value: '80',
      fill: 0.8,
      when: '4d',
      whenLevel: 'normal',
      level: 'normal',
    });
    expect(partialMerged.cell.cycleFill).toBeUndefined();
    // Individual 5h-blocked child still displays dual-layer 0% + 0.80 cycleFill with neutral 5h countdown.
    expect(partialRouting.nodes[partialMerged.childIds[0]!].cell).toMatchObject({
      value: '0', fill: 0, cycleFill: 0.8, when: '2h', whenLevel: 'normal',
    });
    expect(partialRouting.nodes[partialMerged.childIds[0]!].cell.unusedAtReset).toBeUndefined();

    const allBlocked = [
      pooled('anthropic', 'anthropic', 20, {
        family: 'claude', brand: 'Claude', plan: 'Max 20×',
        windows: [
          { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 1 * HOUR, windowMinutes: 300 },
          { kind: 'week', usedPercent: 20, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 },
        ],
      }),
      pooled('anthropic:account:sub2', 'anthropic', 40, {
        family: 'claude', brand: 'Claude', plan: 'Max 20×',
        windows: [
          { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
          { kind: 'week', usedPercent: 40, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080 },
        ],
      }),
    ];
    const allView = routed(allBlocked, [anthropicRoute]);
    const allRouting = allView.routing!;
    const allMerged = allRouting.nodes['m:auto:anthropic'];
    expect(allMerged.cell).toMatchObject({
      value: '0',
      fill: 0,
      cycleFill: 0.7,
      level: 'error',
      when: '1h',
      whenLevel: 'normal',
    });
    expect(allMerged.cell.unusedAtReset).toBeUndefined();
    expect(allRouting.scopes[0]!.quotaAlert).toBeUndefined();
    expect(allView.quotaVerdict).toEqual({ text: 'anthropic resets in 1 hour', level: 'normal', detail: null, count: '2 accounts' });
    expect(allView.sources.map(({ fill, cycleFill, low }) => [fill, cycleFill, low])).toEqual([[0, 0.8, undefined], [0, 0.6, undefined]]);
    const withWallet = routed([...allBlocked, cindyBalance()], [anthropicRoute]);
    expect(withWallet.routing!.scopes[0]!.quotaAlert).toBeUndefined();
    expect(withWallet.quotaAlert).toBeUndefined();
    expect(withWallet.headlineSecondary).not.toContain('Subscriptions are used up');
    expect(withWallet.quotaVerdict).toEqual({ text: 'Your Cindy balance still works.', level: 'normal', detail: 'anthropic resets in 1 hour', count: '3 accounts' });
    const flat = buildMenubarView(input(allBlocked));
    expect(flat.quotaAlert).toBeUndefined();
    expect(flat.headlinePrimary).not.toContain('Everything is used up');
    expect(flat.headlineAlert).toBe(false);
  });

  it('omits cycleFill for non-throttled weekly resets regardless of reset distance', () => {
    const distantWeekly = [
      pooled('anthropic', 'anthropic', 100, {
        family: 'claude', brand: 'Claude', plan: 'Max 20×',
        windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080 }],
      }),
      pooled('anthropic:account:sub2', 'anthropic', 100, {
        family: 'claude', brand: 'Claude', plan: 'Max 5×',
        windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: NOW + 1 * DAY, windowMinutes: 10_080 }],
      }),
    ];
    const distantRouting = routed(distantWeekly, [anthropicRoute]).routing!;
    expect(distantRouting.nodes['m:auto:anthropic'].cell).toMatchObject({
      value: '0',
      fill: 0,
      when: '1d',
      whenLevel: 'normal',
    });
    expect(distantRouting.nodes['m:auto:anthropic'].cell.cycleFill).toBeUndefined();
    expect(distantRouting.nodes[distantRouting.nodes['m:auto:anthropic'].childIds[0]!].cell.cycleFill).toBeUndefined();

    const imminentWeekly = [
      pooled('anthropic', 'anthropic', 100, {
        family: 'claude', brand: 'Claude', plan: 'Max 20×',
        windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080 }],
      }),
      pooled('anthropic:account:sub2', 'anthropic', 100, {
        family: 'claude', brand: 'Claude', plan: 'Max 5×',
        windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: NOW + 3 * HOUR, windowMinutes: 10_080 }],
      }),
    ];
    const imminentRouting = routed(imminentWeekly, [anthropicRoute]).routing!;
    expect(imminentRouting.scopes[0]!.quotaAlert?.badge).toBe('Everything is used up');
    // Weekly resets (even within 5h) are not 5h rate-limits: keep bars clean without cycleFill.
    expect(imminentRouting.nodes['m:auto:anthropic'].cell).toMatchObject({
      value: '0',
      fill: 0,
      when: '3h',
      whenLevel: 'normal',
    });
    expect(imminentRouting.nodes['m:auto:anthropic'].cell.cycleFill).toBeUndefined();
    expect(imminentRouting.nodes[imminentRouting.nodes['m:auto:anthropic'].childIds[1]!].cell).toMatchObject({
      value: '0',
      fill: 0,
      when: '3h',
    });
    expect(imminentRouting.nodes[imminentRouting.nodes['m:auto:anthropic'].childIds[1]!].cell.cycleFill).toBeUndefined();
    expect(imminentRouting.nodes[imminentRouting.nodes['m:auto:anthropic'].childIds[0]!].cell.cycleFill).toBeUndefined();
  });
});

// All models tab (owner request 2026-12-06; docs/design-rules/macos-menu-bar-quota.md「两个页签」).
// 测试价值
// - 生产入口与可观察结果：buildMenubarView 的 `routing.allModels`（原生面板据此多画「所有模型」页签）、
//   `routing.defaultScope`、`quotaVerdict` 与 `sourceGroups`／`groupId`（页签里的结论行与合并来源行）。
// - 规则依据：上述设计规则——只有「供应商」页把账号合起来、漏掉或按更少模型读数时才出页签；两边一样时
//   面板与现在一致，不下发结论与合并行；结论与合并行沿用 2026-12-02 账号行设计（PR #14974）。
// - 现有覆盖缺口：PR #15360 删除了结论与合并行及其用例，此前没有用例判断两种视图是否相同。
// - 最小失败输入：一个合并供应商（不同）、两个各自独立的账号加一条路由（相同）、七个账号（合并行）。
// - tier：unit（纯函数，无 I/O）。
describe('buildMenubarView All models tab', () => {
  const member = (providerId: string): MenubarRouteMemberInput => ({ providerId, name: providerId, logoSvg: '' });
  /** A merged provider over every subscription: the Providers scope folds them, so the tab is offered. */
  const tabbed = (sources: MenubarSourceInput[], settings: Partial<MenubarSettings> = {}) => buildMenubarView({
    ...input(sources, { settings }),
    routes: [{ kind: 'merged', id: 'team', name: 'Team', members: sources.flatMap((source) => source.kind === 'subscription' ? [member(source.providerId)] : []) }],
  });
  const daily: MenubarRouteInput = { kind: 'custom', id: 'daily', name: 'Daily', sources: [
    { model: { id: 'gpt-6-astra', name: 'GPT-6 Astra' }, name: 'OpenAI', logoSvg: '', members: [member('codex-alpha')] },
  ] };

  it('offers the tab after the scopes when Providers folds accounts, and opens on it when it was picked last', () => {
    const view = tabbed([codex('alpha', 80), codex('beta', 20)]);
    expect(view.routing).toMatchObject({ defaultScope: 'merged', allModels: { label: 'All models' } });
    expect(view.routing!.scopes.map((scope) => scope.id)).toEqual(['merged']);
    expect(view.quotaVerdict).toEqual({ text: 'alpha is running low', level: 'warn', detail: null, count: '2 accounts' });
    expect(view.sources.map((cell) => cell.id)).toEqual(['alpha', 'beta']);
    expect(tabbed([codex('alpha', 80), codex('beta', 20)], { routingScope: 'all' }).routing!.defaultScope).toBe('all');
    const team: MenubarRouteInput = { kind: 'merged', id: 'team', name: 'Team', members: [member('codex-alpha'), member('codex-beta')] };
    expect(buildMenubarView({ ...input([codex('alpha', 80), codex('beta', 20)], { locale: 'zh-CN' }), routes: [team] }).routing!.allModels)
      .toEqual({ label: '所有模型' });
  });

  it('keeps one view when every Providers tube is one account read the same way', () => {
    const same = buildMenubarView({ ...input([codex('alpha', 80), codex('beta', 20)], { settings: { routingScope: 'all' } }), routes: [daily] });
    expect(same.routing!.scopes.map((scope) => scope.id)).toEqual(['accounts', 'routes']);
    expect(same.routing!.allModels).toBeUndefined();
    // A saved All models choice falls back to the first scope while the tab is not offered, and is
    // kept (owner request, 2026-12-06): once the views differ again the panel opens on All models.
    expect(same.routing!.defaultScope).toBe('accounts');
    expect(same.settings.routingScope).toBe('all');
    expect(tabbed([codex('alpha', 80), codex('beta', 20)], same.settings).routing!.defaultScope).toBe('all');
    expect(same.quotaVerdict).toBeUndefined();
    expect(same.sourceGroups).toBeUndefined();
    // Without routing the flat view is the only view, as before.
    expect(buildMenubarView(input([codex('alpha', 80), codex('beta', 20)])).quotaVerdict).toBeUndefined();
    // A pool of one provider's accounts reads as one tube on Providers: the tab is back.
    const pooled = (id: string, usedPercent: number) => codex(id, usedPercent, { providerId: 'openai', pooled: true });
    const pool = buildMenubarView({ ...input([pooled('openai', 80), pooled('openai:account:b', 20), codex('alpha', 10)]), routes: [daily] });
    expect(pool.routing!.scopes[0]!.nodeIds).toEqual(['p:openai', 'a:alpha']);
    expect(pool.routing!.allModels).toEqual({ label: 'All models' });
  });

  it.each([0, 30])('aligns standalone Antigravity flat and routed resets on Gemini, and allModelsDiffer still catches 30-minute reset differences (%s minutes apart)', (resetMinutes) => {
    const providerId = 'acp-plugin:antigravity:agy';
    const geminiReset = NOW + 3 * DAY;
    const claudeReset = geminiReset + resetMinutes * 60_000;
    const engine = codex(providerId, 0, {
      providerId, family: 'plugin', brand: 'Antigravity', focusModels: [{ id: 'claude-opus-4-6' }],
      windows: [
        { kind: 'week', label: 'Gemini Models', models: ['gemini-4-neon'], usedPercent: 77, resetsAtMs: geminiReset, windowMinutes: 10_080 },
        { kind: 'week', label: 'Claude and GPT models', models: ['claude-opus-4-6'], usedPercent: 77, resetsAtMs: claudeReset, windowMinutes: 10_080 },
      ],
    });
    const view = buildMenubarView(input([engine]));
    expect(view.sources[0]).toMatchObject({ value: '23', when: '3d', resetsAtMs: geminiReset });
    expect(view.routing!.nodes['a:' + providerId].cell).toMatchObject({ value: '23', when: '3d', resetsAtMs: geminiReset });
    expect(view.routing!.allModels).toBeUndefined();
    const driftedSources = [{ ...view.sources[0]!, resetsAtMs: claudeReset }];
    expect(allModelsDiffer(view.routing!, driftedSources)).toBe(resetMinutes > 0);
  });

  // Rule: same document, verdict line (2026-12-02 design): low and used-up accounts are named or
  // counted; credits, an account's own balance and an unreachable computer's reading never read as
  // used up; with only the Cindy balance left the subscriptions are; the reset named when nothing is
  // left is one usable from here. Minimal failing inputs below (PR #14974 cases with two or more
  // accounts, since one account is never folded and never offers the tab).
  it.each([
    { name: 'several low', sources: () => [codex('alpha', 95), codex('beta', 80), codex('gamma', 20)], verdict: { text: '2 accounts are low on quota', level: 'error', detail: null, count: '3 accounts' } },
    { name: 'one used up', sources: () => [codex('alpha', 100), codex('beta', 20)], verdict: { text: 'alpha resets in 3 days', level: 'error', detail: null, count: '2 accounts' } },
    { name: 'one used up, reset unknown', sources: () => [codex('alpha', 100, { windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: null, windowMinutes: 10_080 }] }), codex('beta', 20)], verdict: { text: 'alpha is used up', level: 'error', detail: null, count: '2 accounts' } },
    { name: 'several used up', sources: () => [codex('alpha', 100), codex('beta', 100), codex('gamma', 20)], verdict: { text: '2 accounts are used up', level: 'error', detail: null, count: '3 accounts' } },
    { name: 'all fine', sources: () => [codex('alpha', 69), codex('beta', 20)], verdict: { text: 'Both accounts have room', level: 'normal', detail: null, count: null } },
    { name: 'credits in reserve', sources: () => [codex('alpha', 100, { credits: 500 }), codex('beta', 20)], verdict: { text: 'Both accounts have room', level: 'normal', detail: null, count: null } },
    { name: 'offline reading', sources: () => [codex('alpha', 20), codex('beta', 100, { lastSeenAtMs: NOW - HOUR })], verdict: { text: 'alpha has room', level: 'normal', detail: null, count: null } },
    { name: 'balance only', sources: () => [codex('alpha', 100), codex('beta', 100), cindyBalance()], verdict: { text: 'Subscriptions are used up', level: 'error', detail: 'Your Cindy balance still works.', count: '3 accounts' } },
    { name: 'nothing left, soonest reset on an unreachable computer', sources: () => [codex('alpha', 100), codex('beta', 100, { lastSeenAtMs: NOW - HOUR, windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: NOW + DAY, windowMinutes: 10_080 }] })], verdict: { text: 'Everything is used up', level: 'error', detail: 'alpha resets in 3 days.', count: '2 accounts' } },
    // Independent review: only display-only Bailian accounts read "Nothing with a quota yet" above rows showing 70%.
    { name: 'display-only accounts', sources: () => ['a', 'b'].map((id) => codex(id, 30, { family: 'bailian-personal', brand: 'Bailian Token Plan' })), verdict: { text: 'Bailian Token Plan', level: 'normal', detail: null, count: null } },
    { name: 'display-only Coding Plans', sources: () => ['coding-a', 'coding-b'].map((id) => codex(id, 100, { family: 'bailian-coding', brand: 'Bailian Coding Plan' })), verdict: { text: 'Bailian Coding Plan', level: 'normal', detail: null, count: null } },
    { name: 'healthy account with display-only exhausted Coding Plan', sources: () => [codex('alpha', 20), codex('coding', 100, { family: 'bailian-coding', brand: 'Bailian Coding Plan' })], verdict: { text: 'alpha has room', level: 'normal', detail: null, count: null } },
  ])('opens the All models list with a verdict: $name', ({ sources, verdict }) => {
    expect(tabbed(sources()).quotaVerdict).toEqual(verdict);
  });

  // Rule: same document, pooled rows (above six measured accounts a provider with three or more
  // shares one row; past two low accounts one line sums them up with the first reset; an
  // unreachable computer's reading keeps its own row).
  it('pools a provider into one row only once the list is long', () => {
    const claude = (id: string, usedPercent: number) =>
      codex(id, usedPercent, { family: 'claude', brand: 'Claude', providerId: `claude-${id}`, logoSvg: familyLogo('claude') });
    const soon = { windows: [{ kind: 'week' as const, usedPercent: 95, resetsAtMs: NOW + 45 * 60_000, windowMinutes: 10_080 }] };
    const six = tabbed([codex('a', 10), codex('b', 10), codex('c', 10), codex('d', 10), claude('e', 10), claude('f', 10)]);
    expect(six.sourceGroups).toBeUndefined();
    expect(six.sources.some((cell) => cell.groupId)).toBe(false);

    const seven = tabbed([cindyBalance(), codex('a', 10), codex('b', 75), codex('c', 80), codex('d', 95, soon), claude('e', 10), claude('f', 85)]);
    expect(seven.sourceGroups).toEqual([expect.objectContaining({
      id: 'pool:codex:Codex', name: 'Codex', summary: { text: '3 low on quota · first reset', when: '45m', level: 'error' },
      fill: expect.closeTo(0.35, 5), level: 'normal',
    })]);
    expect(seven.sources.map((cell) => [cell.id, cell.groupId ?? null, cell.low ?? false])).toEqual([
      ['cindy', null, false], ['a', 'pool:codex:Codex', false], ['b', 'pool:codex:Codex', true], ['c', 'pool:codex:Codex', true],
      ['d', 'pool:codex:Codex', true], ['e', null, false], ['f', null, true],
    ]);
    expect(seven.quotaVerdict).toMatchObject({ text: '4 accounts are low on quota', count: '7 accounts' });
    // Fifteen accounts at exactly 10% left average a hair above 10 in floating point; the pool still reads red.
    expect(tabbed(Array.from({ length: 15 }, (_, i) => codex(`p${i}`, 90))).sourceGroups?.[0]).toMatchObject({ level: 'error' });

    const offline = tabbed([cindyBalance(), codex('a', 10), codex('b', 10), codex('c', 10), codex('d', 10, { lastSeenAtMs: NOW - HOUR }), claude('e', 10), claude('f', 10)]);
    expect(offline.sources.map((cell) => [cell.id, cell.groupId ?? null])).toEqual([
      ['cindy', null], ['a', 'pool:codex:Codex'], ['b', 'pool:codex:Codex'], ['c', 'pool:codex:Codex'], ['d', null], ['e', null], ['f', null],
    ]);
  });

  it('previews the first 5h unlock on a collapsed bar only when every member is blocked at 0%', () => {
    const throttled = (id: string, usedPercent: number, resetHours: number, credits: number | null = null) => codex(id, usedPercent, {
      credits,
      windows: [
        { kind: 'session', usedPercent: 100, resetsAtMs: NOW + resetHours * HOUR, windowMinutes: 300 },
        { kind: 'week', usedPercent, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      ],
    });
    // When any member is still healthy, the collapsed bar stays clean (no cycleFill).
    const healthy = Array.from({ length: 7 }, (_, index) => codex(`healthy-${index}`, 50));
    const partialGroup = tabbed([
      throttled('reserve', 10, 0.5, 500), throttled('next-a', 20, 1),
      throttled('next-b', 40, 1), throttled('later', 10, 2), ...healthy,
    ]).sourceGroups?.[0];
    expect(partialGroup).toMatchObject({ fill: expect.closeTo(3.5 / 11, 6) });
    expect(partialGroup?.cycleFill).toBeUndefined();

    // When all eleven members are 5h-blocked at 0%, preview the earliest unlock wave.
    const allBlockedLater = Array.from({ length: 8 }, (_, index) => throttled(`later-${index}`, 10, 2));
    const allBlockedGroup = tabbed([
      throttled('reserve', 10, 0.5, 500), throttled('next-a', 20, 1),
      throttled('next-b', 40, 1), ...allBlockedLater,
    ]).sourceGroups?.[0];
    expect(allBlockedGroup).toMatchObject({ fill: 0, cycleFill: expect.closeTo(1.4 / 11, 6) });

    const distant = tabbed(Array.from({ length: 11 }, (_, index) => codex(`distant-${index}`, 50))).sourceGroups?.[0];
    expect(distant).toMatchObject({ fill: 0.5 });
    expect(distant?.cycleFill).toBeUndefined();
  });
});

it('projects dual-period windows by selected model group without borrowing across groups', () => {
  const window = (label: string, windowMinutes: number, usedPercent: number, resetsAtMs = NOW + HOUR) => ({
    kind: windowMinutes === 10_080 ? 'week' as const : 'session' as const,
    label, windowMinutes, usedPercent, resetsAtMs,
  });
  const agy = (id: string, windows: MenubarSubscriptionInput['windows']) =>
    codex(id, 0, { family: 'plugin', logoSvg: ANTIGRAVITY_LOGO, windows });
  const data = input([
    agy('agy-one', [
      { ...window('Gemini Models · 5h', 300, 24), windowMinutes: 0 },
      window('Gemini Models · weekly', 10_080, 60),
      window('Claude and GPT Models · 5h', 300, 95),
      window('Claude and GPT Models · weekly', 10_080, 100),
    ]),
    agy('agy-two', [
      window('Gemini · 5h', 300, 91),
      window('Gemini · weekly', 10_080, 37),
    ]),
    agy('agy-expired', [
      window('Gemini Models · 5h', 300, 100, NOW),
      window('Gemini Models · weekly', 10_080, 27),
      window('Claude and GPT Models · 5h', 300, 50),
      window('Claude and GPT Models · weekly', 10_080, 40),
    ]),
    codex('codex', 21, { windows: [window('5h', 300, 2), window('weekly', 10_080, 21)] }),
  ]);
  const defaultView = buildMenubarView(data);
  // Without an explicit group preference, multi-pool accounts follow MenubarDetail.defaultGroupId
  // instead of hardcoding Gemini.
  const defaultItems = buildAgentIslandQuotaForOverview(defaultView, data);
  expect(defaultItems.find(({ id }) => id === 'agy-one')?.text).toBe('5/0%');

  // When a shared model-group preference (#14447) selects Gemini in MenubarDetail, the island
  // projects that group's 5h/weekly windows, never borrows another group's 5h window, and still
  // preserves the menu bar's lowest source identity and short compactText fallback.
  const preferredView = {
    ...defaultView,
    details: {
      ...defaultView.details,
      'agy-one': { ...defaultView.details['agy-one'], defaultGroupId: 'gemini models' },
      'agy-expired': { ...defaultView.details['agy-expired'], defaultGroupId: 'gemini models' },
    },
  };
  const items = buildAgentIslandQuotaForOverview(preferredView, data);
  expect(items.map(({ id, text }) => [id, text])).toEqual([
    ['agy-one', '76/40%'],
    ['agy-two', '9/63%'],
    ['agy-expired', '–/73%'],
    ['codex', '98/79%'],
  ]);
  const three = items.filter(({ id }) => id !== 'agy-expired');
  expect(three.reduce((width, item) => width + item.width, 2 * 8)).toBeLessThanOrEqual(328 - 44);
  expect(three[2]?.accessibilityLabel).toContain('5-hour 98% · Weekly 79%');
  expect(items[0]?.periodLevels).toEqual({ fiveHours: 'white', week: 'normal' });
  const baseLowest = buildAgentIslandQuota(preferredView).find(({ lowest }) => lowest);
  const projectedLowest = items.find(({ lowest }) => lowest);
  expect(projectedLowest?.id).toBe(baseLowest?.id);
  expect(projectedLowest?.compactText).toBe(defaultView.statusTextByMode.lowest);
  expect(items[1]?.periodLevels).toEqual({ fiveHours: 'error', week: 'white' });
  expect(items[1]?.resetLabel).toMatch(/^5-hour resets/);
  expect(items[2]?.resetLabel).toMatch(/^Weekly resets/);
  expect(items[3]?.resetLabel).toMatch(/^5-hour resets/);
  expect(defaultView.sources.find(({ id }) => id === 'agy-one')?.value).toBe('0');
  const hidden = input(data.sources, { settings: { hidden: ['agy-two'] } });
  expect(buildAgentIslandQuotaForOverview(buildMenubarView(hidden), hidden).some(({ id }) => id === 'agy-two')).toBe(false);
});

it('keeps the short single-percentage compactText and textWidth for narrow notch fallback', () => {
  const data = input([
    codex('codex', 92, {
      windows: [
        { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 91, resetsAtMs: NOW + HOUR },
        { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 92, resetsAtMs: NOW + DAY },
      ],
    }),
  ]);
  const [item] = buildAgentIslandQuotaForOverview(buildMenubarView(data), data);
  expect(item).toMatchObject({
    text: '9/8%',
    lowest: true,
    compactText: '8%',
    width: getAgentIslandQuotaChipWidth('9/8%'),
    textWidth: getAgentIslandQuotaTextWidth('8%'),
  });
  expect(item!.textWidth).toBeLessThanOrEqual(25);
});

it('parses bullet and pipe pool separators and retains reset metadata on reserve-backed accounts', () => {
  const pluginBullet = codex('agy-bullet', 0, {
    family: 'plugin',
    logoSvg: ANTIGRAVITY_LOGO,
    windows: [
      { kind: 'session', label: 'Gemini • 5h', windowMinutes: 0, usedPercent: 20, resetsAtMs: NOW + HOUR },
      { kind: 'week', label: 'Gemini • weekly', windowMinutes: 10_080, usedPercent: 40, resetsAtMs: NOW + DAY },
      { kind: 'session', label: 'Claude | 5h', windowMinutes: 0, usedPercent: 95, resetsAtMs: NOW + HOUR },
      { kind: 'week', label: 'Claude | weekly', windowMinutes: 10_080, usedPercent: 10, resetsAtMs: NOW + DAY },
    ],
  });
  const reserveCodex = codex('codex-reserve', 100, {
    credits: 61_800,
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 100, resetsAtMs: NOW + HOUR },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 100, resetsAtMs: NOW + DAY },
    ],
  });
  const data = input([pluginBullet, reserveCodex]);
  const view = buildMenubarView(data);
  const preferredView = {
    ...view,
    details: {
      ...view.details,
      'agy-bullet': { ...view.details['agy-bullet'], defaultGroupId: 'gemini' },
    },
  };
  const items = buildAgentIslandQuotaForOverview(preferredView, data);
  expect(items.find(({ id }) => id === 'agy-bullet')?.text).toBe('80/60%');
  const reserveItem = items.find(({ id }) => id === 'codex-reserve');
  expect(reserveItem).toMatchObject({
    text: '61.8K credits',
    accountLabel: 'codex-reserve',
  });
  expect(reserveItem?.resetLabel).toMatch(/^5-hour resets/);
  expect(reserveItem?.periodLevels).toBeUndefined();
});

it('isolates windows by explicit models scope and shows reading age instead of stale reset times', () => {
  const scopedPlugin = codex('plugin-models', 0, {
    family: 'plugin',
    logoSvg: ANTIGRAVITY_LOGO,
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 80, resetsAtMs: NOW + HOUR, models: ['model-a'] },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 30, resetsAtMs: NOW + DAY, models: ['model-b'] },
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 99, resetsAtMs: NOW + HOUR, models: [] },
    ],
  });
  const staleRemote = codex('remote-codex', 25, {
    device: { id: 'mac-mini', name: 'Mac mini' },
    lastSeenAtMs: NOW - 2 * HOUR,
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 10, resetsAtMs: NOW + 3 * HOUR },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 25, resetsAtMs: NOW + 4 * DAY },
    ],
  });
  const data = input([scopedPlugin, staleRemote]);
  const items = buildAgentIslandQuotaForOverview(buildMenubarView(data), data);

  // model-b weekly is primary; model-a's 5h window and empty-models window must not pair with it.
  expect(items.find(({ id }) => id === 'plugin-models')?.text).toBe('–/70%');

  // Offline remote reading keeps its reading age instead of presenting a stale future reset date.
  const staleItem = items.find(({ id }) => id === 'remote-codex');
  expect(staleItem).toMatchObject({ text: '90/75%', stale: true });
  expect(staleItem?.resetLabel).toMatch(/^Updated /);
  expect(staleItem?.resetLabel).not.toMatch(/resets/i);
});

it('retains shared windows alongside scoped models and keeps stale age when non-5h/weekly windows remain', () => {
  const sharedPlusScoped = codex('plugin-shared-scoped', 0, {
    family: 'plugin',
    logoSvg: ANTIGRAVITY_LOGO,
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 15, resetsAtMs: NOW + HOUR },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 45, resetsAtMs: NOW + DAY, models: ['model-a'] },
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 95, resetsAtMs: NOW + HOUR, models: ['model-b'] },
    ],
  });
  const staleMonthly = codex('remote-monthly', 35, {
    device: { id: 'mac-studio', name: 'Mac Studio' },
    lastSeenAtMs: NOW - 2 * DAY,
    windows: [
      { kind: 'custom', label: 'Monthly', windowMinutes: 43_200, usedPercent: 35, resetsAtMs: NOW + 10 * DAY },
    ],
  });
  const staleExpired = codex('remote-expired', 35, {
    device: { id: 'mac-studio', name: 'Mac Studio' },
    lastSeenAtMs: NOW - 2 * DAY,
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 10, resetsAtMs: NOW - HOUR },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 35, resetsAtMs: NOW - HOUR },
    ],
  });
  const data = input([sharedPlusScoped, staleMonthly, staleExpired]);
  const items = buildAgentIslandQuotaForOverview(buildMenubarView(data), data);

  // Shared 5h (85%) pairs with primary model-a weekly (55%), while unrelated model-b 5h is excluded.
  expect(items.find(({ id }) => id === 'plugin-shared-scoped')?.text).toBe('85/55%');

  // Stale remote accounts without 5h/weekly windows still keep their reading age.
  const staleMonthlyItem = items.find(({ id }) => id === 'remote-monthly');
  expect(staleMonthlyItem).toMatchObject({ stale: true, accountLabel: 'remote-monthly · Mac Studio' });
  expect(staleMonthlyItem?.resetLabel).toMatch(/^Updated /);

  // Fully expired remote windows produce fill: null in MenubarView and stay omitted on the island.
  expect(items.find(({ id }) => id === 'remote-expired')).toBeUndefined();
});

it('falls back to weekly reset when 5-hour window has not started, and keeps unlabeled shared windows / case-sensitive model scopes', () => {
  const unstartedShort = codex('codex-unstarted-5h', 50, {
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 0, resetsAtMs: null },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 50, resetsAtMs: NOW + 3 * DAY },
    ],
  });
  const bothUnstarted = codex('codex-both-unstarted', 0, {
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 0, resetsAtMs: null },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 0, resetsAtMs: null },
    ],
  });
  const sharedUnlabeledShort = codex('plugin-shared-5h', 0, {
    family: 'plugin',
    logoSvg: ANTIGRAVITY_LOGO,
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 12, resetsAtMs: NOW + HOUR },
      { kind: 'week', label: 'Gemini · weekly', windowMinutes: 10_080, usedPercent: 40, resetsAtMs: NOW + DAY },
      { kind: 'week', label: 'Claude · weekly', windowMinutes: 10_080, usedPercent: 20, resetsAtMs: NOW + DAY },
    ],
  });
  const caseSensitiveModels = codex('plugin-case-models', 0, {
    family: 'plugin',
    logoSvg: ANTIGRAVITY_LOGO,
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 85, resetsAtMs: NOW + HOUR, models: ['Foo'] },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 30, resetsAtMs: NOW + DAY, models: ['foo'] },
    ],
  });
  const sharedWeeklyWithScopedShort = codex('plugin-shared-week', 0, {
    family: 'plugin',
    logoSvg: ANTIGRAVITY_LOGO,
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 25, resetsAtMs: NOW + HOUR, models: ['model-a'] },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 40, resetsAtMs: NOW + DAY },
    ],
  });
  const data = input([unstartedShort, bothUnstarted, sharedUnlabeledShort, caseSensitiveModels, sharedWeeklyWithScopedShort]);
  const items = buildAgentIslandQuotaForOverview(buildMenubarView(data), data);

  // Unstarted 5h window (resetsAtMs: null) falls back to the weekly window's real reset date.
  expect(items.find(({ id }) => id === 'codex-unstarted-5h')?.resetLabel).toMatch(/^Weekly resets · \d/);
  // When neither window has started, show localized "Starts on use" instead of a dash.
  expect(items.find(({ id }) => id === 'codex-both-unstarted')?.resetLabel).toBe('5-hour resets · Starts on use');
  // Unlabeled shared 5h window stays paired with the selected named weekly pool (Gemini 60%).
  expect(items.find(({ id }) => id === 'plugin-shared-5h')?.text).toBe('88/60%');
  // Case-distinct model IDs ("Foo" vs "foo") are kept separate and never paired across scopes.
  expect(items.find(({ id }) => id === 'plugin-case-models')?.text).toBe('–/70%');
  // Shared weekly window stays paired with a model-scoped 5h window instead of dropping it.
  expect(items.find(({ id }) => id === 'plugin-shared-week')?.text).toBe('75/60%');
});

it.each([
  [51, 'white'], [50.4, 'white'], [50, 'normal'], [31, 'normal'], [30.4, 'normal'], [30, 'warn'], [11, 'warn'], [10.4, 'warn'], [10, 'error'],
] as const)('uses the four island colors at %s%% remaining', (remaining, level) => {
  const data = input([codex('codex', 100 - remaining)]);
  const [item] = buildAgentIslandQuotaForOverview(buildMenubarView(data), data);
  expect(item?.periodLevels?.week).toBe(level);
});
