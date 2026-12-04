import { mountPage } from '../../ui-page/harness';
import i18n from '../../../src/renderer/i18n';
import { QuotaTray } from '../../../src/renderer/quota-tray-panel';
import { buildMenubarView, type MenubarSourceInput } from '../../../src/main/menubar/snapshot';
import { familyLogo, MENUBAR_CINDY_LOGO, MENUBAR_HARNESS_LOGOS } from '../../../src/main/menubar/logos';
import { DEFAULT_MENUBAR_SETTINGS, type MenubarView } from '../../../src/shared/menubarQuota';
import { QUOTA_PANEL_DESIGN } from '../../../src/shared/quotaPanelDesign';

// UI regression: eight unread tasks used to force nested scrollbars and hide the headline.
// Render the production panel and snapshot builder; only the host/data boundary is simulated.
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
    const days = Array.from({ length: 90 }, (_, i) => new Date(now - (89 - i) * 86400000).toISOString().slice(0, 10));
    const daily = days.map((_, i) => ({
      money: (i === 89 ? [2, 1, 0] : [0, 0, 0]) as [number, number, number],
      paid: i === 89 ? 2 : 0, recordedSpend: i === 89 ? 2 : 0,
      subscriptionEstimate: i === 89 ? 1 : undefined,
      tokens: [10, 20, 0] as [number, number, number],
    }));
    const scope = { daily, models: { '7': [], '30': [], '90': [] }, devices: [{ name: 'Preview', isSelf: true, syncedAtMs: null }] };
    let settings = { ...DEFAULT_MENUBAR_SETTINGS };
    let listener: ((view: MenubarView | null) => void) | undefined;
    let unread = true;
    // crowded: nine sources at the widest panel, a balance and a used-up account on credits among
    // them (a Windows screenshot, 2026-11-22: "100" wrapped over its "%" and "¥90.20" ran into
    // the next column).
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
      // detail-fit: a plugin engine reporting four windows, as Antigravity does; its detail page has
      // the longest legend and reset sentence (a Windows recording, 2026-11-26: the page jumped up
      // and down nonstop on Antigravity and Grok, never on OpenAI).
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
      const view = buildMenubarView({
        nowMs: now, locale: ctx.locale, moneySymbol: '¥', settings, sources, tasks: [],
        usage: { days, scopes: { all: scope, local: scope } }, updatedAtMs: now,
        harnessLogos: MENUBAR_HARNESS_LOGOS, uiStrings: strings,
        t: (key, values) => i18n.t('menubar.' + key, values) as string,
      });
      view.presentation = QUOTA_PANEL_DESIGN;
      view.tasks = [{ sessionId: 'usage-task', title: 'Usage task', harness: 'codex', logoSvg: familyLogo('codex'),
        value: 25, tokens: 10, running: false, startedAtMs: null, idleStatus: '', meta: '' }];
      if (ctx.case === 'usage-money') {
        const usage = view.usage.scopes[view.settings.scope];
        usage.daily = daily.map(day => ({ ...day, money: [0, 0, 0], paid: 0 }));
        const last = usage.daily[usage.daily.length - 1];
        last.money = [9_999.99, 10_000, 6_221.18];
        last.paid = 10_001;
        last.recordedSpend = 10_001;
        last.subscriptionEstimate = 16_220.17;
        usage.models['7'] = [{ name: 'Example model', harness: 'codex', money: 100.01, tokens: 20 }];
        view.taskMoneySymbol = '$';
        view.tasks[0].value = 26_221.17;
      }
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
        window.addEventListener('fixture-tray-hide', hide);
        window.addEventListener('fixture-tray-show', show);
        window.addEventListener('fixture-toggle-unread', toggleUnread);
        callback(false);
        return () => {
          window.removeEventListener('fixture-tray-hide', hide);
          window.removeEventListener('fixture-tray-show', show);
          window.removeEventListener('fixture-toggle-unread', toggleUnread);
        };
      },
      subscribe: callback => { listener = callback; return () => { listener = undefined; }; },
      refresh: () => listener?.(build()), openApp: () => {},
      openSession: id => { document.documentElement.dataset.openedSession = id; }, detailAction: () => {},
      openProviderSettings: () => {}, openRemoteControlSettings: () => {},
      resize: height => { document.documentElement.dataset.quotaNaturalHeight = String(height); },
      updateSettings: patch => { settings = { ...settings, ...patch }; listener?.(build()); },
    };
    return <QuotaTray/>;
  },
});
