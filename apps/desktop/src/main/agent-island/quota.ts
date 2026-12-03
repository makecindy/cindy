/**
 * Remaining quota on the macOS Agent Island, taken from the menu bar quota overview.
 *
 * The island shows what the menu bar panel shows, in the same order and with the same
 * visibility and privacy masking, so it reuses the overview's built view instead of reading
 * usage again. It holds the overview only while the island is switched on.
 */

import {
  effectivePluginWindowMinutes, parsePluginQuotaWindowLabel, pluginQuotaWindowKind,
} from '@cindy/maker-shared/plugin-engine-quota';
import { quotaLevelFromRemaining } from '@cindy/maker-shared/quota-level';
import { CINDY_MARK_PATH, CINDY_MARK_TRANSFORM } from '@cindy/model-providers/branding';

import {
  getAgentIslandQuotaChipWidth,
  getAgentIslandQuotaTextWidth,
  type AgentIslandQuotaItem,
} from '../../shared/agentIsland.js';
import type { MenubarView } from '../../shared/menubarQuota.js';
import { ANTIGRAVITY_LOGO, MENUBAR_CINDY_LOGO } from '../menubar/logos.js';
import { buildMenubarView, type MenubarBuildInput } from '../menubar/snapshot.js';
import type { QuotaOverviewBuild, QuotaOverviewService } from '../quota-overview/service.js';
import type { AgentIslandService } from './service.js';

/** The menu bar helper draws the Cindy mark from a sentinel; the island gets the real SVG. */
const CINDY_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="#000" fill-rule="evenodd" transform="${CINDY_MARK_TRANSFORM}" d="${CINDY_MARK_PATH}"/></svg>`;

/**
 * Sources with a level to show, as the iPhone widgets pick them; pay-as-you-go and unread ones
 * have none. The plan behind the menu bar's "lowest" status text is marked, so a narrow island
 * shows the same number the menu bar icon does.
 */
export function buildAgentIslandQuota(view: MenubarView | null): AgentIslandQuotaItem[] {
  if (!view || view.gate) return [];
  const lowestText = view.statusTextByMode.lowest;
  const readings = view.sources.flatMap((cell) => {
    if (cell.kind === 'payg' || cell.fill === null) return [];
    const unit = cell.valueUnit ?? '';
    const separator = unit && unit !== '%' ? ' ' : '';
    const text = cell.value !== null ? `${cell.value}${separator}${unit}` : (cell.valueLabel ?? '');
    return text ? [{ cell, text }] : [];
  });
  // Plans at the same percentage read alike; the first in the user's order stands for them.
  // When every subscription is used up the menu bar says "0%" while plans that only have extra
  // credits left show their balance, so the first of those stands for it instead.
  const lowestCell = lowestText
    ? (readings.find(({ cell, text }) => cell.kind === 'subscription' && cell.value !== null && text === lowestText)
      ?? readings.find(({ cell }) => cell.kind === 'subscription' && cell.reserve))?.cell
    : undefined;
  const items: AgentIslandQuotaItem[] = [];
  for (const { cell, text } of readings) {
    const lowest = cell === lowestCell;
    const compactText = lowest && lowestText ? lowestText : undefined;
    items.push({
      id: cell.id,
      logoSvg: cell.logoSvg === MENUBAR_CINDY_LOGO ? CINDY_LOGO_SVG : cell.logoSvg,
      text,
      level: cell.level,
      stale: cell.stale === true,
      accessibilityLabel: cell.accessibilityLabel,
      lowest,
      ...(compactText ? { compactText } : {}),
      width: getAgentIslandQuotaChipWidth(text),
      textWidth: getAgentIslandQuotaTextWidth(compactText ?? text),
    });
  }
  return items;
}

/** Show the 5-hour and weekly windows in that order for each Antigravity or Codex account. */
export function buildAgentIslandQuotaForOverview(view: MenubarView, input: MenubarBuildInput): AgentIslandQuotaItem[] {
  if (view.gate) return [];
  const readingsByAccount = new Map<string, {
    text: string;
    detail: string;
    resetLabel: string;
    periodLevels: NonNullable<AgentIslandQuotaItem['periodLevels']>;
    level: AgentIslandQuotaItem['level'];
  }>();
  const resetFormat = new Intl.DateTimeFormat(input.locale, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const level = (remaining: number | null) => {
    const severity = quotaLevelFromRemaining(remaining ?? 100);
    return severity === 'crit' ? 'error' : severity;
  };
  const periodLevel = (remaining: number | null) => (remaining ?? 100) > 50 ? 'white' as const : level(remaining);
  const sources = input.sources.map((source) => {
    if (source.kind !== 'subscription') return source;
    const codex = source.family === 'codex';
    const antigravity = source.family === 'plugin' && source.logoSvg === ANTIGRAVITY_LOGO;
    if (!codex && !antigravity) return source;

    const windows = source.windows.filter((window) => {
      if (window.resetsAtMs !== null && window.resetsAtMs <= input.nowMs) return false;
      const pool = parsePluginQuotaWindowLabel(window.label ?? '').groupName;
      return codex || /^Gemini(?: models)?$/i.test(pool ?? '');
    });
    const limit = (period: typeof windows) => [...period].sort((a, b) =>
      b.usedPercent - a.usedPercent ||
      (a.resetsAtMs ?? Infinity) - (b.resetsAtMs ?? Infinity))[0];
    const percent = (window: (typeof windows)[number] | undefined) =>
      window ? Math.max(0, Math.min(100, Math.round(100 - window.usedPercent))) : null;
    const short = windows.filter((window) => effectivePluginWindowMinutes({ ...window, label: window.label ?? '' }) === 300);
    const weekly = windows.filter((window) => pluginQuotaWindowKind({ ...window, label: window.label ?? '' }) === 'week');
    const shortLimit = limit(short);
    const weeklyLimit = limit(weekly);
    const fiveHours = percent(shortLimit);
    const week = percent(weeklyLimit);
    if (fiveHours === null && week === null) {
      return codex ? source : { ...source, windows: [], balances: [] };
    }

    const text = `${fiveHours ?? '–'}/${week ?? '–'}%`;
    const labels = [input.t('window.session', { hours: 5 }), input.t('window.week')];
    const detail = [fiveHours, week].map((value, index) =>
      `${labels[index]} ${value === null ? '–' : `${value}%`}`).join(' · ');
    const reset = (shortLimit ?? weeklyLimit)?.resetsAtMs;
    const periodLabel = labels[shortLimit ? 0 : 1];
    const resetTitle = input.t('fact.windowResets', { window: periodLabel });
    const resetLabel = `${resetTitle} · ${reset == null ? '—' : resetFormat.format(reset)}`;
    readingsByAccount.set(source.id, {
      text, detail, resetLabel,
      periodLevels: { fiveHours: periodLevel(fiveHours), week: periodLevel(week) },
      level: level(Math.min(fiveHours ?? 100, week ?? 100)),
    });
    return { ...source, windows: [...short, ...weekly] };
  });
  const projected = buildMenubarView({ ...input, sources });
  const accountLabels = new Map(projected.sources.map((cell) => [cell.id, cell.name]));
  return buildAgentIslandQuota(projected).map((item) => {
    const reading = readingsByAccount.get(item.id);
    if (!reading) return item;
    return {
      ...item,
      text: reading.text,
      level: reading.level,
      periodLevels: reading.periodLevels,
      accountLabel: accountLabels.get(item.id),
      resetLabel: reading.resetLabel,
      accessibilityLabel: `${item.accessibilityLabel}. ${reading.detail}. ${reading.resetLabel}`,
      ...(item.lowest ? { compactText: reading.text } : {}),
      width: getAgentIslandQuotaChipWidth(reading.text),
      textWidth: getAgentIslandQuotaTextWidth(reading.text),
    };
  });
}

/** Feeds the island from the overview while the island is on; returns the stop function. */
export function startAgentIslandQuota(island: AgentIslandService, overview: QuotaOverviewService): () => void {
  let release: (() => void) | null = null;
  let unsubscribe: (() => void) | null = null;
  const publish = (build: QuotaOverviewBuild | null) => {
    island.setQuota(build ? buildAgentIslandQuotaForOverview(build.view, build.input) : []);
  };
  const sync = (enabled: boolean) => {
    if (enabled && !release) {
      // Subscribed first, so the first build after acquiring reaches the island.
      unsubscribe = overview.subscribe(publish);
      release = overview.acquire();
      publish(overview.latest());
    } else if (!enabled && release) {
      release();
      unsubscribe?.();
      release = null;
      unsubscribe = null;
      island.setQuota([]);
    }
  };
  const offEnabled = island.subscribeEnabled(sync);
  sync(island.isEnabled());
  return () => {
    offEnabled();
    sync(false);
  };
}
