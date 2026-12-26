import { mountPage } from '../../ui-page/harness';
import i18n from '../../../src/renderer/i18n';
import { QuotaTray } from '../../../src/renderer/quota-tray-panel';
import { buildMenubarView, type MenubarSourceInput, type MenubarSubscriptionInput, type MenubarUsageScopeInput, type MenubarUsageSliceInput } from '../../../src/main/menubar/snapshot';
import type { MenubarRouteInput } from '../../../src/main/menubar/routing';
import { familyLogo, MENUBAR_CINDY_LOGO, MENUBAR_HARNESS_LOGOS, providerLogo } from '../../../src/main/menubar/logos';
import { DEFAULT_MENUBAR_SETTINGS, type MenubarView } from '../../../src/shared/menubarQuota';
import { QUOTA_PANEL_DESIGN } from '../../../src/shared/quotaPanelDesign';
import { buildMenubarDevices } from '../../../src/main/menubar/devices';
import type { DeviceCustomIcon } from '../../../src/shared/deviceIconPresets';
import type { DeviceLinkDeviceView } from '../../../src/shared/deviceLinkIpc';

function directoryDevice(deviceId: string, name: string, platform: string, extra: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView {
  return {
    deviceId, name, platform, appVersion: null, lastSeenAt: null, online: true, busy: false,
    remoteControlEnabled: true, controlEnabled: true, isSelf: false, ...extra,
  };
}

function fixturePicture(): DeviceCustomIcon {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 48;
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#5b8cc8';
  context.fillRect(0, 0, 48, 48);
  context.fillStyle = '#ffb347';
  context.beginPath();
  context.arc(24, 24, 16, 0, Math.PI * 2);
  context.fill();
  return canvas.toDataURL('image/png') as DeviceCustomIcon;
}

mountPage({
  render: ctx => {
    const now = Date.now();
    const strings: Record<string, string> = {};
    const flatten = (object: Record<string, unknown>, prefix = '') => {
      for (const [key, value] of Object.entries(object)) {
        if (typeof value === 'string') strings[prefix + key] = value;
        else if (value && typeof value === 'object') flatten(value as Record<string, unknown>, prefix + key + '.');
      }
    };
    flatten(i18n.getResourceBundle(ctx.locale, 'common').menubar.ui);
    strings['harness.auxiliary'] = i18n.t('usageHistory.auxiliary.label');
    const days = Array.from({ length: 90 }, (_, i) => new Date(now - (89 - i) * 86400000).toISOString().slice(0, 10));
    const daily = days.map((_, i) => ({
      money: [i % 3, (i % 7) * 5, 0] as [number, number, number],
      paid: i % 5 === 0 ? 12 : 0,
      tokens: [(i % 4 + 1) * 2_500_000, ((i % 7) + 1) * 4_000_000, (i % 3) * 300_000, 0, (i % 2) * 1_200_000] as [number, number, number, ...number[]],
    }));
    const models = [
      { name: 'Opus 5.5', harness: 'claude-code' as const, money: 120, tokens: 48_600_000 },
      { name: 'GPT-6.2 Sol', harness: 'codex' as const, money: 80, tokens: 22_200_000 },
      { name: 'Gemini 4 Neon', harness: 'acp' as const, money: 0, tokens: 11_700_000 },
    ];
    const scope: MenubarUsageScopeInput = { daily, models: { '7': models, '30': models, '90': models }, devices: [{ name: 'Preview', isSelf: true, syncedAtMs: null }] };
    if (ctx.case === 'usage-lens') {
      const modelSlices: MenubarUsageSliceInput[] = [
        { id: 'model:opus', name: 'Opus 5.5', color: 'model1' }, { id: 'model:sol', name: 'GPT-6.2 Sol', color: 'model2' },
        { id: 'model:neon', name: 'Gemini 4 Neon', color: 'model3' }, { id: 'model:fable', name: 'Fable 5.2', color: 'model4' },
        { id: 'model:astra', name: 'GPT-6.2 Astra', color: 'model5' }, { id: 'other', color: 'ink2' },
        { id: 'auxiliary', color: 'ink3' },
      ];
      const engineSlices: MenubarUsageSliceInput[] = [
        { id: 'codex', color: 'codex' }, { id: 'claude-code', color: 'claude' }, { id: 'pi', color: 'pi' },
        { id: 'engine:acp-plugin:agy', name: 'Antigravity', color: 'acp' }, { id: 'engine:acp-plugin:dsh', name: 'DSH', color: 'model5' },
        { id: 'auxiliary', color: 'ink3' },
      ];
      const activity = [[0, 1, 4], [0, 3, 1], [1, 0, 4], [2, 3, 3], [3, 2, 2], [4, 0, 2], [5, 4, 1], [6, 5, 1]] as const;
      const modelTokens = days.map(() => modelSlices.map(() => 0));
      const engineTokens = days.map((_, index) => {
        const totals = engineSlices.map(() => 0);
        if (index === days.length - 2) return totals;
        for (const [model, engine, weight] of activity) {
          const amount = weight * (1 + index % 3) * 1_000_000;
          modelTokens[index][model] += amount;
          totals[engine] += amount;
        }
        return totals;
      });
      const windows = (slices: MenubarUsageSliceInput[], tokens: number[][]) => ({
        '7': { slices, tokens: tokens.slice(-7) }, '30': { slices, tokens: tokens.slice(-30) }, '90': { slices, tokens },
      });
      scope.daily = daily.map((day, index) => {
        const [codex, claude, pi, antigravity, dsh, auxiliary] = engineTokens[index];
        return { ...day, tokens: [claude, codex, pi, auxiliary, antigravity + dsh] };
      });
      scope.breakdowns = { models: windows(modelSlices, modelTokens), engines: windows(engineSlices, engineTokens) };
    }
    let settings = { ...DEFAULT_MENUBAR_SETTINGS };
    let listener: ((view: MenubarView | null) => void) | undefined;
    let unread = true;
    let devicesListed = true;
    const used = ctx.case === 'crowded' ? [87, 35, 63, 100, 0, 13, 48, 28] : [95, 39, 60];
    const names = ctx.case === 'crowded' ? ['alex', 'mxm', 'mira', 'leo', 'nova', 'vick', 'dash', 'guy'] : ['Home-PC', 'guyong', 'Work'];
    const build = () => {
      const sources: MenubarSourceInput[] = names.map((name, i) => {
        const family = ctx.case === 'crowded' && i % 2 ? 'claude' : 'codex';
        return {
          kind: 'subscription', id: name, providerId: name, family, logoSvg: familyLogo(family),
          brand: family === 'claude' ? 'Claude' : 'Codex', account: name, plan: 'Pro',
          windows: [{ kind: 'week', usedPercent: used[i], resetsAtMs: now + 14400000 * (i + 1), windowMinutes: 10080 }],
          credits: used[i] === 100 ? 1250 : null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
        };
      });
      if (ctx.case === 'crowded') sources.unshift({ kind: 'balance', id: 'cindy', logoSvg: MENUBAR_CINDY_LOGO, available: 90.2,
        fullAmount: 100, burnPerDay: 3, observedAtMs: now, currency: 'CNY', quota: null });
      if (ctx.case === 'detail-fit') sources.unshift({
        kind: 'subscription', id: 'antigravity', providerId: 'acp-plugin:agy:agy', family: 'plugin',
        logoSvg: familyLogo('plugin'), brand: 'Antigravity', account: null, plan: 'Google AI Pro',
        windows: [
          { kind: 'custom', label: 'Gemini Models · weekly', usedPercent: 5, resetsAtMs: now + 5 * 86400000, windowMinutes: 10080 },
          { kind: 'custom', label: 'Gemini Models · 5h', usedPercent: 6, resetsAtMs: now + 3 * 3600000, windowMinutes: 300 },
          { kind: 'custom', label: 'Claude and GPT models · weekly', usedPercent: 2, resetsAtMs: now + 6 * 86400000, windowMinutes: 10080 },
          { kind: 'custom', label: 'Claude and GPT models · 5h', usedPercent: 4, resetsAtMs: now + 2 * 3600000, windowMinutes: 300 },
        ],
        credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
      });
      if (ctx.case === 'capacity-plans') {
        sources.splice(0, sources.length,
          {
            kind: 'subscription', id: 'claude-max', providerId: 'anthropic', family: 'claude',
            logoSvg: familyLogo('claude'), brand: 'Claude', account: 'dash@example.com', plan: 'Max 20×',
            windows: [
              { kind: 'session', usedPercent: 18, resetsAtMs: now + 3 * 3600000, windowMinutes: 300 },
              { kind: 'week', usedPercent: 32, resetsAtMs: now + 4 * 86400000, windowMinutes: 10080 },
            ],
            credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
            capacity: [{
              poolKey: 'weekly', windowMinutes: 10080, status: 'ready',
              fullUsd: 240, fullTokens: 48_000_000, remainingUsd: 163.2, remainingTokens: 32_640_000,
              remainingPercent: 68, currentWindowUsd: 76.8, currentWindowTokens: 15_360_000,
              cacheReadRatio: 0.84, sampleCount: 6, observedDeltaPercent: 32, requiredDeltaPercent: 10, updatedAtMs: now,
            }],
          },
          {
            kind: 'subscription', id: 'antigravity', providerId: 'acp-plugin:agy:agy', family: 'plugin',
            logoSvg: familyLogo('plugin'), brand: 'Antigravity', account: null, plan: 'Google AI Pro',
            windows: [
              { kind: 'custom', label: 'Gemini Models · 5h', usedPercent: 8, resetsAtMs: now + 3 * 3600000, windowMinutes: 300 },
              { kind: 'custom', label: 'Gemini Models · weekly', usedPercent: 15, resetsAtMs: now + 5 * 86400000, windowMinutes: 10080 },
              { kind: 'custom', label: 'Claude and GPT Models · 5h', usedPercent: 30, resetsAtMs: now + 2 * 3600000, windowMinutes: 300 },
              { kind: 'custom', label: 'Claude and GPT Models · weekly', usedPercent: 45, resetsAtMs: now + 5 * 86400000, windowMinutes: 10080 },
            ],
            credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
            capacity: [
              {
                poolKey: 'pool:gemini', poolLabel: 'Gemini', windowMinutes: 10080, status: 'ready',
                fullUsd: 140, fullTokens: 64_000_000, remainingUsd: 119, remainingTokens: 54_400_000,
                remainingPercent: 85, currentWindowUsd: 21, currentWindowTokens: 9_600_000,
                cacheReadRatio: 0.78, sampleCount: 4, observedDeltaPercent: 15, requiredDeltaPercent: 10, updatedAtMs: now,
              },
              {
                poolKey: 'pool:claude-gpt', poolLabel: 'Claude & GPT', windowMinutes: 10080, status: 'ready',
                fullUsd: 88, fullTokens: 17_600_000, remainingUsd: 48.4, remainingTokens: 9_680_000,
                remainingPercent: 55, currentWindowUsd: 39.6, currentWindowTokens: 7_920_000,
                cacheReadRatio: 0.81, sampleCount: 5, observedDeltaPercent: 25, requiredDeltaPercent: 10, updatedAtMs: now,
              },
            ],
          },
          {
            kind: 'subscription', id: 'codex-plus', providerId: 'openai', family: 'codex',
            logoSvg: familyLogo('codex'), brand: 'Codex', account: 'dash@example.com', plan: 'Plus',
            windows: [{ kind: 'week', usedPercent: 6, resetsAtMs: now + 6 * 86400000, windowMinutes: 10080 }],
            credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
            capacity: [{
              poolKey: 'weekly', windowMinutes: 10080, status: 'warming',
              fullUsd: null, fullTokens: null, remainingUsd: null, remainingTokens: null,
              remainingPercent: 94, currentWindowUsd: 5.5, currentWindowTokens: 1_100_000,
              cacheReadRatio: null, sampleCount: 1, observedDeltaPercent: 6, requiredDeltaPercent: 10, updatedAtMs: now,
            }],
          },
        );
      }
      let routes: MenubarRouteInput[] | undefined;
      if (ctx.case === 'routing') {
        const sub = (id: string, providerId: string, family: 'claude' | 'codex' | 'plugin', brand: string, account: string, usedPercent: number, resetMs: number): MenubarSourceInput => ({
          kind: 'subscription', id, providerId, family, logoSvg: providerLogo(providerId, brand),
          brand, account, plan: 'Pro',
          windows: [{ kind: 'week', usedPercent, resetsAtMs: now + resetMs, windowMinutes: 10080 }],
          credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
        });
        sources.splice(0, sources.length,
          sub('grok-1', 'xai', 'plugin', 'Grok', 'lizi-grok', 17, 5 * 86400000 + 14 * 3600000),
          sub('claude-1', 'anthropic', 'claude', 'Claude', 'lizi-1', 60, 6 * 3600000),
          sub('claude-2', 'anthropic', 'claude', 'Claude', 'lizi-2', 75, 2 * 86400000),
          sub('claude-3', 'anthropic', 'claude', 'Claude', 'lizi-3', 55, 3 * 86400000),
          sub('claude-4', 'anthropic', 'claude', 'Claude', 'lizi-4', 82, 4 * 86400000),
          sub('codex-1', 'openai', 'codex', 'Codex', 'mxm', 42, 4 * 86400000 + 20 * 3600000),
          sub('codex-2', 'openai', 'codex', 'Codex', 'lco', 66, 5 * 86400000),
          sub('gemini-1', 'google', 'plugin', 'Google Gemini', 'jiali', 92, 2 * 86400000 + 19 * 3600000),
          sub('gemini-2', 'google', 'plugin', 'Google Gemini', 'dash', 90, 3 * 86400000),
          sub('gemini-3', 'google', 'plugin', 'Google Gemini', 'guy', 94, 4 * 86400000),
        );
        const anthropicMember = { providerId: 'anthropic', name: 'Anthropic', logoSvg: familyLogo('claude') };
        const openaiMember = { providerId: 'openai', name: 'OpenAI', logoSvg: familyLogo('codex') };
        const googleMember = { providerId: 'google', name: 'Google Gemini', logoSvg: providerLogo('google', 'Google Gemini') };
        routes = [
          { kind: 'merged', id: 'merged:anthropic', name: 'Anthropic', members: [anthropicMember] },
          { kind: 'merged', id: 'merged:openai', name: 'OpenAI', members: [openaiMember] },
          { kind: 'merged', id: 'merged:google', name: 'Google Gemini', members: [googleMember] },
          {
            kind: 'custom', id: 'custom:daily', name: '日常主力',
            sources: [
              { model: { id: 'claude-opus-4-6', name: 'Opus 4.6' }, name: 'Anthropic', logoSvg: familyLogo('claude'), members: [anthropicMember] },
              { model: { id: 'gpt-5.4', name: 'GPT-5.4' }, name: 'OpenAI', logoSvg: familyLogo('codex'), members: [openaiMember] },
            ],
          },
        ];
      }
      if (ctx.case === 'window-pairs') {
        const HOUR = 3600000;
        const sub = (family: 'claude' | 'codex', account: string, short: number | null, week: number, extra: Partial<MenubarSubscriptionInput> = {}): MenubarSourceInput => ({
          kind: 'subscription', id: account, providerId: family === 'claude' ? 'anthropic' : 'openai', family, logoSvg: familyLogo(family),
          brand: family === 'claude' ? 'Claude' : 'Codex', account, plan: 'Pro',
          windows: [
            ...(short === null ? [] : [{ kind: 'session' as const, usedPercent: short, resetsAtMs: now + 2.25 * HOUR, windowMinutes: 300 }]),
            { kind: 'week' as const, usedPercent: week, resetsAtMs: now + 76.5 * HOUR, windowMinutes: 10080 },
          ],
          credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now, ...extra,
        });
        sources.splice(0, sources.length,
          sub('codex', 'alex', 28, 42),
          sub('codex', 'mira', 100, 35),
          sub('codex', 'kai', 30, 100, { credits: 1240 }),
          sub('claude', 'nova', 45, 100),
          sub('claude', 'leo', null, 60),
          sub('claude', 'vick', 12, 71, { lastSeenAtMs: now - 3 * HOUR }),
        );
        settings.routingScope = 'all';
        routes = [
          { kind: 'merged', id: 'merged:openai', name: 'OpenAI', members: [{ providerId: 'openai', name: 'OpenAI', logoSvg: familyLogo('codex') }] },
          { kind: 'merged', id: 'merged:anthropic', name: 'Anthropic', members: [{ providerId: 'anthropic', name: 'Anthropic', logoSvg: familyLogo('claude') }] },
        ];
      }
      const view = buildMenubarView({
        nowMs: now, locale: ctx.locale, moneySymbol: '¥', settings, sources, routes, tasks: [],
        usage: { days, scopes: { all: scope, local: scope } }, updatedAtMs: now,
        harnessLogos: MENUBAR_HARNESS_LOGOS, uiStrings: strings,
        t: (key, values) => i18n.t('menubar.' + key, values) as string,
      });
      view.presentation = QUOTA_PANEL_DESIGN;
      view.tasks = [{ sessionId: 'usage-task', title: 'Usage task', harness: 'codex', logoSvg: familyLogo('codex'),
        value: 25, tokens: 10, running: false, startedAtMs: null, idleStatus: '', meta: '' }];
      if (ctx.case === 'usage-money') {
        const usage = view.usage.scopes[view.settings.scope];
        usage.daily = daily.map(day => ({ ...day, money: [0, 0, 0], paid: 0, tokens: [0, 0, 0] }));
        const last = usage.daily[usage.daily.length - 1];
        last.money = [9_999.99, 10_000, 6_221.18];
        last.paid = 10_001;
        last.tokens = [12_400_000, 48_600_000, 933_000, 2_000_000, 11_700_000];
        usage.models['7'] = [
          { name: 'Opus 5.5', harness: 'claude-code', money: 100.01, tokens: 48_600_000 },
          { name: 'Example fee model', harness: 'codex', money: 100.01, tokens: 0 },
        ];
        view.taskMoneySymbol = '$';
        view.tasks = [
          { sessionId: 'usage-task', title: 'Usage task', harness: 'codex', logoSvg: familyLogo('codex'),
            value: 26_221.17, tokens: 12_400_000, running: false, startedAtMs: null, idleStatus: '', meta: '' },
          { sessionId: 'fee-task', title: 'Fee-only task', harness: 'codex', logoSvg: familyLogo('codex'),
            value: 26_221.17, tokens: 0, running: false, startedAtMs: null, idleStatus: '', meta: '' },
        ];
      }
      const listed = !devicesListed ? null : [
        directoryDevice('self', 'Studio MacBook Pro', 'darwin', { isSelf: true, deviceInfo: { modelLabel: 'MacBook Pro (16-inch, 2024)' } }),
        directoryDevice('air', 'MacBook Air', 'darwin', { deviceInfo: { modelLabel: 'MacBook Air (M3, 2024)' } }),
        directoryDevice('phone', 'iPhone', 'ios'),
        directoryDevice('server', 'Build server', 'linux', { busy: true, deviceInfo: { osVersion: 'Ubuntu 24.04 LTS' } }),
        directoryDevice('office', 'Office PC', 'win32', { online: false, lastSeenAt: new Date(now - 3 * 3_600_000).toISOString() }),
        directoryDevice('ipad', 'iPad', 'ios', { online: false, lastSeenAt: new Date(now - 2 * 86_400_000).toISOString() }),
      ];
      const deviceList = buildMenubarDevices({
        directory: listed,
        controllers: listed ? [{ deviceId: 'air', name: 'MacBook Air' }] : [],
        selfName: 'Studio MacBook Pro',
        selfDeviceId: null,
        selfPlatform: 'darwin',
        iconPrefs: {
          dataOwnerId: 'fixture', ownerGeneration: 1, cloudIds: new Set(),
          icons: new Map<string, DeviceCustomIcon>([['phone', 'sparkles'], ['office', fixturePicture()]]),
        },
        privacy: settings.privacy,
        t: key => strings[key.replace(/^ui\./, '')] ?? key,
      });
      view.devices = deviceList.devices;
      view.deviceIcons = deviceList.deviceIcons;
      view.activities = Array.from({ length: 8 }, (_, i) => ({
        sessionId: 'preview-' + i, title: 'Review task ' + (i + 1), logoSvg: familyLogo('codex'),
        companion: false, attention: unread, phase: 'needs-interaction', preview: 'Review the latest changes',
        status: strings.activityWaiting, startedAtMs: null, lastActivityAtMs: now - (i + 1) * 60000,
      }));
      return view;
    };
    window.quotaTray = {
      ready: () => listener?.(build()),
      painted: () => {
        if (!document.querySelector('.panel') || [...document.images].some(image => !image.complete)) {
          throw new Error('Tray reported presentation readiness before its content loaded');
        }
        document.documentElement.dataset.quotaPainted = 'true';
      },
      onWindowHiddenChange: callback => {
        const hide = () => callback(true);
        const show = () => callback(false);
        const toggleUnread = () => { unread = !unread; listener?.(build()); };
        const toggleDevices = () => { devicesListed = !devicesListed; listener?.(build()); };
        window.addEventListener('fixture-tray-hide', hide);
        window.addEventListener('fixture-tray-show', show);
        window.addEventListener('fixture-toggle-unread', toggleUnread);
        window.addEventListener('fixture-toggle-devices', toggleDevices);
        callback(false);
        return () => {
          window.removeEventListener('fixture-tray-hide', hide);
          window.removeEventListener('fixture-tray-show', show);
          window.removeEventListener('fixture-toggle-unread', toggleUnread);
          window.removeEventListener('fixture-toggle-devices', toggleDevices);
        };
      },
      subscribe: callback => { listener = callback; return () => { listener = undefined; }; },
      refresh: () => listener?.(build()), openApp: () => {},
      openSession: id => { document.documentElement.dataset.openedSession = id; }, detailAction: () => {},
      openProviderSettings: () => {}, openDeviceManagement: () => { document.documentElement.dataset.openedDeviceManagement = 'true'; },
      resize: height => { document.documentElement.dataset.quotaNaturalHeight = String(height); },
      updateSettings: patch => { settings = { ...settings, ...patch }; listener?.(build()); },
    };
    return <QuotaTray/>;
  },
});
