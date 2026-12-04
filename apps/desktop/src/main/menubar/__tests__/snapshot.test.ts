import { describe, expect, it } from 'vitest';

import { DEFAULT_MENUBAR_SETTINGS, type MenubarSettings } from '../../../shared/menubarQuota';
import type { SupportedLocale } from '../../../shared/locale';
import { mainStringKeysUnder, rawMainString } from '../../i18n.desktop';
import { ANTIGRAVITY_LOGO, familyLogo, MENUBAR_CINDY_LOGO, MENUBAR_HARNESS_LOGOS } from '../logos';
import {
  buildMenubarView,
  isLowOnEverything,
  type MenubarBuildInput,
  type MenubarSourceInput,
  type MenubarSubscriptionInput,
} from '../snapshot';
import { buildMenubarUiStrings, createMenubarTranslate, fillTemplate } from '../strings';
import { pluginEngineSource } from '../collect';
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
  // Unit: selecting all devices must preserve the currency of local task rates, including the status item.
  it('keeps a two-dollar local task in USD while the all-device overview displays CNY', () => {
    const data = input([], { settings: { scope: 'all' } });
    data.moneySymbol = '¥';
    data.usage.scopes.local = { ...data.usage.scopes.local, currency: 'USD' };
    data.usage.scopes.all = { ...data.usage.scopes.all, currency: 'CNY' };
    data.tasks = [{ sessionId: 'one', title: 'Task', harness: 'codex', model: 'gpt', tokensToday: 10,
      valueToday: 2, contextPercent: null, running: true, startedAtMs: NOW, lastActiveAtMs: NOW }];
    const view = buildMenubarView(data);
    expect(view).toMatchObject({ moneySymbol: '¥', taskMoneySymbol: '$', tasks: [{ value: 2 }] });
    expect(view.statusTextByMode).toMatchObject({ task: '$2.00', today: '¥2.00' });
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

  it('shows every account by its weekly window, even when the 5-hour one is tighter or not started', () => {
    const idle = codex('alpha', 0, {
      windows: [
        { kind: 'session', usedPercent: 0, resetsAtMs: null, windowMinutes: 300 },
        { kind: 'week', usedPercent: 0, resetsAtMs: NOW + 4 * DAY + 22 * HOUR, windowMinutes: 10_080 },
      ],
    });
    const burst = codex('beta', 0, {
      windows: [
        { kind: 'session', usedPercent: 95, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'week', usedPercent: 40, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      ],
    });
    const view = buildMenubarView(input([idle, burst], { locale: 'zh-CN' }));
    expect(view.sources.find((cell) => cell.id === 'alpha')).toMatchObject({ value: '100', when: '4天22时' });
    expect(view.sources.find((cell) => cell.id === 'beta')).toMatchObject({ value: '60', when: '3天', whenLevel: 'normal' });
  });

  it('keeps the detail page on the window that limits the account when the tube shows the weekly one', () => {
    const blocked = codex('alpha', 0, {
      resetCredits: { count: 1, earliestExpiryMs: NOW + 5 * DAY },
      windows: [
        { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'week', usedPercent: 40, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      ],
    });
    const view = buildMenubarView(input([blocked]));
    expect(view.sources[0]).toMatchObject({ value: '60' });
    expect(view.details.alpha).toMatchObject({ bigValue: '0', action: { kind: 'open-settings' } });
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
    expect(buildMenubarView(input([emptyBailian])).quotaVerdict).toMatchObject({ level: 'normal', text: bailian.brand });
    expect(buildMenubarView(input([emptyBailian, codex('usable', 40)])).quotaVerdict).toMatchObject({ level: 'normal', text: 'usable has room' });
    expect(isLowOnEverything(input([emptyBailian]))).toBe(false);
  });

  it('localizes the headline', () => {
    const view = buildMenubarView(input([codex('alpha', 80), codex('beta', 20)], { locale: 'zh-CN' }));
    expect(view.headlinePrimary).toBe('beta 余量最足。');
  });

  // Rule: docs/design-rules/macos-menu-bar-quota.md, "Verdict" (the panel says whether anything
  // is wrong before any number). Real entry: buildMenubarView. Gap: the headline tests above
  // cover the recommendation sentence only, which the macOS panel no longer shows. Minimal
  // failing inputs: one low account among two (named, counted), one empty (says when it is
  // back, or "used up" when no reset time is known, not "running low"), an unreachable
  // computer's reading (not counted as having room), an empty window whose account still has
  // a balance (recommended, so not "used up"; PR #97 review), the same account beside a Cindy
  // balance (subscriptions are not "used up"; PR #14974 review), a used-up account that
  // credits keep working (not low), used-up subscriptions beside a Cindy balance, and nothing
  // left while an unreachable computer's account resets first (the reset named is one that
  // can be used from here; PR #14974 review). Tier: unit.
  it.each([
    { name: 'one low', sources: () => [codex('alpha', 80), codex('beta', 20)], verdict: { text: 'alpha is running low', level: 'warn', detail: null, count: '2 accounts' } },
    { name: 'several low', sources: () => [codex('alpha', 95), codex('beta', 80), codex('gamma', 20)], verdict: { text: '2 accounts are running low', level: 'error', detail: null, count: '3 accounts' } },
    { name: 'one used up', sources: () => [codex('alpha', 100), codex('beta', 20)], verdict: { text: 'alpha resets in 3 days', level: 'error', detail: null, count: '2 accounts' } },
    { name: 'one used up, reset unknown', sources: () => [codex('alpha', 100, { windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: null, windowMinutes: 10_080 }] }), codex('beta', 20)], verdict: { text: 'alpha is used up', level: 'error', detail: null, count: '2 accounts' } },
    { name: 'several used up', sources: () => [codex('alpha', 100), codex('beta', 100), codex('gamma', 20)], verdict: { text: '2 accounts are used up', level: 'error', detail: null, count: '3 accounts' } },
    { name: 'all fine', sources: () => [codex('alpha', 69), codex('beta', 20)], verdict: { text: 'Both accounts have room', level: 'normal', detail: null, count: null } },
    { name: 'credits in reserve', sources: () => [codex('alpha', 100, { credits: 500 }), codex('beta', 20)], verdict: { text: 'Both accounts have room', level: 'normal', detail: null, count: null } },
    { name: 'only account on credits', sources: () => [codex('alpha', 100, { credits: 500 })], verdict: { text: 'alpha has room', level: 'normal', detail: null, count: null } },
    { name: 'credits beside a balance', sources: () => [codex('alpha', 100, { credits: 500 }), cindyBalance()], verdict: { text: 'Both accounts have room', level: 'normal', detail: null, count: null } },
    { name: 'offline reading', sources: () => [codex('alpha', 20), codex('beta', 100, { lastSeenAtMs: NOW - HOUR })], verdict: { text: 'alpha has room', level: 'normal', detail: null, count: null } },
    { name: 'empty window backed by a balance', sources: () => [codex('alpha', 100, { windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: null, windowMinutes: 10_080 }], balances: [{ currency: 'USD', amount: 5 }] })], verdict: { text: 'alpha has room', level: 'normal', detail: null, count: null } },
    { name: 'empty window backed by a balance, beside a Cindy balance', sources: () => [codex('alpha', 100, { balances: [{ currency: 'USD', amount: 5 }] }), cindyBalance()], verdict: { text: 'Both accounts have room', level: 'normal', detail: null, count: null } },
    { name: 'balance only', sources: () => [codex('alpha', 100), cindyBalance()], verdict: { text: 'Subscriptions are used up', level: 'error', detail: 'Your Cindy balance still works.', count: '2 accounts' } },
    { name: 'nothing left', sources: () => [codex('alpha', 100)], verdict: { text: 'Everything is used up', level: 'error', detail: 'alpha resets in 3 days.', count: null } },
    { name: 'nothing left, soonest reset on an unreachable computer', sources: () => [codex('alpha', 100), codex('beta', 100, { lastSeenAtMs: NOW - HOUR, windows: [{ kind: 'week', usedPercent: 100, resetsAtMs: NOW + DAY, windowMinutes: 10_080 }] })], verdict: { text: 'Everything is used up', level: 'error', detail: 'alpha resets in 3 days.', count: '2 accounts' } },
    { name: 'not read yet', sources: () => [codex('alpha', 0, { windows: [] })], verdict: { text: 'Quota not read yet', level: 'normal', detail: null, count: null } },
  ])('opens the quota list with a verdict: $name', ({ sources, verdict }) => {
    expect(buildMenubarView(input(sources())).quotaVerdict).toEqual(verdict);
  });

  // Rule: same document, "Pooled providers" (above six measured accounts a provider with three
  // or more shares one row; its low accounts stay listed, or one line sums them up past two).
  // Real entry: buildMenubarView, whose `groupId` and `sourceGroups` the Swift panel only
  // arranges. Gap: no test built more than three sources. Minimal failing inputs: six accounts
  // (flat), seven with a two-account provider (stays flat), three low of four (summed up
  // with the first reset) and one member read from an unreachable computer (keeps its own
  // row). Tier: unit.
  it('pools a provider into one row only once the list is long', () => {
    const claude = (id: string, usedPercent: number) =>
      codex(id, usedPercent, { family: 'claude', brand: 'Claude', providerId: `claude-${id}`, logoSvg: familyLogo('claude') });
    const soon = { windows: [{ kind: 'week' as const, usedPercent: 95, resetsAtMs: NOW + 45 * 60_000, windowMinutes: 10_080 }] };
    const six = buildMenubarView(input([codex('a', 10), codex('b', 10), codex('c', 10), codex('d', 10), claude('e', 10), claude('f', 10)]));
    expect(six.sourceGroups).toBeUndefined();
    expect(six.sources.some((cell) => cell.groupId)).toBe(false);

    const seven = buildMenubarView(input([
      cindyBalance(), codex('a', 10), codex('b', 75), codex('c', 80), codex('d', 95, soon), claude('e', 10), claude('f', 85),
    ]));
    // The pool's own level (one bar past ten accounts) follows the shared thresholds: the four
    // members average 35% left, the two of `two` below 46% (PR #14974 review).
    expect(seven.sourceGroups).toEqual([expect.objectContaining({
      id: 'pool:codex:Codex', name: 'Codex', summary: { text: '3 running low · first reset', when: '45m', level: 'error' },
      fill: expect.closeTo(0.35, 5), level: 'normal',
    })]);
    const drained = buildMenubarView(input([cindyBalance(), codex('a', 95), codex('b', 95), codex('c', 95), codex('d', 95), claude('e', 10), claude('f', 10)]));
    expect(drained.sourceGroups?.[0]).toMatchObject({ level: 'error' });
    expect(drained.sourceGroups?.[0]?.fill).toBeCloseTo(0.05);
    // Fifteen accounts at exactly 10% left average to 10.000000000000002 in floating point:
    // the pool must still read red like each of its members (PR #14974 review).
    const edge = buildMenubarView(input(Array.from({ length: 15 }, (_, i) => codex(`p${i}`, 90))));
    expect(edge.sourceGroups?.[0]).toMatchObject({ level: 'error' });
    expect(seven.sources.map((cell) => [cell.id, cell.groupId ?? null, cell.low ?? false])).toEqual([
      ['cindy', null, false], ['a', 'pool:codex:Codex', false], ['b', 'pool:codex:Codex', true], ['c', 'pool:codex:Codex', true],
      ['d', 'pool:codex:Codex', true], ['e', null, false], ['f', null, true],
    ]);
    expect(seven.quotaVerdict).toMatchObject({ text: '4 accounts are running low', count: '7 accounts' });

    const two = buildMenubarView(input([cindyBalance(), codex('a', 10), codex('b', 10), codex('c', 80), codex('d', 95, soon), claude('e', 10), claude('f', 10)]));
    expect(two.sourceGroups).toEqual([expect.objectContaining({ id: 'pool:codex:Codex', summary: null })]);

    // PR #97 review: an offline reading inside the pooled row looked like quota available now.
    const offline = buildMenubarView(input([cindyBalance(), codex('a', 10), codex('b', 10), codex('c', 10), codex('d', 10, { lastSeenAtMs: NOW - HOUR }), claude('e', 10), claude('f', 10)]));
    expect(offline.sources.map((cell) => [cell.id, cell.groupId ?? null])).toEqual([
      ['cindy', null], ['a', 'pool:codex:Codex'], ['b', 'pool:codex:Codex'], ['c', 'pool:codex:Codex'], ['d', null], ['e', null], ['f', null],
    ]);

    const used = buildMenubarView(input([cindyBalance(), codex('a', 100), codex('b', 100), codex('c', 100), codex('d', 100), claude('e', 10), claude('f', 10)]));
    expect(used.sourceGroups?.[0]?.summary).toEqual({ text: 'All used up · first reset', when: '3d', level: 'error' });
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
  expect(view.sources[0]).toMatchObject({ id: 'opencode', name: 'OpenCode Go', value: '70', valueUnit: '%' });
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

  // #14509:agy 类插件同时报 5h 与 weekly 窗口时,主数字必须读周窗口(设计规则:
  // Every subscription tube shows its weekly window),不能回落到更紧的 5h。
  // 端到端:真实 pluginEngineSource 采集 → buildMenubarView 投影。
  it('#14509: plugin headline reads the weekly window instead of the tighter 5h window', () => {
    const source = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:agy:agy', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 40, resetsAt: NOW + 3 * HOUR, windowMinutes: 300 },
        { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: NOW + 5 * DAY, windowMinutes: 10080 },
      ] },
      NOW,
    );
    const view = buildMenubarView(input([source]));
    expect(view.sources[0]).toMatchObject({ id: source.id, value: '80', valueUnit: '%', fill: 0.8 });
    // 详情页按既有设计报告「实际最紧窗口」(snapshot.ts tightest 注释),主数字/小组件读周窗口。
    expect(view.details[source.id]).toMatchObject({ bigValue: '40', bigUnit: '%' });
    const widget = buildUsageWidgetSnapshot(view, NOW, () => null);
    expect(widget?.sources[0]).toMatchObject({ value: '80', unit: '%', fill: 0.8 });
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
      ['Gemini', '40%'],
      ['Claude & GPT', '60%'],
    ]);
    expect(multiView.details[multiPool.id].legend.map((item) => item.label)).toEqual([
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

it('retains shared windows alongside scoped models and keeps stale age when all windows expired', () => {
  const sharedPlusScoped = codex('plugin-shared-scoped', 0, {
    family: 'plugin',
    logoSvg: ANTIGRAVITY_LOGO,
    windows: [
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 15, resetsAtMs: NOW + HOUR },
      { kind: 'week', label: 'weekly', windowMinutes: 10_080, usedPercent: 45, resetsAtMs: NOW + DAY, models: ['model-a'] },
      { kind: 'session', label: '5h', windowMinutes: 300, usedPercent: 95, resetsAtMs: NOW + HOUR, models: ['model-b'] },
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
  const data = input([sharedPlusScoped, staleExpired]);
  const items = buildAgentIslandQuotaForOverview(buildMenubarView(data), data);

  // Shared 5h (85%) pairs with primary model-a weekly (55%), while unrelated model-b 5h is excluded.
  expect(items.find(({ id }) => id === 'plugin-shared-scoped')?.text).toBe('85/55%');

  // Even after both remote windows pass their reset time, the retained stale account keeps its age.
  const expiredItem = items.find(({ id }) => id === 'remote-expired');
  expect(expiredItem).toMatchObject({ stale: true, accountLabel: 'remote-expired · Mac Studio' });
  expect(expiredItem?.resetLabel).toMatch(/^Updated /);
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
