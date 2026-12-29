import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';
import { SharedQuotaReader, sharedSubscription } from '../sharedSubscriptions';
import type { ProviderShareInsights } from '../../../shared/providerShareInsights';
import { buildMenubarView, type MenubarSubscriptionInput } from '../snapshot';
import { DEFAULT_MENUBAR_SETTINGS } from '../../../shared/menubarQuota';
import { mainStringKeysUnder, rawMainString } from '../../i18n.desktop';
import { MENUBAR_HARNESS_LOGOS } from '../logos';
import { buildMenubarUiStrings, createMenubarTranslate } from '../strings';
import { buildUsageWidgetSnapshot } from '../../quota-overview/widgetSnapshot';
import { menubarRouteInputs, type MenubarRouteInput } from '../routing';

const share: ProviderShareReceived = {
  shareId: 'one', memberId: 'member', providerId: 'anthropic', providerLabel: 'Claude',
  deviceName: 'Cindy', hostDeviceId: 'not-disclosed', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
  status: 'active', hostOnline: true, hostCapable: true,
};
function quota(): ProviderShareInsights {
  return { version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' },
    usage: null, quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: Date.now(), balance: null,
      windows: [{ kind: 'week', remainingPercent: 46, resetsAt: Date.now() + 60_000, windowMinutes: 10_080, label: null }] }] } };
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it.each([false, true])('preserves original scope exclusions in cached shared windows after expiry (resolved=%s)', resolved => {
  const now = Date.now();
  const value = quota();
  value.quota!.accounts[0]!.windows = [
    { kind: 'session', label: 'Gemini models · 5h', remainingPercent: 80, resetsAt: now - 1, windowMinutes: 300, models: resolved ? ['gemini-4-neon'] : [] },
    { kind: 'week', label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 86_400_000, windowMinutes: 10080, models: [] },
    { kind: 'week', label: 'Account · weekly', remainingPercent: 70, resetsAt: now + 86_400_000, windowMinutes: 10080 },
  ];
  const source = sharedSubscription({ ...share, providerId: 'acp-plugin:antigravity:agy' }, value, now);
  expect(source?.windows.map(window => window.label)).toEqual(resolved
    ? ['Account · weekly']
    : ['Claude and GPT models · weekly', 'Account · weekly']);
  if (resolved) {
    value.quota!.accounts[0]!.windows.pop();
    expect(sharedSubscription({ ...share, providerId: 'acp-plugin:antigravity:agy' }, value, now)).toBeNull();
  }
});

it('maps authorized weekly allowance without leaking identities, balances or reset controls', () => {
  expect(sharedSubscription(share, quota(), Date.now())).toMatchObject({
    id: 'share:one', brand: 'Claude', account: null, credits: null,
    shared: { label: 'Owner', ownerName: 'Owner' },
    windows: [{ kind: 'week', usedPercent: 54 }],
  });
  expect(sharedSubscription(share, quota(), Date.now())).not.toHaveProperty('device');
});

it.each(['disabled', 'unavailable', 'expired', 'malformed', 'balance'])(
  'does not turn %s data into a single percentage', kind => {
    const value = quota();
    if (kind === 'disabled') value.capabilities.quota = false;
    if (kind === 'unavailable') value.quota!.accounts[0]!.state = 'offline';
    if (kind === 'expired') value.quota!.accounts[0]!.windows[0]!.resetsAt = Date.now();
    if (kind === 'malformed') value.quota!.accounts[0]!.windows[0]!.remainingPercent = NaN;
    if (kind === 'balance') value.quota!.accounts[0]!.balance = { remaining: 1, total: 10, currency: 'USD', resetsAt: null, pools: [] };
    expect(sharedSubscription(share, value, Date.now())).toBeNull();
  },
);

it.each([false, true])('selects the highest readable weekly account without mixing its details (partial=%s)', partial => {
  const value = quota();
  const first = value.quota!.accounts[0]!;
  first.windows[0]!.remainingPercent = 28;
  first.windows.push({ kind: 'session', remainingPercent: 99, resetsAt: Date.now() + 30_000, windowMinutes: 300, label: null });
  const winner = { ...first, updatedAt: Date.now() - 1_000, windows: [
    { ...first.windows[0]!, remainingPercent: 82, resetsAt: Date.now() + 120_000 },
    { ...first.windows[1]!, remainingPercent: 90 },
  ] };
  value.quota = { group: true, partial, accounts: [first, winner] };
  expect(sharedSubscription(share, value, Date.now())).toMatchObject({
    updatedAtMs: winner.updatedAt, shared: { highestWeekly: true },
    windows: [{ kind: 'week', usedPercent: 18, resetsAtMs: winner.windows[0]!.resetsAt },
      { kind: 'session', usedPercent: 10 }],
  });
});

it('ignores unavailable, expired and balance accounts even when their percentage is higher', () => {
  const value = quota();
  const account = value.quota!.accounts[0]!;
  const high = { ...account, windows: [{ ...account.windows[0]!, remainingPercent: 99 }] };
  value.quota = { group: true, partial: true, accounts: [
    { ...high, state: 'offline' },
    { ...high, windows: [{ ...high.windows[0]!, resetsAt: Date.now() }] },
    { ...high, balance: { remaining: 99, total: 100, currency: 'USD', resetsAt: null, pools: [] } },
    account,
  ] };
  expect(sharedSubscription(share, value, Date.now())?.windows[0]?.usedPercent).toBe(54);
  value.quota.accounts.pop();
  expect(sharedSubscription(share, value, Date.now())).toBeNull();
});

it('defaults shared Antigravity subscriptions to Gemini weekly quota while preserving both detail groups', () => {
  const now = Date.UTC(2026, 9, 11, 12, 0, 0);
  const hour = 3_600_000;
  const day = 86_400_000;
  const agyShare: ProviderShareReceived = {
    ...share,
    shareId: 'agy-share',
    providerId: 'acp-plugin:antigravity:agy',
    providerLabel: 'Google Gemini',
  };
  const insights: ProviderShareInsights = {
    version: 1,
    capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' },
    usage: null,
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: now - 60_000,
        balance: null,
        windows: [
          { kind: 'session', remainingPercent: 98, resetsAt: now + 4 * hour, windowMinutes: 300, label: 'Gemini Models · 5h' },
          { kind: 'week', remainingPercent: 95, resetsAt: now + 5 * day + 20 * hour, windowMinutes: 10_080, label: 'Gemini Models · weekly' },
          { kind: 'session', remainingPercent: 100, resetsAt: null, windowMinutes: 300, label: 'Claude and GPT models · 5h' },
          { kind: 'week', remainingPercent: 20, resetsAt: now + day + 10 * hour, windowMinutes: 10_080, label: 'Claude and GPT models · weekly' },
        ],
      }],
    },
  };
  const source = sharedSubscription(agyShare, insights, now);
  expect(source).not.toBeNull();
  const raw = (key: string) => rawMainString(key, 'en');
  const buildView = (sources: MenubarSubscriptionInput[]) => buildMenubarView({
    nowMs: now,
    updatedAtMs: now,
    locale: 'en',
    moneySymbol: '$',
    sources,
    tasks: [],
    usage: {
      days: [],
      scopes: {
        local: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
        all: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
      },
    },
    settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
    t: createMenubarTranslate('en', raw),
  });
  const view = buildView([source!]);
  expect(view.sources[0]).toMatchObject({ value: '95', fill: 0.95, resetsAtMs: now + 5 * day + 20 * hour });
  expect(view.routing?.nodes['a:' + source!.id]?.cell).toMatchObject({ value: '95', fill: 0.95, resetsAtMs: now + 5 * day + 20 * hour });
  expect(buildUsageWidgetSnapshot(view, now, () => null)?.sources[0]).toMatchObject({ value: '95', fill: 0.95, resetsAtMs: now + 5 * day + 20 * hour });
  expect(view.details[source!.id]?.defaultGroupId).toBe('gemini models');
  expect(view.details[source!.id]?.groups?.map((g) => [g.label, g.value])).toEqual([
    ['Gemini', '95%'],
    ['Claude & GPT', '20%'],
  ]);
  expect(view.details[source!.id]).toMatchObject({
    rings: [{ fraction: 0.98, color: 'fill' }, { fraction: 0.95, color: 'fill2' }],
    legend: [{ label: '5-hour 98%', color: 'fill' }, { label: 'Weekly 95%', color: 'fill2' }],
  });

  const singlePoolSource = sharedSubscription(agyShare, {
    ...insights,
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: now - 60_000,
        balance: null,
        windows: [
          { kind: 'week', remainingPercent: 95, resetsAt: now + 5 * day + 20 * hour, windowMinutes: 10_080, label: 'Gemini Models · weekly' },
          { kind: 'session', remainingPercent: 98, resetsAt: now + 4 * hour, windowMinutes: 300, label: 'Gemini Models · 5h' },
        ],
      }],
    },
  }, now);
  expect(singlePoolSource).not.toBeNull();
  const singlePoolDetail = buildView([singlePoolSource!]).details[singlePoolSource!.id];
  expect(singlePoolDetail?.groups).toBeUndefined();
  expect(singlePoolDetail).toMatchObject({
    rings: [{ fraction: 0.98, color: 'fill' }, { fraction: 0.95, color: 'fill2' }],
    legend: [
      { label: 'Gemini Models · 5h 98%', color: 'fill' },
      { label: 'Gemini Models · weekly 95%', color: 'fill2' },
    ],
  });

  const routeRow = (id: string, name: string) => ({
    model: { id, name },
    name: 'Google Gemini',
    logoSvg: '',
    members: [{ providerId: agyShare.providerId, agentDeviceId: source!.id, name: 'Google Gemini', logoSvg: '', models: [{ id, name }] }],
  });
  for (const rowSources of [
    [routeRow('gemini-4-neon', 'Gemini'), routeRow('claude-4-sonnet', 'Claude')],
    [routeRow('claude-4-sonnet', 'Claude'), routeRow('gemini-4-neon', 'Gemini')],
  ]) {
    const customView = buildMenubarView({
      nowMs: now,
      updatedAtMs: now,
      locale: 'en',
      moneySymbol: '$',
      sources: [source!],
      routes: [{ kind: 'custom', id: 'mix', name: 'Mix', sources: rowSources }],
      tasks: [],
      usage: {
        days: [],
        scopes: {
          local: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
          all: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
        },
      },
      settings: DEFAULT_MENUBAR_SETTINGS,
      harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
      t: createMenubarTranslate('en', raw),
    });
    expect(customView.routing?.nodes['r:mix']?.cell).toMatchObject({ value: '58', fill: 0.58 });
  }

  const claudeOnlyInsights: ProviderShareInsights = {
    ...insights,
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: now - 60_000,
        balance: null,
        windows: [
          { kind: 'week', remainingPercent: 95, resetsAt: now - 60_000, windowMinutes: 10_080, label: 'Gemini Models · weekly' },
          { kind: 'week', remainingPercent: 20, resetsAt: now + day + 10 * hour, windowMinutes: 10_080, label: 'Claude and GPT models · weekly' },
        ],
      }],
    },
  };
  const claudeOnlySource = sharedSubscription(agyShare, claudeOnlyInsights, now);
  expect(claudeOnlySource).not.toBeNull();
  const dummyRoute: MenubarRouteInput = {
    kind: 'custom',
    id: 'daily',
    name: 'Daily',
    sources: [{ model: { id: 'codex-1', name: 'Codex' }, name: 'Codex', logoSvg: '', members: [{ providerId: 'openai', name: 'Codex', logoSvg: '' }] }],
  };
  const fallbackView = buildMenubarView({
    nowMs: now,
    updatedAtMs: now,
    locale: 'en',
    moneySymbol: '$',
    sources: [claudeOnlySource!],
    routes: [dummyRoute],
    tasks: [],
    usage: {
      days: [],
      scopes: {
        local: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
        all: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
      },
    },
    settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
    t: createMenubarTranslate('en', raw),
  });
  expect(fallbackView.sources[0]).toMatchObject({ value: '20', fill: 0.2, resetsAtMs: now + day + 10 * hour });
  expect(fallbackView.routing?.nodes['a:' + claudeOnlySource!.id]?.cell).toMatchObject({ value: '20', fill: 0.2, resetsAtMs: now + day + 10 * hour });
  expect(buildUsageWidgetSnapshot(fallbackView, now, () => null)?.sources[0]).toMatchObject({ value: '20', fill: 0.2, resetsAtMs: now + day + 10 * hour });

  const localClaudeOnlyAgy: MenubarSubscriptionInput = {
    id: agyShare.providerId,
    kind: 'subscription',
    family: 'plugin',
    providerId: agyShare.providerId,
    brand: 'Google Gemini',
    providerName: 'Google Gemini',
    account: null,
    plan: null,
    logoSvg: '',
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    windows: [
      { kind: 'week', label: 'Gemini Models · weekly', displayLabel: 'Gemini Models · weekly', usedPercent: 5, resetsAtMs: now - 60_000, windowMinutes: 10_080 },
      { kind: 'week', label: 'Claude and GPT models · weekly', displayLabel: 'Claude and GPT models · weekly', usedPercent: 80, resetsAtMs: now + day + 10 * hour, windowMinutes: 10_080 },
    ],
    updatedAtMs: now - 60_000,
  };
  const mergedAgyRoutes = menubarRouteInputs({
    sourceRoutes: [{
      id: 'auto:antigravity',
      name: 'Google Gemini',
      strategy: 'expiring',
      sources: [
        { providerId: agyShare.providerId },
        { providerId: agyShare.providerId, agentDeviceId: claudeOnlySource!.id },
      ],
    }],
    routes: [],
  }, { providers: [], pluginEngines: [], modelName: () => null });
  const mergedFallbackView = buildMenubarView({
    nowMs: now,
    updatedAtMs: now,
    locale: 'en',
    moneySymbol: '$',
    sources: [localClaudeOnlyAgy, claudeOnlySource!],
    routes: mergedAgyRoutes,
    tasks: [],
    usage: {
      days: [],
      scopes: {
        local: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
        all: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
      },
    },
    settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
    t: createMenubarTranslate('en', raw),
  });
  expect(mergedFallbackView.sources.map((item) => ({ value: item.value, fill: item.fill }))).toEqual([
    { value: '20', fill: 0.2 },
    { value: '20', fill: 0.2 },
  ]);
  expect(buildUsageWidgetSnapshot(mergedFallbackView, now, () => null)?.sources.map((item) => ({
    value: item.value,
    fill: item.fill,
  }))).toEqual([
    { value: '20', fill: 0.2 },
    { value: '20', fill: 0.2 },
  ]);
  const mergedNode = mergedFallbackView.routing?.nodes['m:auto:antigravity'];
  expect(mergedNode?.cell).toMatchObject({ value: '20', fill: 0.2, resetsAtMs: now + day + 10 * hour });
  expect(mergedNode?.childIds.map((id) => ({
    value: mergedFallbackView.routing?.nodes[id]?.cell.value,
    fill: mergedFallbackView.routing?.nodes[id]?.cell.fill,
    resetsAtMs: mergedFallbackView.routing?.nodes[id]?.cell.resetsAtMs,
  }))).toEqual([
    { value: '20', fill: 0.2, resetsAtMs: now + day + 10 * hour },
    { value: '20', fill: 0.2, resetsAtMs: now + day + 10 * hour },
  ]);

  const noRoutesFallback = buildMenubarView({
    nowMs: now,
    updatedAtMs: now,
    locale: 'en',
    moneySymbol: '$',
    sources: [claudeOnlySource!],
    tasks: [],
    usage: {
      days: [],
      scopes: {
        local: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
        all: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
      },
    },
    settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
    t: createMenubarTranslate('en', raw),
  });
  expect(noRoutesFallback.sources[0]).toMatchObject({ value: '20', fill: 0.2, resetsAtMs: now + day + 10 * hour });
  expect(noRoutesFallback.routing).toBeUndefined();

  const twoWeeklyInsights: ProviderShareInsights = {
    ...insights,
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: now - 60_000,
        balance: null,
        windows: [
          { kind: 'session', remainingPercent: 98, resetsAt: now - 60_000, windowMinutes: 300, label: 'Gemini Models · 5h' },
          { kind: 'week', remainingPercent: 95, resetsAt: now + 5 * day + 20 * hour, windowMinutes: 10_080, label: 'Gemini Models · weekly' },
          { kind: 'session', remainingPercent: 100, resetsAt: now - 60_000, windowMinutes: 300, label: 'Claude and GPT models · 5h' },
          { kind: 'week', remainingPercent: 20, resetsAt: now + day + 10 * hour, windowMinutes: 10_080, label: 'Claude and GPT models · weekly' },
        ],
      }],
    },
  };
  const twoWeeklySource = sharedSubscription(agyShare, twoWeeklyInsights, now);
  expect(twoWeeklySource).not.toBeNull();
  const twoWeeklyView = buildMenubarView({
    nowMs: now,
    updatedAtMs: now,
    locale: 'en',
    moneySymbol: '$',
    sources: [twoWeeklySource!],
    tasks: [],
    usage: {
      days: [],
      scopes: {
        local: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
        all: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
      },
    },
    settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
    t: createMenubarTranslate('en', raw),
  });
  expect(twoWeeklyView.details[twoWeeklySource!.id]?.defaultGroupId).toBe('gemini models');
  expect(twoWeeklyView.details[twoWeeklySource!.id]?.groups?.map((g) => [g.label, g.value])).toEqual([
    ['Gemini', '95%'],
    ['Claude & GPT', '20%'],
  ]);

  const mixedAccountsInsights: ProviderShareInsights = {
    ...insights,
    quota: {
      group: true,
      partial: false,
      accounts: [
        {
          state: 'ready',
          updatedAt: now - 60_000,
          balance: null,
          windows: [
            { kind: 'week', remainingPercent: 95, resetsAt: now - 60_000, windowMinutes: 10_080, label: 'Gemini Models · weekly' },
            { kind: 'week', remainingPercent: 90, resetsAt: now + 3 * day, windowMinutes: 10_080, label: 'Claude and GPT models · weekly' },
          ],
        },
        {
          state: 'ready',
          updatedAt: now - 30_000,
          balance: null,
          windows: [
            { kind: 'week', remainingPercent: 50, resetsAt: now + 4 * day, windowMinutes: 10_080, label: 'Gemini Models · weekly' },
            { kind: 'week', remainingPercent: 10, resetsAt: now + 2 * day, windowMinutes: 10_080, label: 'Claude and GPT models · weekly' },
          ],
        },
      ],
    },
  };
  const mixedSource = sharedSubscription(agyShare, mixedAccountsInsights, now);
  expect(mixedSource).not.toBeNull();
  const mixedView = buildMenubarView({
    nowMs: now,
    updatedAtMs: now,
    locale: 'en',
    moneySymbol: '$',
    sources: [mixedSource!],
    tasks: [],
    usage: {
      days: [],
      scopes: {
        local: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
        all: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] },
      },
    },
    settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
    t: createMenubarTranslate('en', raw),
  });
  expect(mixedView.sources[0]).toMatchObject({ value: '50', fill: 0.5, resetsAtMs: now + 4 * day });
  expect(buildUsageWidgetSnapshot(mixedView, now, () => null)?.sources[0]).toMatchObject({ value: '50', fill: 0.5, resetsAtMs: now + 4 * day });
});

function harness() {
  vi.useFakeTimers();
  let owner: string | null = 'owner:1';
  let shares = [share];
  let changed = () => {};
  let sources: MenubarSubscriptionInput[] = [];
  const publications: MenubarSubscriptionInput[][] = [];
  const accessEpochs = new Map<string, number>();
  const read = vi.fn().mockResolvedValue(quota());
  const reader = new SharedQuotaReader({ scope: () => owner, shares: () => shares, read,
    accessEpoch: id => accessEpochs.get(id) ?? 0,
    subscribe: callback => { changed = callback; return () => { changed = () => {}; }; },
    publish: value => { sources = value; publications.push(value); },
    pollMs: () => 5_000,
  });
  return { reader, read, publications, get sources() { return sources; },
    changeShares(value: ProviderShareReceived[]) { shares = value; changed(); },
    changeOwner() { owner = 'owner:2'; shares = []; changed(); },
    changeScopeBeforeNotification() { owner = 'owner:2'; },
    refuseAccess(id = share.shareId, notify = true) {
      accessEpochs.set(id, (accessEpochs.get(id) ?? 0) + 1);
      if (notify) changed();
    },
  };
}

it.each(['openai', 'openai-sub-123456ab', 'openai-123456ab', 'anthropic', 'anthropic-sub-123456ab'])('republishes %s when a non-representative account expires without polling again', async providerId => {
  const h = harness();
  const value = quota();
  const first = value.quota!.accounts[0]!;
  value.quota!.accounts.push({ ...first, windows: [
    { ...first.windows[0]!, remainingPercent: 12, resetsAt: Date.now() + 1000 },
  ] });
  h.changeShares([{ ...share, providerId, providerLabel: 'OpenAI' }]);
  h.read.mockResolvedValue(value);
  try {
    h.reader.setOpen(true);
    await h.reader.settled();
    expect(h.sources[0]?.sharedAccounts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sources[0]?.sharedAccounts).toBeUndefined();
    expect(h.sources[0]?.windows[0]?.usedPercent).toBe(54);
    expect(h.read).toHaveBeenCalledTimes(1);
  } finally {
    h.reader.setOpen(false);
  }
});

it('retains authorized shared balance and windows independently of weekly card eligibility', async () => {
  const h = harness();
  const value = quota();
  value.quota!.accounts[0]!.balance = { remaining: 8, total: 10, currency: 'USD', resetsAt: null, pools: [] };
  value.quota!.accounts.push({ state: 'ready', updatedAt: Date.now(), windows: [],
    balance: { remaining: 13, total: null, currency: 'CNY', resetsAt: null, pools: [] } });
  h.read.mockResolvedValue(value);
  try {
    h.reader.setOpen(true);
    await h.reader.settled();
    expect(h.sources).toEqual([]);
    expect(h.reader.cachedQuota(share.shareId)).toEqual(value);
    expect(h.read).toHaveBeenCalledTimes(1);
    h.refuseAccess(share.shareId, false);
    expect(h.reader.cachedQuota(share.shareId)).toBeNull();
    h.reader.refresh();
    await h.reader.settled();
    expect(h.reader.cachedQuota(share.shareId)).toEqual(value);
    h.changeScopeBeforeNotification();
    expect(h.reader.cachedQuota(share.shareId)).toBeNull();
  } finally {
    h.reader.setOpen(false);
  }
});

it('joins repeated same-identity refreshes to the pending batch and publishes its result', async () => {
  const h = harness();
  h.changeShares([share, { ...share, shareId: 'two' }, { ...share, shareId: 'three' }]);
  const pending: ((value: unknown) => void)[] = [];
  h.read.mockImplementation(() => new Promise(done => { pending.push(done); }));
  try {
    h.reader.setOpen(true);
    h.reader.refresh(); h.reader.refresh();
    expect(h.read).toHaveBeenCalledTimes(3);
    pending.splice(0).forEach(done => done(quota()));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sources).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(5_000);
    h.reader.refresh(); h.reader.refresh();
    expect(h.read).toHaveBeenCalledTimes(6);
    const next = quota(); next.quota!.accounts[0]!.windows[0]!.remainingPercent = 82;
    pending.splice(0).forEach(done => done(next));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sources).toHaveLength(3);
    expect(h.sources.every(source => source.windows[0].usedPercent === 18)).toBe(true);
    h.reader.refresh();
    expect(h.read).toHaveBeenCalledTimes(9);
  } finally {
    h.reader.setOpen(false);
    pending.splice(0).forEach(done => done(quota()));
  }
});

it('starts a new visible lease while an old read is pending and keeps its single flight after the old reply', async () => {
  const h = harness();
  let finishOld!: (value: unknown) => void;
  let finishNew!: (value: unknown) => void;
  h.read.mockImplementationOnce(() => new Promise(done => { finishOld = done; }))
    .mockImplementationOnce(() => new Promise(done => { finishNew = done; }));
  try {
    h.reader.setOpen(true);
    h.reader.setOpen(false); h.reader.setOpen(true);
    expect(h.read).toHaveBeenCalledTimes(2);
    finishOld(quota());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sources).toEqual([]);
    h.reader.refresh(); h.reader.refresh();
    expect(h.read).toHaveBeenCalledTimes(2);
    finishNew(quota());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sources).toHaveLength(1);
  } finally {
    h.reader.setOpen(false);
    finishOld?.(quota()); finishNew?.(quota());
  }
});

it.each([false, true])('rechecks weekly validity after the whole batch finishes (fallback=%s)', async fallback => {
  const h = harness();
  const secondShare = { ...share, shareId: 'two' };
  h.changeShares([share, secondShare]);
  const first = quota();
  first.quota!.accounts[0]!.windows[0]!.remainingPercent = 82;
  first.quota!.accounts[0]!.windows[0]!.resetsAt = Date.now() + 1_000;
  if (fallback) {
    first.quota!.group = true;
    first.quota!.accounts.push(quota().quota!.accounts[0]!);
  }
  let finishSlow!: (value: unknown) => void;
  h.read.mockImplementation((id: string) => id === share.shareId
    ? Promise.resolve(first) : new Promise(done => { finishSlow = done; }));
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(2_000);
  finishSlow(quota());
  await vi.advanceTimersByTimeAsync(0);
  const firstSource = h.sources.find(source => source.id === 'share:one');
  if (fallback) expect(firstSource?.windows[0]?.usedPercent).toBe(54);
  else expect(firstSource).toBeUndefined();
  expect(h.sources.find(source => source.id === 'share:two')).toBeDefined();
  for (const source of h.sources) for (const window of source.windows) {
    expect(window.resetsAtMs === null || window.resetsAtMs > Date.now()).toBe(true);
  }
  h.reader.setOpen(false);
});

it('clears a published quota on access refusal even while the received DTO is unchanged', async () => {
  const h = harness();
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources).toHaveLength(1);
  h.read.mockRejectedValue(new Error('access denied'));
  const calls = h.read.mock.calls.length;
  h.refuseAccess();
  expect(h.sources).toEqual([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources).toEqual([]);
  expect(h.read).toHaveBeenCalledTimes(calls);
  h.reader.setOpen(false);
});

it('bounds epoch-only refusal retries and lets healthy siblings publish', async () => {
  const h = harness();
  h.changeShares([share, { ...share, shareId: 'two' }]);
  let refusals = 0;
  h.read.mockImplementation((id: string) => {
    if (id !== share.shareId) return Promise.resolve(quota());
    if (++refusals <= 4) h.refuseAccess();
    return Promise.reject(new Error('access denied'));
  });
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(h.sources.map(source => source.id)).toEqual(['share:two']);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(h.read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.read).toHaveBeenCalledTimes(4);
  expect(h.sources.map(source => source.id)).toEqual(['share:two']);
  h.reader.setOpen(false);
});

it.each(['failed', 'permission'])('removes a share as soon as its read is %s while a sibling is pending', async kind => {
  const h = harness();
  h.changeShares([share, { ...share, shareId: 'two' }]);
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources).toHaveLength(2);
  let finishSlow!: (value: unknown) => void;
  h.read.mockImplementation((id: string) => id !== share.shareId
    ? new Promise(done => { finishSlow = done; })
    : kind === 'failed' ? Promise.reject(new Error('offline'))
      : Promise.resolve({ ...quota(), capabilities: { quota: false, usage: false } }));
  h.reader.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources.map(source => source.id)).toEqual(['share:two']);
  finishSlow(quota());
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources.map(source => source.id)).toEqual(['share:two']);
  h.reader.setOpen(false);
});

it('rechecks access epochs before publishing a fast result held by a slow sibling', async () => {
  const h = harness();
  h.changeShares([share, { ...share, shareId: 'two' }]);
  let denied = false;
  let finishSlow!: (value: unknown) => void;
  const slow = new Promise(done => { finishSlow = done; });
  h.read.mockImplementation((id: string) => id === share.shareId
    ? denied ? Promise.reject(new Error('access denied')) : Promise.resolve(quota()) : slow);
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  denied = true;
  h.refuseAccess(share.shareId, false);
  finishSlow(quota());
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources.map(source => source.id)).toEqual(['share:two']);
  expect(h.publications.flat().some(source => source.id === 'share:one')).toBe(false);
  h.reader.setOpen(false);
});

it.each([false, true])('invalidates published windows locally during a pending refresh (fallback=%s)', async fallback => {
  const h = harness();
  const value = quota();
  value.quota!.accounts[0]!.windows[0]!.remainingPercent = 82;
  value.quota!.accounts[0]!.windows[0]!.resetsAt = Date.now() + 1_000;
  if (fallback) {
    value.quota!.group = true;
    value.quota!.accounts.push(quota().quota!.accounts[0]!);
  }
  h.read.mockResolvedValue(value);
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources[0]?.windows[0]?.usedPercent).toBe(18);
  let finish!: (value: unknown) => void;
  h.read.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  h.reader.refresh();
  await vi.advanceTimersByTimeAsync(1_000);
  if (fallback) expect(h.sources[0]?.windows[0]?.usedPercent).toBe(54);
  else expect(h.sources).toEqual([]);
  expect(h.read).toHaveBeenCalledTimes(2);
  h.reader.setOpen(false);
  finish(value);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.sources).toEqual([]);
  expect(h.read).toHaveBeenCalledTimes(2);
});

it('reads only while open, removes revoked/failed quotas, and restores an authorized read', async () => {
  const h = harness();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.read).not.toHaveBeenCalled();
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources).toHaveLength(1);
  const reading = h.sources;
  h.changeShares([{ ...share }]);
  expect(h.sources).toBe(reading);
  expect(h.read).toHaveBeenCalledTimes(1);
  h.read.mockResolvedValueOnce({ ...quota(), capabilities: { quota: false, usage: false } });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.sources).toEqual([]);
  h.read.mockRejectedValueOnce(new Error('offline'));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.sources).toEqual([]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.sources).toHaveLength(1);
  h.reader.setOpen(false);
  expect(h.sources).toEqual([]);
  const count = h.read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.read).toHaveBeenCalledTimes(count);
});

it('reselects the weekly maximum on refresh without retaining the former account details', async () => {
  const h = harness();
  const value = quota();
  const first = value.quota!.accounts[0]!;
  const second = { ...first, windows: [{ ...first.windows[0]!, remainingPercent: 82, resetsAt: Date.now() + 120_000 }] };
  value.quota = { group: true, partial: false, accounts: [first, second] };
  h.read.mockResolvedValue(value);
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources[0]?.windows[0]).toMatchObject({ usedPercent: 18, resetsAtMs: second.windows[0]!.resetsAt });
  second.windows[0]!.remainingPercent = 20;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.sources[0]?.windows[0]).toMatchObject({ usedPercent: 54, resetsAtMs: first.windows[0]!.resetsAt });
  h.reader.setOpen(false);
});

it('keeps the source during a manual refresh and replaces it when the read completes', async () => {
  const h = harness();
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  const previous = h.sources;
  let resolve!: (value: unknown) => void;
  h.read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  h.reader.refresh();
  expect(h.sources).toBe(previous);
  const next = quota();
  next.quota!.accounts[0]!.windows[0]!.remainingPercent = 82;
  resolve(next);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources[0]?.windows[0]?.usedPercent).toBe(18);
  h.reader.setOpen(false);
});

it.each(['failed', 'permission'])('clears a preserved reading after a manual refresh is %s', async kind => {
  const h = harness();
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  const previous = h.sources;
  let resolve!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  h.read.mockImplementationOnce(() => new Promise((done, fail) => { resolve = done; reject = fail; }));
  h.reader.refresh();
  expect(h.sources).toBe(previous);
  if (kind === 'failed') reject(new Error('offline'));
  else resolve({ ...quota(), capabilities: { quota: false, usage: false } });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources).toEqual([]);
  h.reader.setOpen(false);
});

it.each(['owner', 'relationship'])('clears a populated reading immediately on %s change during refresh', async kind => {
  const h = harness();
  h.reader.setOpen(true);
  await vi.advanceTimersByTimeAsync(0);
  let resolve!: (value: unknown) => void;
  h.read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  h.reader.refresh();
  expect(h.sources).toHaveLength(1);
  if (kind === 'owner') h.changeOwner();
  else h.changeShares([{ ...share, status: 'paused' }]);
  expect(h.sources).toEqual([]);
  resolve(quota());
  await vi.advanceTimersByTimeAsync(0);
  expect(h.sources).toEqual([]);
  h.reader.setOpen(false);
});

it.each(['close', 'owner', 'relationship', 'access'])('drops late responses after %s changes', async kind => {
  const h = harness();
  let resolve!: (value: unknown) => void;
  h.read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  h.reader.setOpen(true);
  if (kind === 'close') { h.reader.setOpen(false); h.reader.setOpen(true); }
  if (kind === 'owner') h.changeOwner();
  if (kind === 'relationship') h.changeShares([{ ...share, status: 'paused' }]);
  if (kind === 'access') {
    h.refuseAccess();
  }
  await vi.advanceTimersByTimeAsync(0);
  const before = h.sources;
  resolve(quota());
  await vi.advanceTimersByTimeAsync(0);
  if (kind === 'access') expect(h.sources).toEqual(before);
  else expect(h.sources).toBe(before);
  if (kind !== 'close') expect(h.sources).toEqual([]);
  h.reader.setOpen(false);
});

it('preserves window.models from provider-share insights and recognizes Antigravity Gemini windows by model ID', () => {
  const now = Date.UTC(2026, 9, 11, 12, 0, 0);
  const day = 86_400_000;
  const agyShare: ProviderShareReceived = {
    ...share,
    shareId: 'agy-models',
    providerId: 'acp-plugin:antigravity:agy',
    providerLabel: 'Google Gemini',
  };
  const insights: ProviderShareInsights = {
    version: 1,
    capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' },
    usage: null,
    quota: {
      group: true,
      partial: false,
      accounts: [
        {
          state: 'ready',
          updatedAt: now - 30_000,
          balance: null,
          windows: [
            { kind: 'week', label: 'Weekly', remainingPercent: 95, resetsAt: now + 3 * day, windowMinutes: 10_080, models: ['claude-sonnet-4-6'] },
          ],
        },
        {
          state: 'ready',
          updatedAt: now - 30_000,
          balance: null,
          windows: [
            { kind: 'week', label: 'Weekly', remainingPercent: 60, resetsAt: now + 5 * day, windowMinutes: 10_080, models: ['gemini-3.1-pro'] },
            { kind: 'week', label: 'Weekly', remainingPercent: 0, resetsAt: now + 2 * day, windowMinutes: 10_080, models: ['claude-sonnet-4-6'] },
          ],
        },
      ],
    },
  };
  const source = sharedSubscription(agyShare, insights, now);
  expect(source?.windows).toEqual([
    expect.objectContaining({ kind: 'week', usedPercent: 40, models: ['gemini-3.1-pro'] }),
    expect.objectContaining({ kind: 'week', usedPercent: 100, models: ['claude-sonnet-4-6'] }),
  ]);
});
