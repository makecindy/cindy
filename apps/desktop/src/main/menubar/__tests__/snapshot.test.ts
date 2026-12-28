import { describe, expect, it } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';

import { DEFAULT_MENUBAR_SETTINGS, type MenubarSettings } from '../../../shared/menubarQuota';
import { PROVIDER_QUOTA_REF } from '../../../shared/providerAccountUsage';
import type { ProviderShareInsights, ProviderShareQuotaAccount } from '../../../shared/providerShareInsights';
import type { SupportedLocale } from '../../../shared/locale';
import { mainStringKeysUnder, rawMainString } from '../../i18n.desktop';
import { familyLogo, logoForKind, MENUBAR_CINDY_LOGO, MENUBAR_HARNESS_LOGOS } from '../logos';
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
import { sharedSubscription } from '../sharedSubscriptions';
import { claudeSource, codexSource, pluginEngineSource, zhipuSource } from '../collect';
import { buildAgentIslandQuota } from '../../agent-island/quota';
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

  it('does not prefix plan names when the same email handle belongs to different subscription families or plugin engines', () => {
    const studio = { id: 'studio', name: 'Studio' };
    const claudeAccount = codex('remote:studio:anthropic', 20, {
      providerId: 'anthropic',
      family: 'claude',
      brand: 'Claude',
      account: 'sub1@huang.co',
      plan: 'Max',
      pooled: true,
      device: studio,
    });
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const agySub1 = codex(`remote:studio:${agyProviderId}`, 100, {
      providerId: agyProviderId,
      family: 'plugin',
      brand: 'Google Gemini',
      account: 'sub1@huang.co',
      plan: 'Google AI Ultra',
      pooled: true,
      device: studio,
    });
    const agyDash = codex(`remote:studio:${agyProviderId}:account:dash`, 99, {
      providerId: agyProviderId,
      family: 'plugin',
      brand: 'Google Gemini',
      account: 'dashhuang@gmail.com',
      plan: 'Google AI Ultra',
      pooled: true,
      device: studio,
    });
    const agySub2 = codex(`remote:studio:${agyProviderId}:account:sub2`, 53, {
      providerId: agyProviderId,
      family: 'plugin',
      brand: 'Google Gemini',
      account: 'sub2@huang.co',
      plan: 'Google AI Ultra',
      pooled: true,
      device: studio,
    });
    const otherPlugin = codex('remote:studio:acp-plugin:dsh:dsh', 30, {
      providerId: 'acp-plugin:dsh:dsh',
      family: 'plugin',
      brand: 'DeepSeek Harness',
      account: 'sub1@huang.co',
      plan: 'Pro',
      pooled: true,
      device: studio,
    });
    const view = buildMenubarView(input([claudeAccount, agySub1, agyDash, agySub2, otherPlugin]));
    const namesById = Object.fromEntries(view.sources.map((source) => [source.id, source.name]));
    expect(namesById).toEqual({
      [claudeAccount.id]: 'sub1 · Studio',
      [agySub1.id]: 'sub1 · Studio',
      [agyDash.id]: 'dashhuang · Studio',
      [agySub2.id]: 'sub2 · Studio',
      [otherPlugin.id]: 'sub1 · Studio',
    });

    const agyDuplicate = codex(`remote:studio:${agyProviderId}:account:dup`, 40, {
      providerId: agyProviderId,
      family: 'plugin',
      brand: 'Google Gemini',
      account: 'sub1@huang.co',
      plan: 'Google AI Pro',
      pooled: true,
      device: studio,
    });
    const sameEngineView = buildMenubarView(input([agySub1, agyDuplicate]));
    expect(Object.fromEntries(sameEngineView.sources.map((source) => [source.id, source.name]))).toEqual({
      [agySub1.id]: 'Google AI Ultra · sub1 · Studio',
      [agyDuplicate.id]: 'Google AI Pro · sub1 · Studio',
    });
  });

  it('recommends the source with the most room and outlines its tube', () => {
    const view = buildMenubarView(input([codex('alpha', 80), codex('beta', 20)]));
    expect(view.headlinePrimary).toBe('beta has the most left.');
    const beta = view.sources.find((s) => s.id === 'beta');
    expect(beta).toMatchObject({ value: '80', valueUnit: '%', level: 'normal', fill: 0.8, emphasized: true });
    expect(view.sources.find((s) => s.id === 'alpha')?.emphasized).toBe(false);
  });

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
    expect(buildAgentIslandQuota(view).find((item) => item.id === 'alpha')?.text).toBe('61.8K credits');
    expect(view.details.alpha.action).toEqual({ kind: 'new-task', providerId: 'codex-alpha' });
  });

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
    expect(view.headlineSecondary).toBeNull();
    expect(view.headlineAlert).toBe(false);
    const withEmptySub = buildMenubarView(input([balance, codex('a', 100)]));
    expect(withEmptySub.headlineSecondary).toContain('Subscriptions are used up');
    expect(withEmptySub.headlineAlert).toBe(true);
  });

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
      pace: ['normal', false],
      low: ['error', true],
      session: ['normal', false],
    });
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
    const cappedByMonth = cell(codex('alpha', 0, {
      windows: [
        { kind: 'week', usedPercent: 20, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
        { kind: 'period', usedPercent: 80, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200 },
      ],
    }));
    expect(cappedByMonth).toMatchObject({ value: '20', fill: 0.2, when: '12d', whenLevel: 'normal' });
    expect(cappedByMonth.cycleFill).toBeUndefined();
    expect(cell(codex('beta', 0, {
      windows: [
        { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'period', usedPercent: 30, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200 },
      ],
    }))).toMatchObject({ value: '0', fill: 0, cycleFill: 0.7, when: '2h', whenLevel: 'normal' });
    const healthyShortMonthly = cell(codex('beta-healthy', 0, {
      windows: [
        { kind: 'session', usedPercent: 90, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'period', usedPercent: 30, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200 },
      ],
    }));
    expect(healthyShortMonthly).toMatchObject({ value: '70', fill: 0.7, when: '12d', whenLevel: 'normal' });
    expect(healthyShortMonthly.cycleFill).toBeUndefined();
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
    expect(view.headlineAlert).toBe(false);
  });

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
    expect(buildMenubarView(input([emptyBailian])).quotaAlert).toBeUndefined();
    expect(buildMenubarView(input([emptyBailian, codex('usable', 40)])).quotaAlert).toBeUndefined();
    expect(isLowOnEverything(input([emptyBailian]))).toBe(false);
  });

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
    expect(snapshot?.sources[0].detail).toMatchObject({ bigValue: view(quota).details.cindy.bigValue, rings: [{ fraction: 0.5 }] });
  });

  it('tells the phone how much this computer was used over the last seven days, whatever the chart covers', () => {
    const build = input([codex('alpha', 30)], { settings: { scope: 'all' } });
    const local = {
      ...build.usage.scopes.local,
      daily: build.usage.days.map(() => ({ money: [0, 0, 0] as [number, number, number], paid: 0, tokens: [1, 2, 3, 4] as [number, number, number, number] })),
      monthAmounts: { recorded: 0, estimated: 0 },
    };
    const view = buildMenubarView(build);
    const read = (target: 'mobile' | 'desktop', usage?: typeof local) =>
      buildUsageWidgetSnapshot(view, NOW, () => null, undefined, target, [], usage);
    expect(read('mobile', local)).toMatchObject({ localTokens7d: 70, usage: { scope: 'all' } });
    expect(read('mobile', { ...local, monthAmounts: undefined as never })).toHaveProperty('localTokens7d', null);
    expect(read('desktop', local)).not.toHaveProperty('localTokens7d');
  });

  it('has nothing to show behind the sign-in gate', () => {
    const view = buildMenubarView({ ...input([]), gate: 'sign-in' });
    expect(buildUsageWidgetSnapshot(view, NOW, () => null)).toBeNull();
  });
});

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

it('names a share by its private note, keeps the sharer in its facts and hides both in privacy mode', () => {
  const source = codex('share:one', 18, {
    family: 'shared', account: null, brand: 'Anthropic', plan: 'Shared',
    shared: { label: 'Studio plan', ownerName: 'Sample sharer', note: 'Account-wide allowance' },
  });
  const view = buildMenubarView(input([source]));
  expect(view.sources[0].name).toBe('Studio plan');
  expect(view.details[source.id].title).toBe('Studio plan · Anthropic');
  expect(view.details[source.id].facts).toContainEqual(expect.objectContaining({ label: 'Shared by Sample sharer' }));
  const hidden = buildMenubarView(input([source], { settings: { privacy: true } }));
  expect(hidden.sources[0].name).toBe('Anthropic');
  expect(JSON.stringify(hidden)).not.toMatch(/Studio plan|Sample sharer/);
});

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
  expect(buildMenubarView(input([source]))).toEqual(visible);
});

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
      '5-hour 40%', 'Weekly 80%',
    ]);
  });

  describe('Antigravity detail ring order', () => {
    const providerId = 'acp-plugin:antigravity:agy';
    const agyEngine = { key: 'agy:agy', providerId, name: 'Google Gemini' };
    const gemini5h = { label: 'Gemini Models · 5h', remainingPercent: 40, resetsAt: NOW + 3 * HOUR, windowMinutes: 300 };
    const geminiWeek = { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: NOW + 5 * DAY, windowMinutes: 10_080 };
    const claude5h = { label: 'Claude and GPT models · 5h', remainingPercent: 100, resetsAt: NOW + 4 * HOUR, windowMinutes: 300 };
    const claudeWeek = { label: 'Claude and GPT models · weekly', remainingPercent: 60, resetsAt: NOW + 5 * DAY, windowMinutes: 10_080 };
    const detailFor = (windows: NonNullable<Parameters<typeof pluginEngineSource>[1]>['windows'], engine = agyEngine) => {
      const source = pluginEngineSource(engine, { updatedAt: NOW, windows }, NOW);
      const view = buildMenubarView(input([source]));
      return { source, view, detail: view.details[source.id]! };
    };

    it.each([
      ['5h first', [gemini5h, geminiWeek, claude5h, claudeWeek]],
      ['weekly first', [geminiWeek, gemini5h, claudeWeek, claude5h]],
    ])('renders Antigravity multi-pool rings 5h outer and weekly inner (%s)', (_order, windows) => {
      const { detail } = detailFor(windows);
      expect(detail.defaultGroupId).toBe('gemini models');
      expect(detail.bigValue).toBe('80');
      expect(detail.bigCaption).toBe('Weekly left');
      expect(detail.rings).toEqual([{ fraction: 0.4, color: 'fill' }, { fraction: 0.8, color: 'fill2' }]);
      expect(detail.legend).toEqual([{ label: '5-hour 40%', color: 'fill' }, { label: 'Weekly 80%', color: 'fill2' }]);
      expect(detail.groups?.find((group) => group.label === 'Claude & GPT')).toMatchObject({
        bigValue: '60',
        rings: [{ fraction: 1, color: 'fill' }, { fraction: 0.6, color: 'fill2' }],
        legend: [{ label: '5-hour 100%', color: 'fill' }, { label: 'Weekly 60%', color: 'fill2' }],
      });
    });

    it('keeps limiting window, copy, and throttling unchanged when Antigravity 5h and weekly both exhaust at the same reset', () => {
      const sameReset = NOW + 2 * HOUR;
      const { view, detail } = detailFor([
        { ...gemini5h, remainingPercent: 0, resetsAt: sameReset },
        { ...geminiWeek, remainingPercent: 0, resetsAt: sameReset },
        claude5h,
        claudeWeek,
      ]);
      expect(view.sources[0]).toMatchObject({ value: '0', fill: 0, resetsAtMs: sameReset });
      expect(view.sources[0]?.cycleFill).toBeUndefined();
      expect(detail).toMatchObject({
        bigValue: '0',
        bigCaption: 'Weekly left',
        sayPrimary: 'Weekly usage is used up.',
        rings: [{ fraction: 0, color: 'error' }, { fraction: 0, color: 'error' }],
        legend: [{ label: '5-hour 0%', color: 'error' }, { label: 'Weekly 0%', color: 'error' }],
      });
    });

    it.each([
      ['5h first', [gemini5h, geminiWeek]],
      ['weekly first', [geminiWeek, gemini5h]],
      ['collapsed from multi-pool', [geminiWeek, gemini5h, { ...claudeWeek, resetsAt: NOW - 1 }, { ...claude5h, resetsAt: NOW - 1 }]],
    ])('renders single-pool Antigravity rings 5h outer and weekly inner (%s)', (_caseName, windows) => {
      const { view, detail } = detailFor(windows);
      expect(detail.groups).toBeUndefined();
      expect(detail.bigValue).toBe('80');
      expect(detail.bigCaption).toBe('Gemini Models · weekly left');
      expect(detail.rings).toEqual([{ fraction: 0.4, color: 'fill' }, { fraction: 0.8, color: 'fill2' }]);
      expect(detail.legend).toEqual([
        { label: 'Gemini Models · 5h 40%', color: 'fill' },
        { label: 'Gemini Models · weekly 80%', color: 'fill2' },
      ]);
      expect(buildUsageWidgetSnapshot(view, NOW, () => null)?.sources[0]?.detail).toMatchObject({
        bigValue: '80',
        rings: [{ fraction: 0.4, color: 'fill' }, { fraction: 0.8, color: 'ink3' }],
        legend: [
          { label: 'Gemini Models · 5h 40%', color: 'fill' },
          { label: 'Gemini Models · weekly 80%', color: 'ink3' },
        ],
      });
    });

    it('handles bare labels, localized custom labels, other-period preservation, and expired single-window boundaries', () => {
      const bare = detailFor([
        { label: 'weekly', remainingPercent: 85, resetsAt: NOW + 5 * DAY },
        { label: '5h', remainingPercent: 55, resetsAt: NOW + 2 * HOUR },
      ]).detail;
      expect(bare.rings.map((ring) => ring.fraction)).toEqual([0.55, 0.85]);
      expect(bare.legend.map((item) => item.label)).toEqual(['5h 55%', 'weekly 85%']);

      const withMonthly = detailFor([
        geminiWeek,
        { label: 'Gemini Models · monthly', remainingPercent: 95, resetsAt: NOW + 20 * DAY, windowMinutes: 43_200 },
        gemini5h,
      ]).detail;
      expect(withMonthly.legend.map((item) => item.label)).toEqual([
        'Gemini Models · 5h 40%',
        'Gemini Models · monthly 95%',
        'Gemini Models · weekly 80%',
      ]);

      const zhCustom: MenubarSubscriptionInput = {
        ...codex(providerId, 0),
        providerId,
        family: 'plugin',
        brand: 'Google Gemini',
        windows: [
          { kind: 'custom', label: 'Gemini Models · 周限', displayLabel: 'Gemini Models · 周限', usedPercent: 15, resetsAtMs: NOW + 5 * DAY, windowMinutes: 0 },
          { kind: 'custom', label: 'Gemini Models · 5 小时', displayLabel: 'Gemini Models · 5 小时', usedPercent: 45, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 0 },
        ],
      };
      const zhDetail = buildMenubarView(input([zhCustom], { locale: 'zh-CN' })).details[zhCustom.id]!;
      expect(zhDetail.rings.map((ring) => ring.fraction)).toEqual([0.55, 0.85]);
      expect(zhDetail.legend.map((item) => item.label)).toEqual(['Gemini Models · 5 小时 55%', 'Gemini Models · 周限 85%']);

      const weekOnly = detailFor([{ ...gemini5h, resetsAt: NOW - 1 }, geminiWeek]).detail;
      expect(weekOnly).toMatchObject({ bigValue: '80', rings: [{ fraction: 0.8, color: 'fill' }], legend: [] });
      const shortOnly = detailFor([{ ...geminiWeek, resetsAt: NOW - 1 }, gemini5h]).detail;
      expect(shortOnly).toMatchObject({ bigValue: '40', rings: [{ fraction: 0.4, color: 'fill' }], legend: [] });
      const partialMulti = detailFor([geminiWeek, gemini5h, { ...claude5h, resetsAt: NOW - 1 }, claudeWeek]).detail;
      expect(partialMulti.groups?.find((group) => group.label === 'Gemini')?.rings.map((ring) => ring.fraction)).toEqual([0.4, 0.8]);
      expect(partialMulti.groups?.find((group) => group.label === 'Claude & GPT')).toMatchObject({
        rings: [{ fraction: 0.6, color: 'fill' }],
        legend: [],
      });
    });

    it('leaves non-Antigravity plugins and OpenAI, Claude, and GLM ring ordering untouched', () => {
      const otherEngine = { key: 'other:cli', providerId: 'acp-plugin:other:cli', name: 'Other Engine' };
      const otherSingle = detailFor([
        { label: 'Model · weekly', remainingPercent: 80, resetsAt: NOW + 5 * DAY, windowMinutes: 10_080 },
        { label: 'Model · 5h', remainingPercent: 40, resetsAt: NOW + 3 * HOUR, windowMinutes: 300 },
      ], otherEngine).detail;
      expect(otherSingle.rings.map((ring) => ring.fraction)).toEqual([0.8, 0.4]);
      expect(otherSingle.legend.map((item) => item.label)).toEqual(['Model · weekly 80%', 'Model · 5h 40%']);

      const otherMulti = detailFor([
        { label: 'Pool A · 5h', remainingPercent: 40, resetsAt: NOW + 3 * HOUR, windowMinutes: 300 },
        { label: 'Pool A · weekly', remainingPercent: 80, resetsAt: NOW + 5 * DAY, windowMinutes: 10_080 },
        { label: 'Pool B · weekly', remainingPercent: 60, resetsAt: NOW + 5 * DAY, windowMinutes: 10_080 },
      ], otherEngine).detail;
      expect(otherMulti.groups?.find((group) => group.label === 'Pool A')?.legend.map((item) => item.label)).toEqual([
        'Weekly 80%', '5-hour 40%',
      ]);

      const providerView = (id: string, name: string): ProviderView => ({
        id, name, source: 'builtin', agents: [], auth: { method: 'oauth' }, routing: {}, models: {}, connected: true,
      });
      const openai = codexSource(providerView('openai', 'OpenAI'), {
        planType: 'pro',
        primary: { usedPercent: 30, windowMinutes: 10_080, resetsAt: (NOW + 5 * DAY) / 1000 },
        secondary: { usedPercent: 60, windowMinutes: 300, resetsAt: (NOW + 2 * HOUR) / 1000 },
      }, NOW);
      const claude = claudeSource(providerView('anthropic', 'Claude'), {
        subscriptionType: 'max',
        fiveHour: { utilization: 25, resetsAt: (NOW + 3 * HOUR) / 1000 },
        sevenDay: { utilization: 45, resetsAt: (NOW + 4 * DAY) / 1000 },
        updatedAt: NOW,
      }, NOW);
      const glm = zhipuSource(providerView('glm', 'GLM Coding Plan'), {
        status: 'ready',
        stale: false,
        snapshot: {
          kind: 'zhipu-coding-plan-quota',
          noPlan: false,
          level: 'pro',
          fiveHour: { usedPercent: 20, resetsAt: NOW + 2 * HOUR },
          weekly: { usedPercent: 35, resetsAt: NOW + 4 * DAY },
          fetchedAt: NOW,
        },
      });
      const view = buildMenubarView(input([openai, claude, glm]));
      expect(view.details.openai).toMatchObject({
        bigValue: '70',
        rings: [{ fraction: 0.4, color: 'codex' }, { fraction: 0.7, color: 'codex2' }],
        legend: [{ label: '5-hour 40%', color: 'codex' }, { label: 'Weekly 70%', color: 'codex2' }],
      });
      expect(view.details.anthropic).toMatchObject({
        bigValue: '55',
        rings: [{ fraction: 0.75, color: 'claude' }, { fraction: 0.55, color: 'claude2' }],
        legend: [{ label: '5-hour 75%', color: 'claude' }, { label: 'Weekly 55%', color: 'claude2' }],
      });
      expect(view.details.glm).toMatchObject({
        bigValue: '65',
        rings: [{ fraction: 0.8, color: 'fill' }, { fraction: 0.65, color: 'fill2' }],
        legend: [{ label: '5-hour 80%', color: 'fill' }, { label: 'Weekly 65%', color: 'fill2' }],
      });
    });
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
      actionLabel: 'Start a session with 主力订阅',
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
    expect(antigravity.windows.map((window) => window.kind)).toEqual(['session', 'week', 'week', 'session']);
    const view = buildMenubarView(input([antigravity]));
    const detail = view.details[antigravity.id];
    expect(detail.defaultGroupId).toBe('claude and gpt models');
    expect(detail.groups?.map((g) => [g.label, g.value])).toEqual([
      ['Gemini', '94%'],
      ['Claude & GPT', '92%'],
    ]);
    expect(detail.rings).toEqual([
      { fraction: 0.92, color: 'fill' },
      { fraction: 1, color: 'fill2' },
    ]);
    expect(detail.bigValue).toBe('92');
    expect(detail.bigCaption).toBe('Weekly left');
    expect(detail.legend.map((item) => item.label)).toEqual(['Weekly 92%', '5-hour 100%']);
    expect(detail.facts).toHaveLength(2);
    expect(detail.facts[1]).toMatchObject({ value: 'Full', sub: 'Starts on use' });
    expect(detail.footnote).toContain('grok-bot');
    const widget = buildUsageWidgetSnapshot(view, NOW, () => null);
    expect(widget?.sources[0].detail).toMatchObject({
      title: 'Antigravity · grok-bot',
      plan: 'Claude & GPT',
      rings: [
        { fraction: 0.92, color: 'ink' },
        { fraction: 1, color: 'ink2' },
      ],
      legend: [
        { label: 'Weekly 92%', color: 'ink' },
        { label: '5-hour 100%', color: 'ink2' },
      ],
    });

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
        rings: [
          { fraction: 0.98, color: 'ink' },
          { fraction: 0.95, color: 'ink2' },
        ],
        legend: [
          { label: locale === 'en' ? '5-hour 98%' : '5 小时 98%', color: 'ink' },
          { label: locale === 'en' ? 'Weekly 95%' : '本周 95%', color: 'ink2' },
        ],
      }),
    });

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

describe('Claude two-window quota', () => {
  const providerView = (id: string, name: string): ProviderView => ({
    id, name, source: 'builtin', agents: [], auth: { method: 'oauth' }, routing: {}, models: {}, connected: true,
  });
  const claude = (
    fiveHour: number | null,
    sevenDay: number | null,
    scoped: { modelDisplayName: string; modelId: string; utilization: number; resetsAt: number }[] = [],
  ) => claudeSource(providerView('anthropic', 'Claude'), {
    subscriptionType: 'max',
    fiveHour: fiveHour === null ? null : { utilization: fiveHour, resetsAt: (NOW + 2 * HOUR) / 1000 },
    sevenDay: sevenDay === null ? null : { utilization: sevenDay, resetsAt: (NOW + 3 * DAY) / 1000 },
    scoped,
    updatedAt: NOW,
  } as never, NOW);

  it('passes both global Claude windows to widgets and routes without changing the primary value', () => {
    const source = claude(95, 40, [
      { modelDisplayName: 'Fable', modelId: 'claude-fable', utilization: 1, resetsAt: (NOW + 3 * DAY) / 1000 },
    ]);
    const fable = { id: 'claude-fable', name: 'Fable' };
    const daily: MenubarRouteInput = { kind: 'custom', id: 'daily', name: 'Daily', sources: [
      { model: fable, name: 'Claude', logoSvg: '',
        members: [{ providerId: 'anthropic', name: 'Claude', logoSvg: '', models: [fable] }] },
    ] };
    const view = buildMenubarView({ ...input([source]), routes: [daily] });
    expect(view.sources[0]).toMatchObject({ value: '60', valueUnit: '%', fill: 0.6, resetsAtMs: NOW + 3 * DAY });
    expect(view.sources[0]?.cycleFill).toBeUndefined();
    expect(view.sources[0]?.shortFill).toBeCloseTo(0.05, 5);
    expect(view.sources[0]?.weekFill).toBeCloseTo(0.6, 5);
    const route = view.routing?.nodes['a:' + source.id];
    expect(route?.cell).toMatchObject({ value: '60', fill: 0.6 });
    expect(route?.cell.shortFill).toBeCloseTo(0.05, 5);
    expect(route?.cell.weekFill).toBeCloseTo(0.6, 5);
    const modelRow = view.routing!.nodes[view.routing!.nodes['r:daily']!.childIds[0]!]!;
    expect(modelRow.cell.shortFill).toBeCloseTo(0.05, 5);
    expect(modelRow.cell.weekFill).toBeCloseTo(0.6, 5);

    const widget = buildUsageWidgetSnapshot(view, NOW, () => null);
    const account = widget?.sources.find(item => item.id === source.id);
    expect(account).toMatchObject({ value: '60', unit: '%', fill: 0.6 });
    expect(account?.shortFill).toBeCloseTo(0.05, 5);
    expect(account?.weekFill).toBeCloseTo(0.6, 5);
    const accountRoute = widget?.routing?.scopes.flatMap(scope => scope.sources)
      .find(item => (item.sourceId ?? item.id) === source.id);
    expect(accountRoute?.shortFill).toBeCloseTo(0.05, 5);
    expect(accountRoute?.weekFill).toBeCloseTo(0.6, 5);
    const modelRoute = widget?.routing?.scopes.find(scope => scope.id === 'routes')
      ?.sources.find(source => source.id === 'r:daily')?.children?.[0];
    expect(modelRoute?.shortFill).toBeCloseTo(0.05, 5);
    expect(modelRoute?.weekFill).toBeCloseTo(0.6, 5);
    const desktopWidget = buildUsageWidgetSnapshot(view, NOW, () => null, undefined, 'desktop');
    const desktopAccount = desktopWidget?.sources.find(item => item.id === source.id);
    expect(desktopAccount).toMatchObject({ value: '60', unit: '%', fill: 0.6 });
    expect(desktopAccount?.shortFill).toBeUndefined();
    expect(desktopAccount?.weekFill).toBeUndefined();
    expect(JSON.stringify(desktopWidget)).not.toMatch(/shortFill|weekFill/);
  });

  it.each([
    ['short above weekly', 20, 60, 0.8, 0.4],
    ['equal windows', 40, 40, 0.6, 0.6],
  ])('keeps both windows independent when %s', (_name, fiveHourUsed, sevenDayUsed, shortFill, weekFill) => {
    const view = buildMenubarView(input([claude(fiveHourUsed, sevenDayUsed)]));
    expect(view.sources[0]?.fill).toBeCloseTo(weekFill, 5);
    expect(view.sources[0]?.shortFill).toBeCloseTo(shortFill, 5);
    expect(view.sources[0]?.weekFill).toBeCloseTo(weekFill, 5);
    const widget = buildUsageWidgetSnapshot(view, NOW, () => null)?.sources[0];
    expect(widget?.fill).toBeCloseTo(weekFill, 5);
    expect(widget?.shortFill).toBeCloseTo(shortFill, 5);
    expect(widget?.weekFill).toBeCloseTo(weekFill, 5);
  });

  it('keeps an exhausted short window distinguishable from the weekly recovery layer', () => {
    const view = buildMenubarView(input([claude(100, 40)]));
    expect(view.sources[0]).toMatchObject({ value: '0', fill: 0 });
    expect(view.sources[0]?.cycleFill).toBeCloseTo(0.6, 5);
    expect(view.sources[0]?.shortFill).toBeCloseTo(0, 5);
    expect(view.sources[0]?.weekFill).toBeCloseTo(0.6, 5);
    const widget = buildUsageWidgetSnapshot(view, NOW, () => null)?.sources[0];
    expect(widget).toMatchObject({ value: '0', fill: 0 });
    expect(widget?.cycleFill).toBeCloseTo(0.6, 5);
    expect(widget?.shortFill).toBeCloseTo(0, 5);
    expect(widget?.weekFill).toBeCloseTo(0.6, 5);
  });

  it.each([
    ['missing short window', null, 40],
    ['missing weekly window', 95, null],
  ])('omits the pair when %s is absent', (_name, fiveHour, sevenDay) => {
    const view = buildMenubarView(input([claude(fiveHour, sevenDay)]));
    expect(view.sources[0]?.shortFill).toBeUndefined();
    expect(view.sources[0]?.weekFill).toBeUndefined();
    const widget = buildUsageWidgetSnapshot(view, NOW, () => null)?.sources[0];
    expect(widget?.shortFill).toBeUndefined();
    expect(widget?.weekFill).toBeUndefined();
  });

  it('leaves other providers unchanged', () => {
    const other = codex('codex-two', 0, {
      windows: [
        { kind: 'session', usedPercent: 95, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'week', usedPercent: 40, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      ],
    });
    const view = buildMenubarView(input([other]));
    expect(view.sources[0]?.shortFill).toBeUndefined();
    expect(view.sources[0]?.weekFill).toBeUndefined();
    expect(buildUsageWidgetSnapshot(view, NOW, () => null)?.sources[0]?.shortFill).toBeUndefined();
    expect(buildUsageWidgetSnapshot(view, NOW, () => null)?.sources[0]?.weekFill).toBeUndefined();
  });

  it('keeps pooled accounts independent and does not splice the multi-account route', () => {
    const first = {
      ...claude(95, 40),
      id: 'anthropic:account:first', pooled: true, account: 'first@example.com', accountKeys: ['claude:id:first'],
    };
    const second = {
      ...claude(20, 60),
      id: 'anthropic:account:second', pooled: true, account: 'second@example.com', accountKeys: ['claude:id:second'],
    };
    const route = {
      kind: 'merged' as const, id: 'auto:anthropic', name: 'Anthropic',
      members: ['first', 'second'].map(accountId => ({ providerId: 'anthropic', accountId, name: 'Claude', logoSvg: '' })),
    };
    const view = buildMenubarView({ ...input([first, second]), routes: [route] });
    const groupNode = Object.values(view.routing?.nodes ?? {}).find(node => node.childIds.length === 2);
    expect(groupNode?.cell.shortFill).toBeUndefined();
    expect(groupNode?.cell.weekFill).toBeUndefined();
    const children = groupNode!.childIds.map(id => view.routing!.nodes[id]!.cell);
    expect(children.map(cell => [cell.shortFill, cell.weekFill])).toEqual([
      [expect.closeTo(0.05, 5), expect.closeTo(0.6, 5)],
      [expect.closeTo(0.8, 5), expect.closeTo(0.4, 5)],
    ]);
    const routingScope = buildUsageWidgetSnapshot(view, NOW, () => null)?.routing?.scopes[0];
    const groupRoute = routingScope?.sources.find(source => source.children?.length === 2);
    expect(groupRoute?.shortFill).toBeUndefined();
    expect(groupRoute?.weekFill).toBeUndefined();
    expect(groupRoute?.children?.map(child => [child.shortFill, child.weekFill])).toEqual([
      [expect.closeTo(0.05, 5), expect.closeTo(0.6, 5)],
      [expect.closeTo(0.8, 5), expect.closeTo(0.4, 5)],
    ]);
  });

  it('passes both windows for a single-account Claude share without changing pooled or other shares', () => {
    const share = (providerId: string, providerLabel: string): ProviderShareReceived => ({
      shareId: 'one', memberId: 'member', providerId, providerLabel,
      deviceName: 'Cindy', hostDeviceId: 'not-disclosed', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
      status: 'active', hostOnline: true, hostCapable: true,
    });
    const account = (weekRemaining: number, shortRemaining: number): ProviderShareQuotaAccount => ({
      state: 'ready', updatedAt: NOW, balance: null, windows: [
        { kind: 'week', remainingPercent: weekRemaining, resetsAt: NOW + 3 * DAY, windowMinutes: 10_080, label: null },
        { kind: 'session', remainingPercent: shortRemaining, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, label: null },
      ],
    });
    const insights = (accounts: ProviderShareQuotaAccount[]): ProviderShareInsights => ({
      version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
      quota: { group: accounts.length > 1, partial: false, accounts },
    });

    const single = sharedSubscription(share('anthropic', 'Claude'), insights([account(60, 5)]), NOW)!;
    const singleView = buildMenubarView(input([single]));
    expect(singleView.sources[0]).toMatchObject({ value: '60', fill: 0.6 });
    expect(singleView.sources[0]?.shortFill).toBeCloseTo(0.05, 5);
    expect(singleView.sources[0]?.weekFill).toBeCloseTo(0.6, 5);
    const singleWidget = buildUsageWidgetSnapshot(singleView, NOW, () => null)?.sources[0];
    expect(singleWidget?.shortFill).toBeCloseTo(0.05, 5);
    expect(singleWidget?.weekFill).toBeCloseTo(0.6, 5);

    const pooled = sharedSubscription(share('anthropic', 'Claude'), insights([account(40, 5), account(60, 20)]), NOW)!;
    const pooledView = buildMenubarView(input([pooled]));
    expect(pooledView.sources[0]?.shortFill).toBeUndefined();
    expect(pooledView.sources[0]?.weekFill).toBeUndefined();
    expect(buildUsageWidgetSnapshot(pooledView, NOW, () => null)?.sources[0]?.shortFill).toBeUndefined();

    const openai = sharedSubscription(share('openai', 'Codex'), insights([account(60, 5)]), NOW)!;
    const openaiView = buildMenubarView(input([openai]));
    expect(openaiView.sources[0]?.shortFill).toBeUndefined();
    expect(openaiView.sources[0]?.weekFill).toBeUndefined();
  });
});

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

  it.each(['none', 'highest', 'all'])('uses the same ten-account Claude pool in mobile, desktop and routes with %s short-limited', blocked => {
    const accounts = [94, 100, 99, 98, 95, 95, 96, 99, 88, 89].map((remainingPercent, index) => ({
      state: 'ready', updatedAt: NOW, balance: null, windows: [
        { kind: 'week', remainingPercent, resetsAt: NOW + (index === 0 ? 74 * 60_000 : 68 * HOUR), windowMinutes: 10_080, label: null },
        { kind: 'session', remainingPercent: blocked === 'all' || (blocked === 'highest' && index === 1) ? 0 : 100,
          resetsAt: NOW + (index === 2 ? 30 : 60) * 60_000, windowMinutes: 300, label: null },
      ],
    }));
    const source = sharedSubscription({
      shareId: 'ten', memberId: 'member', providerId: 'anthropic', providerLabel: 'Claude',
      deviceName: 'private-device', hostDeviceId: 'remote', owner: { displayName: 'private-owner', avatarUrl: null, region: 'global' },
      status: 'active', hostOnline: true, hostCapable: true,
    }, {
      version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' },
      usage: null, quota: { group: true, partial: false, accounts },
    }, NOW)!;
    const received = member('anthropic', undefined, { agentDeviceId: source.id });
    const view = routed([source], [
      { kind: 'merged', id: 'auto:anthropic', name: 'Anthropic', members: [received] },
      { kind: 'custom', id: 'daily', name: 'Daily', sources: [
        { model: fable, name: 'Claude', logoSvg: '', members: [received] },
      ] },
    ], { privacy: true });
    const expected = { value: blocked === 'all' ? '0' : '95', accountCount: 10,
      resetsAtMs: NOW + (blocked === 'all' ? 30 : 74) * 60_000 };
    expect(view.sources[0]).toMatchObject(expected);
    expect(view.routing?.nodes['r:daily']?.cell).toMatchObject(expected);
    const mobile = buildUsageWidgetSnapshot(view, NOW, () => null);
    expect(mobile?.sources[0]).toMatchObject(expected);
    expect(JSON.stringify(mobile)).not.toMatch(/private-device|private-owner|shared-0/);
    if (blocked !== 'all') expect(view.sources[0]).toMatchObject({ unusedAtReset: true, expiringPercent: 9 });
    else expect(view.sources[0]?.unusedAtReset).toBeUndefined();
  });

  it.each([
    { name: 'dates the warning by the account about to waste quota', soonLeft: 0, laterLeft: 90, laterResetMs: 20 * HOUR, unused: true },
    { name: 'keeps quiet when no account will waste quota', soonLeft: 0, laterLeft: 40, laterResetMs: 5 * DAY, unused: false },
  ])('$name in a shared pool', ({ soonLeft, laterLeft, laterResetMs, unused }) => {
    const account = (remainingPercent: number, resetsAt: number) => ({
      state: 'ready', updatedAt: NOW, balance: null,
      windows: [{ kind: 'week', remainingPercent, resetsAt, windowMinutes: 10_080, label: null }],
    });
    const source = sharedSubscription({
      shareId: 'pair', memberId: 'member', providerId: 'anthropic', providerLabel: 'Claude', deviceName: 'device', hostDeviceId: 'remote',
      owner: { displayName: 'Friend', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true,
    }, {
      version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
      quota: { group: true, partial: false, accounts: [account(soonLeft, NOW + HOUR), account(laterLeft, NOW + laterResetMs)] },
    }, NOW)!;
    const cell = routed([source], [{ kind: 'merged', id: 'auto:anthropic', name: 'Anthropic',
      members: [member('anthropic', undefined, { agentDeviceId: source.id })] }]).sources[0]!;
    expect(cell).toMatchObject({ value: String((soonLeft + laterLeft) / 2), accountCount: 2,
      resetsAtMs: NOW + (unused ? laterResetMs : HOUR), whenLevel: unused ? 'warn' : 'normal' });
    expect(cell.unusedAtReset).toBe(unused ? true : undefined);
  });

  it('computes the next recovery fact from the whole shared pool instead of one synthetic member', () => {
    const accounts = Array.from({ length: 10 }, (_, index) => ({
      state: 'ready' as const, updatedAt: NOW, balance: null,
      windows: [{ kind: 'week' as const, remainingPercent: 20, resetsAt: NOW + (index === 0 ? DAY : 5 * DAY),
        windowMinutes: 10_080, label: null }],
    }));
    const source = sharedSubscription({
      shareId: 'recovery', memberId: 'member', providerId: 'anthropic', providerLabel: 'Claude', deviceName: 'device', hostDeviceId: 'remote',
      owner: { displayName: 'Friend', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true,
    }, {
      version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
      quota: { group: true, partial: false, accounts },
    }, NOW)!;
    const view = buildMenubarView(input([source]));
    expect(view.details[source.id]?.facts.find(fact => fact.label === 'Next recovery'))
      .toMatchObject({ value: '+8% resets', sub: 'in 1 day' });
  });

  it.each([
    { providerId: 'anthropic', localId: 'anthropic', family: 'claude', capacityPlan: 'max_20x' },
    { providerId: 'openai-0b90b56c', localId: 'openai', family: 'codex', capacityPlan: 'Pro' },
  ] as const)('weighs shared $providerId seats like local accounts of that provider, not like a small Antigravity pool', ({ providerId, localId, family, capacityPlan }) => {
    const week = (usedPercent: number) => [{ kind: 'week' as const, usedPercent, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 }];
    const antigravity = [1, 2, 3, 4].map(index => {
      const id = `acp-plugin:antigravity:agy${index}`;
      return codex(id, 0, { providerId: id, family: 'plugin', brand: 'Antigravity', plan: 'Pro', windows: [
        { kind: 'week', label: 'Gemini models · weekly', models: ['gemini-4-neon'], usedPercent: 0, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
        { kind: 'week', label: 'Claude and GPT models · weekly', models: ['claude-opus-5-6'], usedPercent: 90, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      ] });
    });
    const shared = sharedSubscription({
      shareId: 'seats', memberId: 'member', providerId, providerLabel: 'Seats', deviceName: 'device', hostDeviceId: 'remote',
      owner: { displayName: 'Friend', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true,
    }, {
      version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
      quota: { group: true, partial: false, accounts: Array.from({ length: 10 }, () => ({ state: 'ready', updatedAt: NOW, balance: null,
        windows: [{ kind: 'week', remainingPercent: 95, resetsAt: NOW + 3 * DAY, windowMinutes: 10_080, label: null }] })) },
    }, NOW)!;
    const cell = routed([codex(localId, 0, { providerId: localId, family, plan: null, capacityPlan, windows: week(80) }), ...antigravity, shared], [{
      kind: 'merged', id: 'auto:merged', name: 'Merged', members: [member(localId),
        ...antigravity.map(source => member(source.providerId, undefined, { models: [{ id: 'claude-opus-5-6', name: 'Opus 5.6' }] })),
        member(providerId, undefined, { agentDeviceId: shared.id })],
    }]).routing?.nodes['m:auto:merged']?.cell;
    expect(cell?.accountCount).toBe(15);
    expect(Number(cell?.value)).toBeGreaterThan(80);
  });

  it.each([
    { tier: undefined, value: '88' }, { tier: 'max-20x', value: '88' }, { tier: 'max-5x', value: '83' }, { tier: 'team', value: '70' },
  ])('weighs ten shared Claude seats by the plan tier $tier the sharer sent', ({ tier, value }) => {
    const shared = sharedSubscription({
      shareId: 'seats', memberId: 'member', providerId: 'anthropic', providerLabel: 'Seats', deviceName: 'device', hostDeviceId: 'remote',
      owner: { displayName: 'Friend', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true,
    }, {
      version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
      quota: { group: true, partial: false, accounts: Array.from({ length: 10 }, () => ({ state: 'ready', updatedAt: NOW, balance: null,
        ...(tier ? { capacityTier: tier } : {}),
        windows: [{ kind: 'week', remainingPercent: 95, resetsAt: NOW + 3 * DAY, windowMinutes: 10_080, label: null }] })) },
    }, NOW)!;
    const local = codex('anthropic', 80, { providerId: 'anthropic', family: 'claude', plan: null, capacityPlan: 'max_20x' });
    const view = routed([local, shared], [{ kind: 'merged', id: 'auto:anthropic', name: 'Anthropic',
      members: [member('anthropic'), member('anthropic', undefined, { agentDeviceId: shared.id })] }]);
    expect(view.routing?.nodes['m:auto:anthropic']?.cell).toMatchObject({ value, accountCount: 11 });
    expect(view.sources.find(source => source.id === shared.id)).toMatchObject({ value: '95', accountCount: 10 });
    expect(JSON.stringify(buildUsageWidgetSnapshot(view, NOW, () => null))).not.toContain('max-5x');
  });

  it('counts all authorized OpenAI accounts once in a merged provider and shows the readable pool on the standalone share', () => {
    const local = [10, 20, 30, 40].map((remaining, index) =>
      pooled(index ? `openai:account:${index}` : 'openai', 'openai', 100 - remaining));
    const account = (remainingPercent: number, resetsAt = NOW + DAY) => ({
      state: 'ready', updatedAt: NOW, balance: null,
      windows: [{ kind: 'week', remainingPercent, resetsAt, windowMinutes: 10_080, label: null }],
    });
    const shared = sharedSubscription({
      shareId: 'one', memberId: 'member', providerId: 'openai', providerLabel: 'OpenAI',
      deviceName: 'Cindy', hostDeviceId: 'remote', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
      status: 'active', hostOnline: true, hostCapable: true,
    }, {
      version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' },
      usage: null, quota: { group: true, partial: true, accounts: [
        ...[95, 96, 97, 98, 99].map(n => account(n)), account(100, NOW), { ...account(100), state: 'offline' },
      ] },
    }, NOW)!;
    const received = member('openai', undefined, { agentDeviceId: shared.id });
    const view = routed([...local, shared], [{
      kind: 'merged', id: 'auto:openai', name: 'OpenAI', members: [member('openai'), received, received],
    }]);
    expect(view.routing?.nodes['m:auto:openai']?.cell).toMatchObject({ value: '65', accountCount: 9 });
    expect(view.sources.find(source => source.id === shared.id)).toMatchObject({ value: '97', accountCount: 5 });
    expect(shared.windows).toMatchObject([{ usedPercent: 1 }]);
  });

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
    const snapshot = buildUsageWidgetSnapshot(view, NOW, () => null, undefined, 'mobile', [mimo, qianfan, other]);
    expect(JSON.stringify(snapshot)).not.toContain(qianfan.id);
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
    expect(routing.nodes['a:solo']).toMatchObject({ title: 'Codex', cell: { name: 'Codex' }, detailId: 'solo' });
    expect(routing.nodes['a:solo'].cell.accountCount).toBeUndefined();
    const colliding = routed([...anthropicPool, codex('alpha', 40), codex('beta', 20)], [anthropicRoute]).routing!;
    expect([colliding.nodes['a:alpha'].cell.name, colliding.nodes['a:beta'].cell.name]).toEqual(['alpha', 'beta']);
    const accounts = merged.childIds.map((id) => routing.nodes[id]);
    expect(accounts.map((node) => [node.cell.value, node.cell.level, node.cell.emphasized, node.detailId])).toEqual([
      ['0', 'error', false, 'anthropic'], ['92', 'normal', false, 'anthropic:account:sub2'],
    ]);
    for (const node of accounts) expect(view.details[node.detailId!]).toBeDefined();
    expect(view.sources.map((cell) => cell.id)).toEqual(['anthropic', 'anthropic:account:sub2', 'solo']);
  });

  it('shares the selected top layer with widgets, island and lowest status without losing flat account readings', () => {
    const smart: MenubarRouteInput = { kind: 'custom', id: 'smart', name: 'Daily', sources: [
      { model: fable, name: 'Anthropic', logoSvg: '', members: [member('anthropic', 'sub2')] },
    ] };
    const view = (routingScope?: MenubarSettings['routingScope']) =>
      routed([...anthropicPool, cindyBalance()], [anthropicRoute, smart], { order: ['anthropic', 'anthropic:account:sub2', 'cindy'], routingScope });
    const providers = view();
    const mobile = buildUsageWidgetSnapshot(providers, NOW, () => null)!;
    expect(mobile.sources.map(source => source.value)).toEqual(['0', '92', '$12.00']);
    expect(mobile.routing).toMatchObject({
      defaultScope: 'merged', allModelsLabel: 'All models',
      scopes: [
        { id: 'merged', label: 'Providers', sources: [
          { name: 'Anthropic', value: '46', accountCount: 2, children: [
            { sourceId: 'anthropic', value: '0' }, { sourceId: 'anthropic:account:sub2', value: '92' },
          ] },
          { kind: 'balance' },
        ] },
        { id: 'routes', sources: [{ name: 'Daily', logo: 'route', value: '92' }, { kind: 'balance' }] },
      ],
    });
    expect(providers.statusTextByMode.lowest).toBe('46%');
    expect(buildAgentIslandQuota(providers).map(item => [item.text, item.lowest])).toEqual([['46%', true], ['$12.00', false]]);
    const routes = view('routes');
    expect(buildAgentIslandQuota(routes).map(item => item.text)).toEqual(['92%', '$12.00']);
    const mac = buildUsageWidgetSnapshot(routes, NOW, () => null, undefined, 'desktop')!;
    expect(mac.routing?.scopes.map(scope => scope.id)).toEqual(['routes']);
    expect(mac.routing?.scopes[0]?.sources[0]).not.toHaveProperty('children');
    expect(buildUsageWidgetSnapshot(view('all'), NOW, () => null, undefined, 'desktop')!.routing).toBeUndefined();
    expect(buildAgentIslandQuota(view('all')).map(item => item.text)).toEqual(['0%', '92%', '$12.00']);
  });

  it('falls back to measured providers when the preferred smart route has no quota', () => {
    const smart: MenubarRouteInput = { kind: 'custom', id: 'missing', name: 'Daily', sources: [
      { model: fable, name: 'Unavailable', logoSvg: '', members: [member('missing')] },
    ] };
    const view = routed(anthropicPool, [anthropicRoute, smart], { routingScope: 'routes' });
    expect(view.routing?.defaultScope).toBe('routes');
    expect(view.statusTextByMode.lowest).toBe('46%');
    expect(buildAgentIslandQuota(view).map(item => item.text)).toEqual(['46%']);
    for (const target of ['desktop', 'mobile'] as const) {
      expect(buildUsageWidgetSnapshot(view, NOW, () => null, undefined, target)?.routing).toMatchObject({
        defaultScope: 'merged', scopes: [{ id: 'merged', sources: [{ name: 'Anthropic', value: '46' }] }],
      });
    }
  });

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
    expect(routing.nodes['a:anthropic'].cell).toMatchObject({ name: 'Claude', value: '92', when: '3d' });
    expect(routing.nodes['a:solo'].cell).toMatchObject({ name: 'Codex', value: '99' });
    const rows = routing.nodes['r:daily'].childIds.map((id) => routing.nodes[id]);
    expect(rows.map((node) => [node.title, node.cell.name, node.cell.value, node.cell.when])).toEqual([
      ['Fable 5.2 · Anthropic', 'Fable 5.2', '69', '2d'],
      ['GPT-6 Astra · OpenAI', 'GPT-6 Astra', '99', routing.nodes['a:solo'].cell.when],
      ['Gone · Signed out', 'Gone', null, 'No reading'],
    ]);
    expect(routing.nodes['r:daily']).toMatchObject({
      cell: { value: '92', when: '2d', whenLevel: 'normal', resetsAtMs: NOW + 2 * DAY, accountCount: 2 },
      subtitle: '3 models',
      headlinePrimary: 'Daily driver has 92% left.',
    });
    expect(routed([claude, codex('solo', 1)], routes, { routingScope: 'routes' }).routing!.defaultScope).toBe('routes');
  });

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
    const emptyCandidateRoutes = menubarRouteInputs({
      sourceRoutes: [{ ...parent, sources, strategy: 'expiring' }],
      routes: [],
    }, { providers: [], pluginEngines: [], modelName: () => null });
    const fallbackNodes = routed(accounts, emptyCandidateRoutes).routing!.nodes;
    expect(fallbackNodes['m:auto:antigravity'].cell.value).toBe('42');
    for (const id of fallbackNodes['m:auto:antigravity'].childIds) {
      expect(fallbackNodes[id]).toMatchObject({ cell: { resetsAtMs: NOW + 3 * DAY }, detailGroupId: 'gemini models' });
    }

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

    const mixedFallbackNodes = routed([claudeOnlyLocal, accounts[1]!], emptyCandidateRoutes).routing!.nodes;
    expect(mixedFallbackNodes['m:auto:antigravity'].cell).toMatchObject({ value: '50', fill: 0.5 });
    expect(mixedFallbackNodes['m:auto:antigravity'].childIds.map((id) => mixedFallbackNodes[id].cell.value)).toEqual(['20', '80']);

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

  it('scopes manually created Antigravity smart providers and placeholder Gemini display names to Gemini', () => {
    const providerId = 'acp-plugin:cindy-antigravity-acp:agy';
    const parent = { id: 'custom:gemini-team', name: 'Team Gemini' };
    const sources = [{ providerId }, { providerId, agentDeviceId: 'mini' }];
    const placeholderGemini = 'MODEL_PLACEHOLDER_M37';
    const routes = menubarRouteInputs({
      sourceRoutes: [{ ...parent, sources, strategy: 'expiring' }],
      routes: [
        {
          id: 'custom:gemini-team:gemini',
          name: 'Gemini 3.1 Pro',
          parent,
          strategy: 'expiring',
          candidates: sources.map((source) => ({ ...source, agentKind: 'acp', model: placeholderGemini })),
        },
        {
          id: 'custom:gemini-team:claude',
          name: 'Claude Opus 4.6',
          parent,
          strategy: 'expiring',
          candidates: sources.map((source) => ({ ...source, agentKind: 'acp', model: fable.id })),
        },
      ],
    }, {
      providers: [],
      pluginEngines: [],
      modelName: (id) => (id === placeholderGemini ? 'Gemini 3.1 Pro' : null),
    });
    const accounts = sources.map(({ agentDeviceId }, index) => {
      const account = pluginEngineSource({ key: 'cindy-antigravity-acp:agy', name: 'Google Gemini', providerId }, {
        updatedAt: NOW,
        windows: [
          { label: 'Gemini Models · weekly', models: [placeholderGemini], remainingPercent: index ? 90 : 70, resetsAt: NOW + 4 * DAY, windowMinutes: 10080 },
          { label: 'Claude and GPT models · weekly', models: [fable.id], remainingPercent: 0, resetsAt: NOW + 2 * DAY, windowMinutes: 10080 },
        ],
      }, NOW, agentDeviceId);
      return agentDeviceId
        ? { ...account, id: 'remote:mini:' + providerId, device: { id: agentDeviceId, name: 'Mac mini' } }
        : account;
    });
    const nodes = routed(accounts, routes).routing!.nodes;
    expect(nodes['m:custom:gemini-team'].cell.value).toBe('80');
    expect(nodes['m:custom:gemini-team'].childIds.map((id) => nodes[id].cell.value)).toEqual(['70', '90']);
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
    expect(provider.cell).toMatchObject({ value: '47', when: '14h', whenLevel: 'warn', expiringPercent: 21, resetsAtMs: NOW + 14 * HOUR });
    expect(provider.childIds.map((id) => [routing.nodes[id].cell.value, routing.nodes[id].cell.when])).toEqual([['50', '3d'], ['44', '14h']]);
    expect(routing.nodes['a:' + providerId]).toMatchObject({ cell: { value: '80', when: '4d' } });
    expect(routing.scopes[0]).toMatchObject({
      headlineSecondary: '1 quota refills soon, so use it freely.',
      headlineAlert: true,
      headlineExpiringPercent: 21,
      headlineExpiringBadge: '1 to use freely',
    });
    expect(provider.headlineExpiringBadge).toBe('1 to use freely');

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
    expect(routing.nodes['m:auto:openai']).toMatchObject({
      cell: { value: '93', level: 'normal', when: '20h', whenLevel: 'warn', resetsAtMs: NOW + 20 * HOUR, unusedAtReset: true, expiringPercent: 43 },
      headlineSecondary: '1 quota refills soon, so use it freely.', headlineAlert: true, headlineExpiringPercent: 43,
    });
    expect(routing.nodes['m:auto:openai'].childIds.map((id) => routing.nodes[id].cell.expiringPercent)).toEqual([undefined, 86]);
    expect(routing.scopes[0]).toMatchObject({ headlineSecondary: '1 quota refills soon, so use it freely.', headlineAlert: true, headlineExpiringPercent: 43 });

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

  it('resolves remote plugin engine display names in merged and custom routes without leaking raw acp-plugin ids', () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const orbitProviderId = 'acp-plugin:_root__remote-orbit:orbit';
    const studio = { id: 'studio', name: 'Studio' };
    const geminiWindows = (usedPercent: number) => [
      { kind: 'week' as const, label: 'Gemini Models · weekly', displayLabel: 'Gemini Models · weekly', models: ['gemini-4-neon'], usedPercent, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
    ];
    const localAgy = codex(agyProviderId, 10, {
      providerId: agyProviderId,
      family: 'plugin',
      brand: 'Google Gemini',
      account: 'local@example.com',
      plan: 'Google AI Pro',
      pooled: true,
      windows: geminiWindows(10),
    });
    const remoteAgy = [
      codex(`remote:studio:${agyProviderId}`, 100, {
        providerId: agyProviderId,
        family: 'plugin',
        brand: 'Google Gemini',
        account: 'sub1@huang.co',
        plan: 'Google AI Ultra',
        pooled: true,
        device: studio,
        windows: geminiWindows(100),
      }),
      codex(`remote:studio:${agyProviderId}:account:dash`, 99, {
        providerId: agyProviderId,
        family: 'plugin',
        brand: 'Google Gemini',
        account: 'dashhuang@gmail.com',
        plan: 'Google AI Ultra',
        pooled: true,
        device: studio,
        windows: geminiWindows(99),
      }),
      codex(`remote:studio:${agyProviderId}:account:sub2`, 53, {
        providerId: agyProviderId,
        family: 'plugin',
        brand: 'Google Gemini',
        account: 'sub2@huang.co',
        plan: 'Google AI Ultra',
        pooled: true,
        device: studio,
        windows: geminiWindows(53),
      }),
    ];
    const remoteClaudeSameEmail = codex('remote:studio:anthropic', 25, {
      providerId: 'anthropic',
      family: 'claude',
      brand: 'Claude',
      account: 'sub1@huang.co',
      plan: 'Max',
      pooled: true,
      device: studio,
    });
    const remoteOrbit = [
      codex(`remote:studio:${orbitProviderId}`, 20, {
        providerId: orbitProviderId,
        family: 'plugin',
        brand: 'Orbit',
        account: 'first@example.com',
        pooled: true,
        device: studio,
      }),
      codex(`remote:studio:${orbitProviderId}:account:second`, 40, {
        providerId: orbitProviderId,
        family: 'plugin',
        brand: 'Orbit',
        account: 'second@example.com',
        pooled: true,
        device: studio,
      }),
    ];
    const allSources = [localAgy, ...remoteAgy, remoteClaudeSameEmail, ...remoteOrbit];
    const config = {
      sourceRoutes: [
        {
          id: 'auto:antigravity',
          name: 'Google Gemini',
          strategy: 'expiring' as const,
          sources: [{ providerId: agyProviderId }, { providerId: agyProviderId, agentDeviceId: 'studio' }],
        },
        {
          id: 'auto:orbit',
          name: 'Orbit',
          strategy: 'expiring' as const,
          sources: [
            { providerId: 'codex-local' },
            { providerId: orbitProviderId, agentDeviceId: 'studio' },
          ],
        },
      ],
      routes: [
        {
          id: 'expert',
          name: 'Expert',
          strategy: 'expiring' as const,
          candidates: [
            { agentKind: 'acp' as const, providerId: agyProviderId, agentDeviceId: 'studio', model: 'gemini-4-neon' },
            { agentKind: 'acp' as const, providerId: agyProviderId, agentDeviceId: 'offline-pc', model: 'gemini-4-neon' },
            { agentKind: 'acp' as const, providerId: orbitProviderId, agentDeviceId: 'studio', model: 'orbit-pro' },
          ],
        },
      ],
    };

    const withCatalogSources = menubarRouteInputs(config, {
      providers: [],
      pluginEngines: [],
      sources: allSources,
      modelName: () => null,
    });
    const view = routed([...allSources, codex('local', 15, { providerId: 'codex-local' })], withCatalogSources);
    const nodes = view.routing!.nodes;
    expect(JSON.stringify(nodes)).not.toContain('acp-plugin:_root__cindy-antigravity-acp:agy ·');
    const studioAgyNode = nodes[`m:auto:antigravity/s:studio:${agyProviderId}`];
    expect(studioAgyNode).toMatchObject({
      title: 'Google Gemini · Studio',
      cell: { name: 'Studio', accountCount: 3 },
    });
    expect(studioAgyNode.childIds.map((id) => nodes[id].cell.name)).toEqual([
      'sub1 · Studio',
      'dashhuang · Studio',
      'sub2 · Studio',
    ]);
    expect(nodes[`m:auto:orbit/s:studio:${orbitProviderId}`]).toMatchObject({
      title: 'Orbit · Studio',
      cell: { name: 'Studio', accountCount: 2 },
    });
    expect(nodes['r:expert/c:0'].title).toBe('Gemini 4 Neon · Google Gemini · Studio');
    expect(nodes['r:expert/c:1'].title).toBe('Gemini 4 Neon · Google Gemini');
    expect(nodes['r:expert/c:2'].title).toBe('orbit-pro · Orbit · Studio');

    const withoutCatalogSources = menubarRouteInputs(config, {
      providers: [],
      pluginEngines: [],
      modelName: () => null,
    });
    const fallbackNodes = routed([...allSources, codex('local', 15, { providerId: 'codex-local' })], withoutCatalogSources).routing!.nodes;
    expect(fallbackNodes[`m:auto:antigravity/s:studio:${agyProviderId}`]).toMatchObject({
      title: 'Google Gemini · Studio',
      cell: { name: 'Studio' },
    });
    expect(fallbackNodes[`m:auto:orbit/s:studio:${orbitProviderId}`]).toMatchObject({
      title: 'Orbit · Studio',
      cell: { name: 'Studio' },
    });
    expect(fallbackNodes['r:expert/c:2'].title).toBe('orbit-pro · Orbit · Studio');

    const legacyRemoteAgy = remoteAgy.map((item) => ({ ...item, brand: 'Antigravity' }));
    const legacyRoutes = menubarRouteInputs(config, {
      providers: [],
      pluginEngines: [],
      sources: [localAgy, ...legacyRemoteAgy],
      modelName: () => null,
    });
    const legacyNode = routed([localAgy, ...legacyRemoteAgy], legacyRoutes).routing!.nodes[`m:auto:antigravity/s:studio:${agyProviderId}`];
    expect(legacyNode).toMatchObject({
      title: 'Antigravity · Studio',
      cell: { name: 'Studio' },
    });
  });

  it.each(['catalog', 'snapshot fallback'])('keeps shared plugin route headings separate from sharer identity (%s)', (path) => {
    const providerId = 'acp-plugin:orbit:orbit';
    const shared = codex('share:orbit', 20, {
      providerId,
      family: 'shared',
      brand: 'Orbit',
      account: null,
      plan: null,
      shared: { label: 'Private sharer', ownerName: 'Private sharer', note: '' },
    });
    const routes = menubarRouteInputs({
      routes: [{
        id: 'expert',
        name: 'Expert',
        strategy: 'expiring',
        candidates: [{ agentKind: 'acp', providerId, agentDeviceId: shared.id, model: 'orbit-pro' }],
      }],
    }, {
      providers: [],
      pluginEngines: [],
      sources: path === 'catalog' ? [shared] : [],
      modelName: () => 'Orbit Pro',
    });

    const visible = routed([shared], routes, { privacy: false });
    expect(visible.routing!.nodes['r:expert/c:0'].title).toBe('Orbit Pro · Orbit');
    expect(visible.sources[0].name).toBe('Private sharer');

    const hidden = routed([shared], routes, { privacy: true });
    expect(hidden.routing!.nodes['r:expert/c:0'].title).toBe('Orbit Pro · Orbit');
    expect(hidden.sources[0].name).toBe('Orbit');
    expect(JSON.stringify(hidden)).not.toContain('Private sharer');
  });

  it('populates unified compact flat header fields and expiring pill metadata without routes', () => {
    const own = codex('own', 20, { windows: [{ kind: 'week', usedPercent: 20, resetsAtMs: NOW + 18 * HOUR, windowMinutes: 10_080 }] });
    const shared = codex('shared', 10, {
      shared: { label: 'Alex', note: 'Shared' },
      windows: [{ kind: 'week', usedPercent: 10, resetsAtMs: NOW + 10 * HOUR, windowMinutes: 10_080 }],
    });
    const calm = codex('calm', 40, { windows: [{ kind: 'week', usedPercent: 40, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080 }] });
    const drained = codex('drained', 92, { windows: [{ kind: 'week', usedPercent: 92, resetsAtMs: NOW + 4 * HOUR, windowMinutes: 10_080 }] });
    const view = buildMenubarView(input([own, shared, calm, drained]));
    expect(view.routing).toBeUndefined();
    expect(view.providersLabel).toBe('Providers');
    expect(view.expiringLabel).toBe('Use freely');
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
    const own = codex('own', 20, { windows: [{ kind: 'session', usedPercent: 85, resetsAtMs: NOW + HOUR, windowMinutes: 300 }, week] });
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
    expect(merged.cell).toMatchObject({
      value: '93',
      fill: 0.93,
      expiringPercent: 27,
      when: '12h',
      whenLevel: 'warn',
      unusedAtReset: true,
    });
    expect(merged.headlineExpiringPercent).toBe(27);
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
    expect(partialMerged.cell).toMatchObject({
      value: '80',
      fill: 0.8,
      when: '4d',
      whenLevel: 'normal',
      level: 'normal',
    });
    expect(partialMerged.cell.cycleFill).toBeUndefined();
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
    for (const target of ['desktop', 'mobile'] as const) {
      const snapshot = buildUsageWidgetSnapshot(allView, NOW, () => null, undefined, target);
      expect(snapshot?.routing?.scopes[0]?.sources).toMatchObject([
        { value: '0', fill: 0, cycleFill: 0.7, resetsAtMs: NOW + HOUR, accountCount: 2 },
      ]);
    }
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

  it('keeps the Anthropic mark on merged Anthropic routes when lending Antigravity accounts are lifted or sorted first', () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:antigravity';
    const anthropicLogo = logoForKind('anthropic', 'Anthropic');
    const googleLogo = logoForKind('google', 'Google Gemini');
    const claudeWindow = {
      kind: 'week' as const,
      label: 'Claude and GPT models · weekly',
      displayLabel: 'Claude and GPT models · weekly',
      models: ['claude-opus-4-6'],
      usedPercent: 92,
      resetsAtMs: NOW + 8 * HOUR,
      windowMinutes: 10_080,
    };
    const geminiWindow = {
      kind: 'week' as const,
      label: 'Gemini Models · weekly',
      displayLabel: 'Gemini Models · weekly',
      models: ['gemini-4-neon'],
      usedPercent: 25,
      resetsAtMs: NOW + 3 * DAY,
      windowMinutes: 10_080,
    };
    const agyAccount = (suffix: string): MenubarSubscriptionInput => ({
      ...codex(`${agyProviderId}:account:${suffix}`, 0),
      providerId: agyProviderId,
      family: 'plugin',
      logoSvg: googleLogo,
      brand: 'Google Gemini',
      account: `${suffix}@example.com`,
      pooled: true,
      windows: [geminiWindow, claudeWindow],
    });
    const agyA = agyAccount('a');
    const agyB = agyAccount('b');
    const anthropicPayg: MenubarSourceInput = {
      kind: 'payg',
      id: 'anthropic',
      providerId: 'anthropic',
      logoSvg: anthropicLogo,
      name: 'Anthropic',
      billing: 'api',
    };
    const anthropicSub = codex('anthropic', 40, {
      providerId: 'anthropic',
      family: 'claude',
      logoSvg: anthropicLogo,
      brand: 'Claude',
    });

    const autoConfig = {
      sourceRoutes: [
        {
          id: 'auto:anthropic',
          name: 'Anthropic',
          strategy: 'expiring' as const,
          auto: true as const,
          sources: [
            { providerId: 'anthropic' },
            { providerId: agyProviderId, sameModelsOnly: true as const },
          ],
        },
        {
          id: 'auto:antigravity',
          name: 'Google Gemini',
          strategy: 'expiring' as const,
          auto: true as const,
          sources: [{ providerId: agyProviderId }],
        },
      ],
      routes: [
        {
          id: 'src:auto:anthropic:opus',
          name: 'Claude Opus 4.6',
          strategy: 'expiring' as const,
          parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-4-6' },
          candidates: [
            { agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-4-6' },
            { agentKind: 'acp' as const, providerId: agyProviderId, model: 'claude-opus-4-6' },
          ],
        },
        {
          id: 'daily',
          name: 'Daily',
          strategy: 'expiring' as const,
          candidates: [
            {
              agentKind: 'cc' as const,
              providerId: 'anthropic',
              model: 'claude-opus-4-6',
              merged: { id: 'auto:anthropic', model: 'claude-opus-4-6' },
            },
          ],
        },
      ],
    };

    const liftedRoutes = menubarRouteInputs(autoConfig, {
      providers: [],
      pluginEngines: [],
      sources: [agyA, agyB, anthropicPayg],
      modelName: () => 'Claude Opus 4.6',
    });
    const liftedView = routed([agyA, agyB, anthropicPayg], liftedRoutes);
    const liftedAnthropic = liftedView.routing!.nodes['m:auto:anthropic'];
    expect(liftedAnthropic.cell.logoSvg).toBe(anthropicLogo);
    expect(liftedAnthropic.cell.accountCount).toBe(2);
    expect(liftedAnthropic.childIds.map((childId) => liftedView.routing!.nodes[childId].cell.logoSvg)).toEqual([
      googleLogo,
      googleLogo,
    ]);
    expect(liftedView.routing!.nodes['m:auto:antigravity'].cell.logoSvg).toBe(googleLogo);
    expect(liftedView.routing!.nodes['r:daily/c:0'].cell.logoSvg).toBe(anthropicLogo);

    const agyOnlyRoutes = menubarRouteInputs(autoConfig, {
      providers: [],
      pluginEngines: [],
      sources: [agyA, agyB],
      modelName: () => 'Claude Opus 4.6',
    });
    const agyOnlyView = routed([agyA, agyB], agyOnlyRoutes);
    expect(agyOnlyView.routing!.nodes['m:auto:anthropic'].cell.logoSvg).toBe(anthropicLogo);
    expect(agyOnlyView.routing!.nodes['r:daily/c:0'].cell.logoSvg).toBe(anthropicLogo);

    const singleLendingRoutes = menubarRouteInputs(autoConfig, {
      providers: [],
      pluginEngines: [],
      sources: [agyA],
      modelName: () => 'Claude Opus 4.6',
    });
    const singleLendingView = routed([agyA], singleLendingRoutes);
    expect(singleLendingView.routing!.nodes['r:daily/c:0'].cell.logoSvg).toBe(anthropicLogo);

    const hiddenOwnerRoutes = menubarRouteInputs({
      sourceRoutes: [
        { ...autoConfig.sourceRoutes[0], hidden: true as const },
      ],
      routes: autoConfig.routes,
    }, {
      providers: [],
      pluginEngines: [],
      sources: [agyA, agyB],
      modelName: () => 'Claude Opus 4.6',
    });
    const hiddenOwnerView = routed([agyA, agyB], hiddenOwnerRoutes);
    expect(hiddenOwnerView.routing!.nodes['r:daily/c:0'].cell.logoSvg).toBe(anthropicLogo);

    const multiRoutes = menubarRouteInputs(autoConfig, {
      providers: [],
      pluginEngines: [],
      sources: [agyA, agyB, anthropicSub],
      modelName: () => 'Claude Opus 4.6',
    });
    const multiView = routed([agyA, agyB, anthropicSub], multiRoutes);
    expect(multiView.routing!.nodes['m:auto:anthropic'].cell.logoSvg).toBe(anthropicLogo);
    expect(multiView.routing!.nodes[`m:auto:anthropic/s:${agyProviderId}`].cell.logoSvg).toBe(googleLogo);
    expect(multiView.routing!.nodes['m:auto:anthropic/s:anthropic'].cell.logoSvg).toBe(anthropicLogo);
    expect(multiView.routing!.nodes['r:daily/c:0'].cell.logoSvg).toBe(anthropicLogo);

    const manualConfig = {
      sourceRoutes: [
        {
          id: 'manual:claude-pool',
          name: 'Claude Pool',
          strategy: 'expiring' as const,
          sources: [
            { providerId: 'anthropic' },
            { providerId: agyProviderId, sameModelsOnly: true as const },
          ],
        },
      ],
      routes: [
        {
          id: 'src:manual:claude-pool:opus',
          name: 'Claude Opus 4.6',
          strategy: 'expiring' as const,
          parent: { id: 'manual:claude-pool', name: 'Claude Pool', model: 'claude-opus-4-6' },
          candidates: [
            { agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-4-6' },
            { agentKind: 'acp' as const, providerId: agyProviderId, model: 'claude-opus-4-6' },
          ],
        },
      ],
    };
    const manualRoutes = menubarRouteInputs(manualConfig, {
      providers: [],
      pluginEngines: [],
      sources: [agyA, agyB, anthropicPayg],
      modelName: () => 'Claude Opus 4.6',
    });
    const manualView = routed([agyA, agyB, anthropicPayg], manualRoutes);
    expect(manualView.routing!.nodes['m:manual:claude-pool'].cell.logoSvg).toBe(anthropicLogo);

    const manualSortedRoutes = menubarRouteInputs(manualConfig, {
      providers: [],
      pluginEngines: [],
      sources: [agyA, agyB, anthropicSub],
      modelName: () => 'Claude Opus 4.6',
    });
    const manualSortedView = routed([agyA, agyB, anthropicSub], manualSortedRoutes);
    expect(manualSortedView.routing!.nodes['m:manual:claude-pool'].cell.logoSvg).toBe(anthropicLogo);

    const manualPrimaryOffRoutes = menubarRouteInputs({
      sourceRoutes: [
        {
          id: 'manual:claude-pool',
          name: 'Claude Pool',
          strategy: 'expiring' as const,
          sources: [
            { providerId: 'anthropic', off: true as const },
            { providerId: agyProviderId, sameModelsOnly: true as const },
          ],
        },
      ],
      routes: manualConfig.routes,
    }, {
      providers: [],
      pluginEngines: [],
      sources: [agyA, agyB],
      modelName: () => 'Claude Opus 4.6',
    });
    const manualPrimaryOffView = routed([agyA, agyB], manualPrimaryOffRoutes);
    expect(manualPrimaryOffView.routing!.nodes['m:manual:claude-pool'].cell.logoSvg).toBe(anthropicLogo);
  });
});

describe('buildMenubarView All models tab', () => {
  const member = (providerId: string): MenubarRouteMemberInput => ({ providerId, name: providerId, logoSvg: '' });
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
    expect(same.routing!.defaultScope).toBe('accounts');
    expect(same.settings.routingScope).toBe('all');
    expect(tabbed([codex('alpha', 80), codex('beta', 20)], same.settings).routing!.defaultScope).toBe('all');
    expect(same.quotaVerdict).toBeUndefined();
    expect(same.sourceGroups).toBeUndefined();
    expect(buildMenubarView(input([codex('alpha', 80), codex('beta', 20)])).quotaVerdict).toBeUndefined();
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
    { name: 'display-only accounts', sources: () => ['a', 'b'].map((id) => codex(id, 30, { family: 'bailian-personal', brand: 'Bailian Token Plan' })), verdict: { text: 'Bailian Token Plan', level: 'normal', detail: null, count: null } },
    { name: 'display-only Coding Plans', sources: () => ['coding-a', 'coding-b'].map((id) => codex(id, 100, { family: 'bailian-coding', brand: 'Bailian Coding Plan' })), verdict: { text: 'Bailian Coding Plan', level: 'normal', detail: null, count: null } },
    { name: 'healthy account with display-only exhausted Coding Plan', sources: () => [codex('alpha', 20), codex('coding', 100, { family: 'bailian-coding', brand: 'Bailian Coding Plan' })], verdict: { text: 'alpha has room', level: 'normal', detail: null, count: null } },
  ])('opens the All models list with a verdict: $name', ({ sources, verdict }) => {
    expect(tabbed(sources()).quotaVerdict).toEqual(verdict);
  });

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
    const healthy = Array.from({ length: 7 }, (_, index) => codex(`healthy-${index}`, 50));
    const partialGroup = tabbed([
      throttled('reserve', 10, 0.5, 500), throttled('next-a', 20, 1),
      throttled('next-b', 40, 1), throttled('later', 10, 2), ...healthy,
    ]).sourceGroups?.[0];
    expect(partialGroup).toMatchObject({ fill: expect.closeTo(3.5 / 11, 6) });
    expect(partialGroup?.cycleFill).toBeUndefined();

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

  it('shows the latest reset when multiple cycle windows are spent regardless of input order', () => {
    const earlier = { kind: 'week' as const, usedPercent: 100, resetsAtMs: NOW + DAY, windowMinutes: 10_080 };
    const later = { kind: 'period' as const, usedPercent: 100, resetsAtMs: NOW + 5 * DAY, windowMinutes: 43_200 };
    const view = tabbed([
      codex('alpha', 100, { windows: [earlier, later] }),
      codex('beta', 20),
    ]);
    const cell = view.sources.find((entry) => entry.id === 'alpha');
    expect(cell).toMatchObject({ fill: 0, level: 'error', low: true, resetsAtMs: NOW + 5 * DAY });
    expect(view.quotaVerdict).toMatchObject({ text: 'alpha resets in 5 days', level: 'error' });

    const unknownLater = { kind: 'period' as const, usedPercent: 100, resetsAtMs: null, windowMinutes: 43_200 };
    const unknownView = tabbed([
      codex('alpha', 100, { windows: [earlier, unknownLater] }),
      codex('beta', 20),
    ]);
    expect(unknownView.sources.find((entry) => entry.id === 'alpha')).toMatchObject({
      fill: 0,
      level: 'error',
      low: true,
      resetsAtMs: null,
    });
  });

  it('shows a spent short window countdown when it outlasts a spent cycle window without downgrading severity', () => {
    const view = tabbed([
      codex('alpha', 100, {
        windows: [
          { kind: 'week', usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
          { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 4 * HOUR, windowMinutes: 300 },
        ],
      }),
      codex('beta', 20),
    ]);
    const cell = view.sources.find((entry) => entry.id === 'alpha');
    expect(cell).toMatchObject({ fill: 0, level: 'error', low: true, resetsAtMs: NOW + 4 * HOUR });
    expect(cell?.cycleFill).toBeUndefined();
    expect(view.quotaVerdict).toMatchObject({ text: 'alpha resets in 4 hours', level: 'error' });
  });

  it('keeps a cycle-spent pool with a later short reset above a merely short-blocked pool', () => {
    const pluginSource: MenubarSubscriptionInput = {
      kind: 'subscription',
      id: 'plugin-multi',
      providerId: 'plugin-a',
      family: 'plugin',
      logoSvg: familyLogo('plugin'),
      brand: 'PluginA',
      account: 'alice@example.com',
      plan: 'Pro',
      windows: [
        { kind: 'custom', label: 'ModelA · 5h', usedPercent: 100, resetsAtMs: NOW + 4 * HOUR, windowMinutes: 300 },
        { kind: 'custom', label: 'ModelA · weekly', usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
        { kind: 'custom', label: 'ModelB · 5h', usedPercent: 100, resetsAtMs: NOW + 5 * HOUR, windowMinutes: 300 },
        { kind: 'custom', label: 'ModelB · weekly', usedPercent: 20, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      ],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW - 60_000,
    };
    const view = tabbed([pluginSource, codex('beta', 20)]);
    const cell = view.sources.find((entry) => entry.id === 'plugin-multi');
    expect(cell).toMatchObject({ fill: 0, level: 'error', low: true, resetsAtMs: NOW + 4 * HOUR });
    expect(cell?.cycleFill).toBeUndefined();
  });

  it('keeps unknown reset time when a spent short window has no resetsAtMs alongside a known spent cycle reset', () => {
    const view = tabbed([
      codex('alpha', 100, {
        windows: [
          { kind: 'week', usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
          { kind: 'session', usedPercent: 100, resetsAtMs: null, windowMinutes: 300 },
        ],
      }),
      codex('beta', 20),
    ]);
    const cell = view.sources.find((entry) => entry.id === 'alpha');
    expect(cell).toMatchObject({ fill: 0, level: 'error', low: true, when: '', resetsAtMs: null });
    expect(cell?.cycleFill).toBeUndefined();
    expect(view.quotaVerdict).toMatchObject({ text: 'alpha is used up', level: 'error' });
    expect(view.details.alpha?.saySecondary).toBeNull();
  });

  it('keeps countdowns consistent across All models, routed model rows, Antigravity auto-provider view, and grouped details when short reset outlasts cycle reset', () => {
    const alpha = codex('alpha', 100, {
      windows: [
        { kind: 'week', usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
        { kind: 'session', usedPercent: 100, resetsAtMs: NOW + 4 * HOUR, windowMinutes: 300 },
      ],
    });
    const routed = buildMenubarView({ ...input([alpha, codex('beta', 20)]), routes: [daily] });
    const flatAlpha = routed.sources.find((entry) => entry.id === 'alpha');
    const customScope = routed.routing!.scopes.find((scope) => scope.id === 'routes')!;
    const routeNode = routed.routing!.nodes[customScope.nodeIds[0]!]!;
    const modelRow = routed.routing!.nodes[routeNode.childIds[0]!]!;
    expect(flatAlpha).toMatchObject({ fill: 0, level: 'error', when: '4h', resetsAtMs: NOW + 4 * HOUR });
    expect(modelRow.cell).toMatchObject({ fill: 0, level: 'error', when: '4h', resetsAtMs: NOW + 4 * HOUR });
    expect(modelRow.cell.cycleFill).toBeUndefined();

    const providerId = 'acp-plugin:antigravity:agy';
    const agy = codex(providerId, 0, {
      providerId,
      family: 'plugin',
      brand: 'Antigravity',
      windows: [
        { kind: 'custom', label: 'Gemini Models · weekly', models: ['gemini-4-neon'], usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
        { kind: 'custom', label: 'Gemini Models · 5h', models: ['gemini-4-neon'], usedPercent: 100, resetsAtMs: NOW + 4 * HOUR, windowMinutes: 300 },
        { kind: 'custom', label: 'Claude and GPT models · weekly', models: ['claude-opus-4-6'], usedPercent: 20, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
      ],
    });
    const agyView = buildMenubarView(input([agy]));
    expect(agyView.sources[0]).toMatchObject({ fill: 0, level: 'error', when: '4h', resetsAtMs: NOW + 4 * HOUR });
    expect(agyView.sources[0]?.cycleFill).toBeUndefined();
    expect(agyView.routing!.nodes['a:' + providerId].cell).toMatchObject({ fill: 0, level: 'error', when: '4h', resetsAtMs: NOW + 4 * HOUR });
    expect(agyView.routing!.nodes['a:' + providerId].cell.cycleFill).toBeUndefined();
    expect(agyView.routing!.allModels).toBeUndefined();
    const geminiGroup = agyView.details[providerId]?.groups?.find((group) => /gemini/i.test(group.label));
    expect(geminiGroup?.sayPrimary).toContain('5-hour');
    const fourHourFact = geminiGroup?.facts.find((fact) => fact.sub?.includes('4 hours'));
    expect(fourHourFact).toBeDefined();
    expect(geminiGroup?.saySecondary).toContain(fourHourFact!.value);
    expect(agyView.details[providerId]?.saySecondary).toBe(geminiGroup?.saySecondary);
  });

  it.each([false, true])('aligns non-Antigravity plugin default grouped detail with subscriptionState across spent pool order and unknown resets (reversed: %s)', (reversed) => {
    const buildPlugin = (modelBShortResetMs: number | null): MenubarSubscriptionInput => {
      const modelA: MenubarSubscriptionInput['windows'] = [
        { kind: 'custom', label: 'ModelA · weekly', usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
        { kind: 'custom', label: 'ModelA · 5h', usedPercent: 10, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
      ];
      const modelB: MenubarSubscriptionInput['windows'] = [
        { kind: 'custom', label: 'ModelB · weekly', usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
        { kind: 'custom', label: 'ModelB · 5h', usedPercent: 100, resetsAtMs: modelBShortResetMs, windowMinutes: 300 },
      ];
      return {
        kind: 'subscription',
        id: 'plugin-spent-default',
        providerId: 'acp-plugin:custom:pools',
        family: 'plugin',
        logoSvg: familyLogo('plugin'),
        brand: 'CustomPlugin',
        account: 'alice@example.com',
        plan: 'Pro',
        windows: reversed ? [...modelB, ...modelA] : [...modelA, ...modelB],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW - 60_000,
      };
    };

    const laterView = tabbed([buildPlugin(NOW + 4 * HOUR), codex('beta', 20)]);
    const laterCell = laterView.sources.find((entry) => entry.id === 'plugin-spent-default');
    const laterDetail = laterView.details['plugin-spent-default'];
    const laterGroupB = laterDetail?.groups?.find((group) => group.label === 'ModelB');
    const fourHourFact = laterGroupB?.facts.find((fact) => fact.sub?.includes('4 hours'));
    expect(laterCell).toMatchObject({ fill: 0, level: 'error', low: true, when: '4h', resetsAtMs: NOW + 4 * HOUR });
    expect(laterDetail?.defaultGroupId).toBe(laterGroupB?.id);
    expect(laterDetail?.sayPrimary).toContain('5-hour');
    expect(fourHourFact).toBeDefined();
    expect(laterDetail?.saySecondary).toContain(fourHourFact!.value);

    const unknownView = tabbed([buildPlugin(null), codex('beta', 20)]);
    const unknownCell = unknownView.sources.find((entry) => entry.id === 'plugin-spent-default');
    const unknownDetail = unknownView.details['plugin-spent-default'];
    const unknownGroupB = unknownDetail?.groups?.find((group) => group.label === 'ModelB');
    expect(unknownCell).toMatchObject({ fill: 0, level: 'error', low: true, when: '', resetsAtMs: null });
    expect(unknownDetail?.defaultGroupId).toBe(unknownGroupB?.id);
    expect(unknownDetail?.saySecondary).toBeNull();
  });

  it('aligns routed detailGroupId with the selected limiting pool while keeping cycle-based detailGroupId for expiring entries', () => {
    const providerId = 'acp-plugin:antigravity:multi-gemini';
    const agySpent = codex(providerId, 0, {
      providerId,
      family: 'plugin',
      brand: 'Antigravity',
      windows: [
        { kind: 'custom', label: 'Gemini Pro · weekly', models: ['gemini-2.5-pro'], usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
        { kind: 'custom', label: 'Gemini Pro · 5h', models: ['gemini-2.5-pro'], usedPercent: 10, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300 },
        { kind: 'custom', label: 'Gemini Flash · weekly', models: ['gemini-2.5-flash'], usedPercent: 100, resetsAtMs: NOW + HOUR, windowMinutes: 10_080 },
        { kind: 'custom', label: 'Gemini Flash · 5h', models: ['gemini-2.5-flash'], usedPercent: 100, resetsAtMs: NOW + 4 * HOUR, windowMinutes: 300 },
      ],
    });
    const spentView = buildMenubarView(input([agySpent]));
    const flashGroup = spentView.details[providerId]?.groups?.find((group) => group.label === 'Gemini Flash');
    expect(flashGroup).toBeDefined();
    expect(spentView.sources[0]).toMatchObject({ fill: 0, level: 'error', when: '4h', resetsAtMs: NOW + 4 * HOUR });
    expect(spentView.details[providerId]?.defaultGroupId).toBe(flashGroup!.id);
    expect(spentView.routing!.nodes['a:' + providerId]).toMatchObject({
      cell: { fill: 0, level: 'error', when: '4h', resetsAtMs: NOW + 4 * HOUR },
      detailGroupId: flashGroup!.id,
    });

    const agyExpiring = codex(providerId, 0, {
      providerId,
      family: 'plugin',
      brand: 'Antigravity',
      windows: [
        { kind: 'custom', label: 'Gemini Pro · weekly', models: ['gemini-2.5-pro'], usedPercent: 20, resetsAtMs: NOW + 6 * HOUR, windowMinutes: 10_080 },
        { kind: 'custom', label: 'Gemini Flash · weekly', models: ['gemini-2.5-flash'], usedPercent: 10, resetsAtMs: NOW + 6 * DAY, windowMinutes: 10_080 },
      ],
    });
    const expiringView = buildMenubarView(input([agyExpiring]));
    const proGroup = expiringView.details[providerId]?.groups?.find((group) => group.label === 'Gemini Pro');
    expect(proGroup).toBeDefined();
    expect(expiringView.routing!.nodes['a:' + providerId].detailGroupId).toBe(proGroup!.id);
    expect(expiringView.routing!.scopes[0]?.expiringItems).toEqual([
      expect.objectContaining({ detailId: providerId, detailGroupId: proGroup!.id }),
    ]);
  });

  it('keeps cycleFill unchanged when only a short window is spent with unknown reset and cycle has remaining quota', () => {
    const view = tabbed([
      codex('alpha', 50, {
        windows: [
          { kind: 'week', usedPercent: 50, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 },
          { kind: 'session', usedPercent: 100, resetsAtMs: null, windowMinutes: 300 },
        ],
      }),
      codex('beta', 20),
    ]);
    const cell = view.sources.find((entry) => entry.id === 'alpha');
    expect(cell).toMatchObject({ fill: 0, level: 'error', when: '', resetsAtMs: null });
    expect(cell?.cycleFill).toBeUndefined();
  });
});

describe('custom route account identity', () => {
  const workspace = 'codex:id:team';
  const peer = (id: string, accountKeys: string[]) => codex('remote:' + id + ':openai', 20, {
    providerId: 'openai', device: { id, name: id }, accountKeys,
  });
  const peers = {
    a: peer('a', [workspace, 'codex:identity:a@example.test']),
    b: peer('b', [workspace]),
    c: peer('c', [workspace, 'codex:identity:c@example.test']),
  };
  const orders = ['abc', 'acb', 'bac', 'bca', 'cab', 'cba'] as const;
  const route = (rows: MenubarSubscriptionInput[][]) => buildMenubarView({
    ...input(rows.flat()),
    routes: [{
      kind: 'custom', id: 'identity', name: 'Identity',
      sources: rows.map((sources, index) => ({
        model: { id: 'gpt-' + index, name: 'GPT' }, name: 'Codex', logoSvg: '',
        members: sources.map(source => ({
          providerId: source.providerId, name: 'Codex', logoSvg: '', agentDeviceId: source.device!.id,
        })),
      })),
    }],
  }).routing!.nodes;

  it('counts complementary identity keys separately even when usage windows match', () => {
    const byWorkspace = peer('workspace', ['codex:id:other-team']);
    const byIdentity = peer('identity', ['codex:identity:other@example.test']);
    expect(route([[byWorkspace, byIdentity]])['r:identity']!.cell.accountCount).toBe(2);
  });

  it.each(orders)('counts both known users with source order %s', order => {
    const sources = Array.from(order, key => peers[key as keyof typeof peers]);
    expect(route([sources])['r:identity']!.cell.accountCount).toBe(2);
  });

  it.each(orders)('counts both known users across model rows with source order %s', order => {
    const sources = Array.from(order, key => peers[key as keyof typeof peers]);
    const nodes = route([sources.slice(0, 2), sources.slice(2)]);
    expect(nodes['r:identity/c:0']!.cell.accountCount).toBe(order.endsWith('b') ? 2 : undefined);
    expect(nodes['r:identity']!.cell.accountCount).toBe(2);
  });
});

describe('buildMenubarView combined routing', () => {
  const key = 'codex:identity:same@example.com';
  const window = (usedPercent: number, resetsAtMs = NOW + 3 * DAY) => ({ kind: 'week' as const, usedPercent, resetsAtMs, windowMinutes: 10_080 });
  const remotePlan = (agent: 'claude-code' | 'pi', usedPercent: number): MenubarSubscriptionInput => ({
    kind: 'subscription', id: `remote-plan:engines:${agent}:peer-plan`, providerId: 'peer-plan', family: 'kimi', routingAgent: agent,
    logoSvg: '', brand: 'Kimi', account: null, plan: null,
    windows: [{ kind: 'week', label: 'limit_7d', usedPercent, resetsAtMs: NOW + 60_000, windowMinutes: 10_080 }],
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: NOW, device: { id: 'engines', name: 'Peer Engines' },
  });
  const local = codex('openai', 20, { providerId: 'openai', accountKeys: [key] });
  const other = codex('anthropic', 10, {
    providerId: 'anthropic', family: 'claude', brand: 'Claude', logoSvg: familyLogo('claude'), account: 'other@example.com',
    accountKeys: ['claude:identity:other@example.com'], windows: [window(10)],
  });
  const peer = codex('remote:peer:openai', 35, { providerId: 'openai', device: { id: 'peer', name: 'Peer Mac' }, accountKeys: [key] });
  const peerB = codex('remote:peer:openai-b', 50, {
    providerId: 'openai-b', device: { id: 'peer', name: 'Peer Mac' }, accountKeys: ['codex:identity:other@example.com'], windows: [window(50)],
  });
  const omniLocal = codex('omni-local', 10, { providerId: 'omni', accountKeys: [], windows: [window(10)] });
  const omniPeer = codex('remote:peer:omni', 70, {
    providerId: 'omni', device: { id: 'peer', name: 'Peer Mac' }, accountKeys: [], windows: [window(70)],
  });
  const member = (providerId: string, agentKind: 'cc' | 'codex' | 'pi', agentDeviceId?: string): MenubarRouteMemberInput => ({
    providerId, agentKind, ...(agentDeviceId ? { agentDeviceId } : {}), name: providerId, logoSvg: '',
  });
  const routes: MenubarRouteInput[] = [
    { kind: 'custom', id: 'peer-codex', name: 'Peer Codex', sources: [
      { model: { id: 'gpt-5.5', name: 'GPT-5.5' }, name: 'Codex', logoSvg: '', members: [member('openai', 'codex', 'peer')] },
    ] },
    { kind: 'custom', id: 'peer-b', name: 'Peer B', sources: [
      { model: { id: 'gpt-5.5', name: 'GPT-5.5' }, name: 'Codex B', logoSvg: '', members: [member('openai-b', 'codex', 'peer')] },
    ] },
    { kind: 'custom', id: 'peer-omni', name: 'Peer Omni', sources: [
      { model: { id: 'gpt-5.5', name: 'GPT-5.5' }, name: 'Omni', logoSvg: '', members: [member('omni', 'codex', 'peer')] },
    ] },
    { kind: 'custom', id: 'engines', name: 'Engines', sources: [
      { model: { id: 'kimi-k2', name: 'Kimi K2' }, name: 'Kimi', logoSvg: '', members: [member('peer-plan', 'cc', 'engines')] },
      { model: { id: 'kimi-k3', name: 'Kimi K3' }, name: 'Kimi', logoSvg: '', members: [member('peer-plan', 'pi', 'engines')] },
    ] },
    { kind: 'custom', id: 'manual', name: 'Manual', sources: [
      { model: { id: 'gpt-5.5', name: 'GPT-5.5' }, name: 'Codex', logoSvg: '', members: [
        member('openai', 'codex'), member('openai', 'codex', 'peer'),
      ] },
    ] },
  ];
  const view = (settings: Partial<MenubarSettings> = {}) => buildMenubarView({
    ...input([local, other, omniLocal], { settings }),
    routes,
    routing: { subscriptions: [peer, peerB, omniPeer, remotePlan('claude-code', 42), remotePlan('pi', 100)], pools: [] },
  });

  it('keeps verifiably matched accounts hidden and reports combined routing results', () => {
    const normal = view().routing!;
    expect(normal.nodes['r:peer-codex/c:0']?.cell).toMatchObject({ value: '65', fill: 0.65 });
    expect(normal.nodes['r:engines/c:0']?.cell).toMatchObject({ value: '58', fill: 0.58 });
    expect(normal.nodes['r:engines/c:1']?.cell).toMatchObject({ value: '0', fill: 0 });
    expect(normal.nodes['r:manual/c:0']?.subtitle).toBe('1 account');
    expect(normal.nodes['r:manual/c:0']?.cell.accessibilityLabel).not.toMatch(/2 accounts/);
    expect(normal.nodes['r:manual/c:0']?.cell.kind === 'subscription' ? normal.nodes['r:manual/c:0']!.cell.accountCount : undefined).toBeUndefined();

    const hidden = view({ hidden: ['openai'] }).routing!;
    expect(hidden.nodes['r:peer-codex/c:0']?.cell).toMatchObject({ value: null, fill: null, when: 'No reading' });
    expect(hidden.nodes['r:peer-b/c:0']?.cell).toMatchObject({ value: '50', fill: 0.5 });

    const otherHidden = view({ hidden: ['anthropic'] }).routing!;
    expect(otherHidden.nodes['r:peer-codex/c:0']?.cell).toMatchObject({ value: '65', fill: 0.65 });

    const identityUnavailable = view({ hidden: ['omni-local'] }).routing!;
    expect(identityUnavailable.nodes['r:peer-omni/c:0']?.cell).toMatchObject({ value: '30', fill: 0.3 });

    const shown = view({ hidden: [] }).routing!;
    expect(shown.nodes['r:peer-codex/c:0']?.cell).toMatchObject({ value: '65', fill: 0.65 });
  });
});

describe('narrowed route hiding counterexamples', () => {
  const device = { id: 'peer', name: 'Peer Mac' };
  const week = (usedPercent: number, resetsAtMs = NOW + 3 * DAY) => ({ kind: 'week' as const, usedPercent, resetsAtMs, windowMinutes: 10_080 });
  const routeMember = (source: MenubarSubscriptionInput, agentKind?: 'cc' | 'codex' | 'pi'): MenubarRouteMemberInput => ({
    providerId: source.providerId, name: source.brand, logoSvg: source.logoSvg,
    ...(source.device ? { agentDeviceId: source.device.id } : {}),
    ...(agentKind ? { agentKind } : {}),
  });
  const routeRows = (sources: MenubarSourceInput[], candidates: MenubarSubscriptionInput[], hidden: string[], ...members: MenubarRouteMemberInput[]) => {
    const view = buildMenubarView({
      ...input(sources, { settings: { hidden } }),
      routes: [{
        kind: 'custom', id: 'probe', name: 'Probe',
        sources: members.map((member, index) => ({
          model: { id: 'model-' + index, name: 'Model ' + index }, name: member.name, logoSvg: '', members: [member],
        })),
      }],
      routing: { subscriptions: candidates, pools: [] },
    });
    return { view, rows: members.map((_, index) => view.routing!.nodes['r:probe/c:' + index]!) };
  };
  const plan = (agent: 'claude-code' | 'pi', usedPercent: number): MenubarSubscriptionInput => codex(
    `remote-plan:peer:${agent}:custom-plan`,
    usedPercent,
    { family: 'kimi', providerId: 'custom-plan', device, routingAgent: agent, accountKeys: [] },
  );

  it('hides every engine reading when the existing connection-level setting is hidden', () => {
    const cc = plan('claude-code', 42);
    const pi = plan('pi', 65);
    const card = { ...cc, id: 'remote:peer:custom-plan' };
    const spare = codex('spare', 90, { accountKeys: ['codex:id:spare'] });
    const { rows } = routeRows([spare, card], [cc, pi], [card.id], routeMember(cc, 'cc'), routeMember(pi, 'pi'));
    expect(rows.map((row) => row.cell.value)).toEqual([null, null]);
  });

  it('keeps another remote pool account visible when the remote default pool account is hidden by id', () => {
    const a = codex('remote:peer:openai', 20, {
      providerId: 'openai', device, pooled: true, accountKeys: ['codex:identity:a@example.test'],
    });
    const b = codex('remote:peer:openai:account:b', 35, {
      providerId: 'openai', device, pooled: true, accountKeys: ['codex:identity:b@example.test'],
    });
    const memberB = { ...routeMember(b, 'codex'), accountId: 'b' };
    const { view, rows } = routeRows([a, b], [a, b], [a.id], memberB);
    expect(view.manage.find((row) => row.id === a.id)?.hidden).toBe(true);
    expect(view.manage.find((row) => row.id === b.id)?.hidden).toBe(false);
    expect(rows[0]!.cell).toMatchObject({ value: '65', fill: 0.65 });
  });

  it('keeps the online single reading when a route candidate has no engine information', () => {
    const cc = plan('claude-code', 42);
    const pi = plan('pi', 100);
    const card = { ...cc, id: 'remote:peer:custom-plan' };
    const { rows } = routeRows([card], [cc, pi], [], routeMember(cc));
    expect(rows[0]!.childIds).toEqual([]);
    expect(rows[0]!.cell).toMatchObject({ value: '58', fill: 0.58 });
  });

  it('keeps an unidentifiable remote route visible when only usage windows are similar', () => {
    const hidden = codex('hidden', 10, { accountKeys: [], windows: [week(10)] });
    const spare = codex('spare', 80, { accountKeys: ['codex:identity:spare@example.test'] });
    const remote = codex('remote:peer:unknown', 12, { device, accountKeys: [], windows: [week(12)] });
    const { rows } = routeRows([hidden, spare], [remote], ['hidden'], routeMember(remote, 'codex'));
    expect(rows[0]!.cell).toMatchObject({ value: '88', fill: 0.88 });
  });

  it('keeps a remote route visible when identity keys do not overlap', () => {
    const hidden = codex('hidden', 10, { accountKeys: ['codex:id:company'], windows: [week(10)] });
    const spare = codex('spare', 80, { accountKeys: ['codex:identity:spare@example.test'] });
    const remote = codex('remote:peer:other', 12, { device, accountKeys: ['codex:identity:other@example.test'], windows: [week(12)] });
    const { rows } = routeRows([hidden, spare], [remote], ['hidden'], routeMember(remote, 'codex'));
    expect(rows[0]!.cell).toMatchObject({ value: '88', fill: 0.88 });
  });

  it('does not hide known different users by a workspace-only hidden account', () => {
    const org = 'codex:id:shared-workspace';
    const hidden = codex('workspace-only', 20, { accountKeys: [org] });
    const spare = codex('spare', 80, { accountKeys: ['codex:id:other-workspace'] });
    const alice = codex('remote:peer:alice', 35, { device, accountKeys: [org, 'codex:identity:alice@example.test'] });
    const carol = codex('remote:peer:carol', 55, { device, accountKeys: [org, 'codex:identity:carol@example.test'] });
    const { rows } = routeRows([hidden, spare], [alice, carol], ['workspace-only'], routeMember(alice, 'codex'), routeMember(carol, 'codex'));
    expect(rows.map((row) => row.cell.value)).toEqual(['65', '45']);
  });

  it('keeps the healthy ordinary card and management row when another card is hidden by ID', () => {
    const hidden = codex('hidden', 91, { accountKeys: ['codex:id:workspace-only'] });
    const healthy = codex('healthy', 89, { accountKeys: ['codex:identity:healthy@example.test'] });
    const low = codex('low', 100, { accountKeys: ['codex:identity:low@example.test'] });
    const view = buildMenubarView(input([hidden, healthy, low], { settings: { hidden: ['hidden'] } }));
    expect(view.sources.map((cell) => cell.id)).toContain('healthy');
    expect(view.manage.find((row) => row.id === 'healthy')?.hidden).toBe(false);
  });

  it('keeps the low-quota decision false when an unrelated healthy card remains visible', () => {
    const hidden = codex('hidden', 91, { accountKeys: ['codex:id:workspace-only'] });
    const healthy = codex('healthy', 89, { accountKeys: ['codex:identity:healthy@example.test'] });
    const low = codex('low', 100, { accountKeys: ['codex:identity:low@example.test'] });
    const data = input([hidden, healthy, low], { settings: { hidden: ['hidden'] } });
    expect(isLowOnEverything(data)).toBe(false);
  });

  it('keeps conflicting identity fields from hiding remote routes', () => {
    const workspace = 'codex:id:shared-workspace';
    const email = 'codex:identity:someone@example.test';
    const hidden = codex('hidden', 15, { accountKeys: [workspace, email] });
    const spare = codex('spare', 80, { accountKeys: ['codex:id:unrelated'] });
    const otherUser = codex('remote:peer:other-user', 35, { device, accountKeys: [workspace, 'codex:identity:other@example.test'] });
    const otherWorkspace = codex('remote:peer:other-workspace', 45, { device, accountKeys: ['codex:id:different', email] });
    const { rows } = routeRows([hidden, spare], [otherUser, otherWorkspace], ['hidden'], routeMember(otherUser, 'codex'), routeMember(otherWorkspace, 'codex'));
    expect(rows.map((row) => row.cell.value)).toEqual(['65', '55']);
  });

  it('keeps a remote route visible when a pooled account only shares an email', () => {
    const email = 'codex:identity:somebody@example.test';
    const hidden = codex('hidden', 15, { accountKeys: [email] });
    const spare = codex('spare', 80, { accountKeys: ['codex:id:unrelated'] });
    const pooled = codex('remote:peer:pooled', 45, { device, accountKeys: [email], pooled: true });
    const { rows } = routeRows([hidden, spare], [pooled], ['hidden'], routeMember(pooled, 'codex'));
    expect(rows[0]!.cell.value).toBe('55');
  });
});

describe('route quota pool account identity', () => {
  const week = (usedPercent: number) => ({ kind: 'week' as const, usedPercent, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 });

  it('averages one shared account once when local and remote readings start with different identity keys', () => {
    const identity = 'claude:identity:same@example.test';
    const local = codex('anthropic', 20, {
      providerId: 'anthropic', family: 'claude', brand: 'Claude', logoSvg: familyLogo('claude'),
      account: 'same@example.test', accountKeys: ['claude:fp:local', identity], windows: [week(20)],
    });
    const remote = codex('remote:peer:anthropic', 20, {
      providerId: 'anthropic', family: 'claude', brand: 'Claude', logoSvg: familyLogo('claude'),
      account: 'same@example.test', accountKeys: [identity], windows: [week(20)],
      device: { id: 'peer', name: 'Peer Mac' },
    });
    const other = codex('anthropic-other', 80, {
      providerId: 'anthropic-other', family: 'claude', brand: 'Claude', logoSvg: familyLogo('claude'),
      account: 'other@example.test', accountKeys: ['claude:identity:other@example.test'], windows: [week(80)],
    });
    const view = buildMenubarView({
      ...input([local, other]),
      routes: [{
        kind: 'custom', id: 'pool', name: 'Pool', sources: [{
          model: { id: 'claude', name: 'Claude' }, name: 'Claude', logoSvg: '',
          members: [
            { providerId: 'anthropic', name: 'Claude', logoSvg: '' },
            { providerId: 'anthropic', name: 'Claude', logoSvg: '', agentDeviceId: 'peer' },
            { providerId: 'anthropic-other', name: 'Claude', logoSvg: '' },
          ],
        }],
      }],
      routing: { subscriptions: [remote], pools: [] },
    });
    expect(view.routing!.nodes['r:pool']!.cell).toMatchObject({ value: '50', accountCount: 2 });
  });

  it('keeps distinct quota groups of one shared account separate in a route pool', () => {
    const groupWindow = (label: string, usedPercent: number) => ({ kind: 'week' as const, label, usedPercent, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 });
    const local = codex('engine-local', 20, {
      providerId: 'engine-local', family: 'plugin', brand: 'Engine', logoSvg: '',
      accountKeys: ['plugin:account:same'], windows: [groupWindow('Claude · Weekly', 20)],
    });
    const remote = codex('remote:peer:engine-remote', 80, {
      providerId: 'engine-remote', family: 'plugin', brand: 'Engine', logoSvg: '',
      accountKeys: ['plugin:account:same'], windows: [groupWindow('Gemini · Weekly', 80)],
      device: { id: 'peer', name: 'Peer Mac' },
    });
    const view = buildMenubarView({
      ...input([local]),
      routes: [{
        kind: 'custom', id: 'pool', name: 'Pool', sources: [{
          model: { id: 'claude', name: 'Claude' }, name: 'Claude', logoSvg: '',
          members: [
            { providerId: 'engine-local', name: 'Engine', logoSvg: '' },
            { providerId: 'engine-remote', name: 'Engine', logoSvg: '', agentDeviceId: 'peer' },
          ],
        }],
      }],
      routing: { subscriptions: [remote], pools: [] },
    });
    expect(view.routing!.nodes['r:pool']!.cell).toMatchObject({ value: '50' });
  });

  const providerView = (id: string): ProviderView => ({
    id, name: 'OpenAI', source: 'builtin', agents: [], auth: { method: 'oauth' }, routing: {}, models: {}, connected: true,
    openAiAccount: { source: 'oauth', identity: 'same@example.test' },
  });
  const codexReading = (
    id: string,
    workspace: string | undefined,
    remainingPercent: number,
    updatedAt = NOW - 60_000,
  ): MenubarSubscriptionInput => codexSource(providerView(id), {
    planType: 'pro',
    ...(workspace ? { accountId: workspace } : {}),
    primary: { usedPercent: 100 - remainingPercent, windowMinutes: 10_080, resetsAt: (NOW + 3 * DAY) / 1000 },
    updatedAt,
  }, NOW);
  const codexRoute = (routeId: string, sources: readonly MenubarSubscriptionInput[]): MenubarRouteInput[] => [{
    kind: 'custom', id: routeId, name: 'Route',
    sources: [{
      model: { id: 'gpt-5.5', name: 'GPT-5.5' }, name: 'OpenAI', logoSvg: '',
      members: sources.map((source) => ({ providerId: source.providerId, name: 'OpenAI', logoSvg: '' })),
    }],
  }];

  it.each([
    ['A', 'B', 'C'], ['A', 'C', 'B'], ['B', 'A', 'C'], ['B', 'C', 'A'], ['C', 'A', 'B'], ['C', 'B', 'A'],
  ] as const)('selects one shared account reading independent of source order (%s%s%s)', (first, second, third) => {
    const readings = {
      A: codexReading('codex-a', 'workspace-a', 80),
      B: codexReading('codex-b', undefined, 20),
      C: codexReading('codex-c', 'workspace-z', 20),
    };
    const ordered = [readings[first], readings[second], readings[third]];
    const view = buildMenubarView({ ...input(ordered), routes: codexRoute('abc', ordered) });
    expect(view.routing!.nodes['r:abc']!.cell).toMatchObject({ value: '50', accountCount: 2 });
    const row = view.routing!.nodes[view.routing!.nodes['r:abc']!.childIds[0]!]!;
    expect(row.childIds.map((id) => view.routing!.nodes[id]!.detailId)).toEqual(ordered.map((source) => source.id));
  });

  it('chooses the same expiring reading for a shared account regardless of source order', () => {
    const expiringReading = (id: string, workspace: string | undefined, remainingPercent: number) => codexSource(providerView(id), {
      planType: 'pro',
      ...(workspace ? { accountId: workspace } : {}),
      primary: { usedPercent: 100 - remainingPercent, windowMinutes: 10_080, resetsAt: (NOW + 18 * HOUR) / 1000 },
      updatedAt: NOW - 60_000,
    }, NOW);
    const complete = expiringReading('codex-a', 'workspace-a', 80);
    const emailOnly = expiringReading('codex-b', undefined, 60);
    for (const ordered of [[complete, emailOnly], [emailOnly, complete]]) {
      const view = buildMenubarView({ ...input(ordered), routes: codexRoute('expiring', ordered) });
      expect(view.routing!.nodes['r:expiring']!.expiringItems?.[0]?.detailId).toBe('codex-a');
      expect(view.expiringItems?.[0]?.detailId).toBe('codex-a');
    }
  });

  it('picks the newer reading when identity completeness ties, regardless of order', () => {
    const older = codexReading('codex-older', 'workspace-same', 80, NOW - 2 * HOUR);
    const newer = codexReading('codex-newer', 'workspace-same', 20, NOW - HOUR);
    for (const ordered of [[older, newer], [newer, older]]) {
      const view = buildMenubarView({ ...input(ordered), routes: codexRoute('latest', ordered) });
      expect(view.routing!.nodes['r:latest']!.cell).toMatchObject({ value: '20' });
    }
  });
  const planReading = (
    id: string, family: MenubarSubscriptionInput['family'], usedPercent: number,
    options: { routingAgent?: 'claude-code' | 'pi'; quotaRef?: string } = {},
  ): MenubarSubscriptionInput => ({
    kind: 'subscription', id, providerId: id, family, logoSvg: '', brand: 'Plan', account: null, plan: null,
    windows: [{ kind: 'week', label: 'limit_7d', usedPercent, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080 }],
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: NOW - 60_000,
    ...(options.routingAgent ? { routingAgent: options.routingAgent } : {}),
    ...(options.quotaRef ? { [PROVIDER_QUOTA_REF]: options.quotaRef } : {}),
  });
  const sharedPlanView = (
    id: string, family: MenubarSubscriptionInput['family'],
    firstRef: string | undefined, secondRef: string | undefined,
  ) => {
    const providerId = 'plan-' + id;
    const otherId = 'other-' + id;
    const first = planReading(providerId, family, 20, { routingAgent: 'claude-code', ...(firstRef ? { quotaRef: firstRef } : {}) });
    const second = planReading(providerId, family, 20, { routingAgent: 'pi', ...(secondRef ? { quotaRef: secondRef } : {}) });
    const other = planReading(otherId, family, 80, { routingAgent: 'claude-code', quotaRef: 'other-quota-' + id });
    const member = (memberProvider: string, agentKind: 'cc' | 'pi'): MenubarRouteMemberInput => ({
      providerId: memberProvider, agentKind, name: 'Plan', logoSvg: '',
    });
    return buildMenubarView({
      ...input([first, other]),
      routes: [{
        kind: 'custom', id, name: 'Shared plan', sources: [
          { model: { id: 'plan-a', name: 'Plan A' }, name: 'Plan', logoSvg: '', members: [member(providerId, 'cc')] },
          { model: { id: 'plan-b', name: 'Plan B' }, name: 'Plan', logoSvg: '', members: [member(providerId, 'pi')] },
          { model: { id: 'plan-c', name: 'Plan C' }, name: 'Plan', logoSvg: '', members: [member(otherId, 'cc')] },
        ],
      }],
      routing: { subscriptions: [first, second, other], pools: [] },
    });
  };

  it.each([
    'kimi', 'opencode-go', 'command-code', 'stepfun-plan', 'mimo-token-plan', 'copilot', 'zhipu',
  ] as const)('deduplicates confirmed plan readings for %s while keeping per-engine details', family => {
    const id = 'confirmed-' + family;
    const view = sharedPlanView(id, family, 'shared-quota', 'shared-quota');
    expect(view.routing!.nodes['r:' + id]!.cell).toMatchObject({ value: '50', accountCount: 2 });
    expect(view.routing!.nodes['r:' + id]!.childIds).toHaveLength(3);
    expect(view.details['local-plan:plan-' + id + ':claude-code']).toBeDefined();
    expect(view.details['local-plan:plan-' + id + ':pi']).toBeDefined();
    const rows = view.routing!.nodes['r:' + id]!.childIds.map(nodeId => view.routing!.nodes[nodeId]!.detailId);
    expect(rows).toContain('local-plan:plan-' + id + ':pi');
  });

  it.each([
    ['missing', undefined, undefined],
    ['different', 'quota-a', 'quota-b'],
    ['one missing', 'quota-a', undefined],
  ] as const)('keeps readings with %s confirmed quota identity separate', (_label, firstRef, secondRef) => {
    const id = 'unconfirmed-' + String(_label).replace(/ /g, '-');
    const view = sharedPlanView(id, 'kimi', firstRef, secondRef);
    expect(view.routing!.nodes['r:' + id]!.cell).toMatchObject({ value: '60', accountCount: 3 });
  });
});
