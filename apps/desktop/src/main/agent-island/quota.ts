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
  type AgentIslandQuotaPeriodLevel,
} from '../../shared/agentIsland.js';
import type { MenubarView } from '../../shared/menubarQuota.js';
import { MENUBAR_CINDY_LOGO } from '../menubar/logos.js';
import type { MenubarBuildInput, MenubarSubscriptionInput, MenubarWindowInput } from '../menubar/snapshot.js';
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

function windowRawLabel(window: MenubarWindowInput): string {
  return (window.displayLabel ?? window.label ?? '').trim().replace(/\s+[·•|]\s+/g, ' · ');
}

function windowGroupId(window: MenubarWindowInput): string | null {
  const raw = windowRawLabel(window);
  const parsed = parsePluginQuotaWindowLabel(raw).groupName;
  if (parsed) return parsed.toLowerCase();
  const match = raw.match(/^(.+?)\s+[·•|]\s+(.+)$/);
  const groupName = match?.[1]?.trim();
  return groupName ? groupName.toLowerCase() : null;
}

function windowNormalizedModels(window: MenubarWindowInput): string[] | null {
  if (window.models === undefined) return null;
  return [...new Set(window.models.map((id) => id.trim()).filter(Boolean))].sort();
}

function windowModelScopeKey(window: MenubarWindowInput): string {
  const models = windowNormalizedModels(window);
  return models === null ? '' : models.join('\0');
}

function primaryWindow(windows: MenubarWindowInput[]): MenubarWindowInput | undefined {
  const weekly = windows.filter((window) =>
    window.kind === 'week' || pluginQuotaWindowKind({ ...window, label: windowRawLabel(window) }) === 'week',
  );
  const pool = weekly.length > 0 ? weekly : windows;
  return [...pool].sort((a, b) =>
    b.usedPercent - a.usedPercent
    || (a.resetsAtMs ?? Infinity) - (b.resetsAtMs ?? Infinity),
  )[0];
}

/**
 * Selects live non-scoped windows belonging to one model group and model scope for a subscription
 * account. Multi-pool plugin accounts follow `MenubarDetail.defaultGroupId` (which carries any
 * shared menu-bar model-group preference from #14447) instead of hardcoding a model family, and
 * windows with distinct explicit `models` scopes are narrowed to one scope so 5-hour and weekly
 * readings never mix different model pools.
 */
function selectSubscriptionGroupWindows(
  source: MenubarSubscriptionInput,
  preferredGroupId: string | undefined,
  nowMs: number,
): MenubarWindowInput[] {
  const nonScoped = source.windows.filter((window) =>
    window.kind !== 'scoped'
    && (window.models === undefined || window.models.length > 0),
  );
  const live = nonScoped.filter((window) => {
    const deadline = window.resetsAtMs ?? window.expiresAtMs;
    return Number.isFinite(window.usedPercent) && (deadline === undefined || deadline > nowMs);
  });
  if (live.length === 0) return [];

  let scoped = live;
  const allGroupIds = new Set(nonScoped.map(windowGroupId).filter((id): id is string => id !== null));
  if (allGroupIds.size >= 2) {
    const preferred = preferredGroupId?.trim().toLowerCase();
    if (preferred && allGroupIds.has(preferred)) {
      scoped = live.filter((window) => {
        const groupId = windowGroupId(window);
        return groupId === preferred || groupId === null;
      });
    } else {
      const named = live.filter((window) => windowGroupId(window) !== null);
      const primary = primaryWindow(named.length > 0 ? named : live);
      const primaryGroupId = primary ? windowGroupId(primary) : null;
      if (primaryGroupId) {
        scoped = live.filter((window) => {
          const groupId = windowGroupId(window);
          return groupId === primaryGroupId || groupId === null;
        });
      }
    }
  }
  if (scoped.length === 0) return [];

  const modelScopes = new Set(scoped.map(windowModelScopeKey));
  if (modelScopes.size >= 2) {
    const explicitScoped = scoped.filter((window) => (windowNormalizedModels(window)?.length ?? 0) > 0);
    const primary = primaryWindow(explicitScoped.length > 0 ? explicitScoped : scoped);
    const targetModels = primary ? windowNormalizedModels(primary) : null;
    if (targetModels && targetModels.length > 0) {
      const targetSet = new Set(targetModels);
      scoped = scoped.filter((window) => {
        const models = windowNormalizedModels(window);
        return models === null || models.some((id) => targetSet.has(id));
      });
    }
  }
  return scoped;
}

/**
 * Projects menu bar quota items for the macOS Agent Island, upgrading subscription accounts with
 * 5-hour / weekly windows to dual-period readings, four-tier period colors and reset times while
 * preserving the menu bar's source order, visibility, privacy masking, lowest source and narrow
 * single-percentage fallback.
 */
export function buildAgentIslandQuotaForOverview(view: MenubarView, input: MenubarBuildInput): AgentIslandQuotaItem[] {
  const baseItems = buildAgentIslandQuota(view);
  if (baseItems.length === 0) return baseItems;

  const cellsById = new Map(view.sources.map((cell) => [cell.id, cell]));
  const sourcesById = new Map(input.sources.map((source) => [source.id, source]));
  const resetFormat = new Intl.DateTimeFormat(input.locale, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const level = (remaining: number | null): 'normal' | 'warn' | 'error' => {
    const severity = quotaLevelFromRemaining(remaining ?? 100);
    return severity === 'crit' ? 'error' : severity;
  };
  const periodLevel = (remaining: number | null): AgentIslandQuotaPeriodLevel =>
    (remaining ?? 100) > 50 ? 'white' : level(remaining);
  const tightest = (windows: MenubarWindowInput[]) => [...windows].sort((a, b) =>
    b.usedPercent - a.usedPercent
    || (a.resetsAtMs ?? Infinity) - (b.resetsAtMs ?? Infinity),
  )[0];
  const remainingOf = (window: MenubarWindowInput | undefined) =>
    window ? Math.max(0, Math.min(100, 100 - window.usedPercent)) : null;

  return baseItems.map((item) => {
    const cell = cellsById.get(item.id);
    const source = sourcesById.get(item.id);
    if (!cell || !source || source.kind !== 'subscription' || (!cell.reserve && cell.valueUnit !== '%')) {
      return item;
    }

    const staleLabel = cell.stale && cell.when
      ? input.t('fact.updatedAgo', { ago: cell.when })
      : undefined;

    const detail = view.details[item.id];
    const windows = selectSubscriptionGroupWindows(source, detail?.defaultGroupId, input.nowMs);
    const short = windows.filter((window) =>
      effectivePluginWindowMinutes({ ...window, label: windowRawLabel(window) }) === 300,
    );
    const weekly = windows.filter((window) =>
      window.kind === 'week' || pluginQuotaWindowKind({ ...window, label: windowRawLabel(window) }) === 'week',
    );
    const shortLimit = tightest(short);
    const weeklyLimit = tightest(weekly);
    const fiveHoursRaw = remainingOf(shortLimit);
    const weekRaw = remainingOf(weeklyLimit);
    if (fiveHoursRaw === null && weekRaw === null) {
      if (!staleLabel) return item;
      return {
        ...item,
        accountLabel: cell.name,
        resetLabel: staleLabel,
        accessibilityLabel: `${item.accessibilityLabel}. ${staleLabel}`,
      };
    }

    const fiveHours = fiveHoursRaw === null ? null : Math.round(fiveHoursRaw);
    const week = weekRaw === null ? null : Math.round(weekRaw);
    const text = `${fiveHours ?? '–'}/${week ?? '–'}%`;
    const labels = [input.t('window.session', { hours: 5 }), input.t('window.week')];
    const detailText = [fiveHours, week].map((value, index) =>
      `${labels[index]} ${value === null ? '–' : `${value}%`}`).join(' · ');
    const resetWindow = shortLimit?.resetsAtMs != null
      ? shortLimit
      : (weeklyLimit?.resetsAtMs != null ? weeklyLimit : (shortLimit ?? weeklyLimit));
    const reset = resetWindow?.resetsAtMs ?? null;
    const periodLabel = labels[resetWindow === shortLimit ? 0 : 1];
    const resetTitle = input.t('fact.windowResets', { window: periodLabel });
    const resetRemaining = remainingOf(resetWindow);
    const resetValue = reset != null
      ? resetFormat.format(reset)
      : (resetRemaining !== null && resetRemaining >= 99.5 ? input.t('fact.notStarted') : '—');
    const resetLabel = cell.stale
      ? staleLabel
      : `${resetTitle} · ${resetValue}`;
    const accessibilityLabel = [item.accessibilityLabel, detailText, resetLabel].filter(Boolean).join('. ');

    if (cell.reserve) {
      return {
        ...item,
        accountLabel: cell.name,
        ...(resetLabel ? { resetLabel } : {}),
        accessibilityLabel,
      };
    }

    const periodLevels = { fiveHours: periodLevel(fiveHoursRaw), week: periodLevel(weekRaw) };

    return {
      ...item,
      text,
      level: item.lowest && item.compactText ? item.level : level(Math.min(fiveHoursRaw ?? 100, weekRaw ?? 100)),
      periodLevels,
      accountLabel: cell.name,
      ...(resetLabel ? { resetLabel } : {}),
      accessibilityLabel,
      width: getAgentIslandQuotaChipWidth(text),
      textWidth: getAgentIslandQuotaTextWidth(item.compactText ?? text),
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
