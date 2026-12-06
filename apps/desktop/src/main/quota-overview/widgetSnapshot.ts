/**
 * iPhone home-screen widget snapshot, projected from the quota overview's panel view.
 *
 * Pure: the widget shows exactly what a panel shows (same sources, order, masking and money
 * basis), so it reuses the built view instead of reading usage a second time.
 */

import type {
  MobileUsageWidgetSnapshot,
  MobileUsageWidgetSource,
} from '@cindy/maker-shared/device-link-contract';

import type { MenubarView } from '../../shared/menubarQuota.js';
import { familyLogo, MENUBAR_CINDY_LOGO } from '../menubar/logos.js';
import type { MenubarFamily, MenubarModelSeries, MenubarSourceInput } from '../menubar/snapshot.js';

const WIDGET_DAYS = 30;
const FAMILIES = ['claude', 'codex', 'grok', 'kimi'] as const satisfies readonly MenubarFamily[];

/** Panel strings the widget needs, plus the duration templates for live countdowns. */
const UI_KEYS = [
  'today', 'dailyAverage', 'paid', 'tokenUnit', 'noUsage', 'scopeLocal', 'scopeAll',
  'monthScopeLocal', 'monthScopeAll', 'updatedJustNow', 'updatedMinutes', 'updatedHours', 'updatedDays',
  'harness.claude-code', 'harness.codex', 'harness.pi',
];
const DURATION_KEYS = ['daysHours', 'days', 'hoursMinutes', 'hours', 'minutes'];

/** Keeps older mobile widgets on colors they already know (`fill2`/`fill3` → `ink3`, `codex2` → `codex`). */
function widgetColor(color: string): string {
  if (color === 'fill2' || color === 'fill3') return 'ink3';
  if (color === 'codex2') return 'codex';
  return color;
}

export function buildUsageWidgetSnapshot(
  view: MenubarView,
  nowMs: number,
  raw: (key: string) => string | null,
  series?: MenubarModelSeries,
  target: 'mobile' | 'desktop' = 'mobile',
  sourceInputs: readonly MenubarSourceInput[] = [],
): MobileUsageWidgetSnapshot | null {
  if (view.gate) return null;
  const logoOf = new Map<string, MobileUsageWidgetSource['logo']>(
    FAMILIES.map(family => [familyLogo(family), family]),
  );
  logoOf.set(MENUBAR_CINDY_LOGO, 'cindy');
  const desktopOnly = new Set(sourceInputs.flatMap(source =>
    source.kind === 'subscription' && source.family === 'qianfan-personal' ? [source.id] : []));
  const sources: MobileUsageWidgetSource[] = [];
  for (const cell of view.sources) {
    // Pay-as-you-go and unread sources have no level; the panel lists them as rows, not tubes.
    if (cell.kind === 'payg' || cell.fill === null) continue;
    if (target === 'mobile' && desktopOnly.has(cell.id)) continue;
    const detail = view.details[cell.id];
    const defaultGroup = detail?.groups && detail.groups.length >= 2
      ? (detail.groups.find(group => group.id === detail.defaultGroupId) ?? detail.groups[0])
      : undefined;
    const widgetPlan = detail
      ? (defaultGroup ? (detail.plan ? `${detail.plan} · ${defaultGroup.label}` : defaultGroup.label) : detail.plan)
      : '';
    sources.push({
      id: cell.id,
      kind: cell.kind,
      name: cell.name,
      logo: logoOf.get(cell.logoSvg) ?? null,
      monogram: [...cell.name.trim()][0]?.toUpperCase() ?? '?',
      value: cell.value,
      unit: cell.valueUnit,
      label: cell.valueLabel,
      level: cell.level,
      fill: cell.fill,
      ...(typeof cell.cycleFill === 'number' && Number.isFinite(cell.cycleFill) ? { cycleFill: cell.cycleFill } : {}),
      reserve: cell.reserve,
      emphasized: cell.emphasized,
      // The iPhone lock-screen accessibility label treats nonempty timing text as a reset.
      when: target === 'mobile' && cell.resetsAtMs == null && !cell.stale
        && cell.logoSvg === familyLogo('stepfun-plan') ? '' : cell.when,
      resetsAtMs: cell.resetsAtMs ?? null,
      ...(cell.stale ? { stale: true } : {}),
      ...(cell.unusedAtReset ? { unusedAtReset: true } : {}),
      ...(detail ? {
        detail: {
          title: detail.title,
          plan: widgetPlan,
          rings: detail.rings.map(ring => ({ fraction: ring.fraction, color: widgetColor(ring.color) })),
          bigValue: detail.bigValue,
          bigUnit: detail.bigUnit,
          bigColor: detail.bigColor ? widgetColor(detail.bigColor) : null,
          bigCompact: detail.bigCompact,
          bigCaption: detail.bigCaption,
          legend: detail.legend.map(item => ({ label: item.label, color: widgetColor(item.color) })),
        },
      } : {}),
    });
  }
  const scope = view.settings.scope;
  const data = view.usage.scopes[scope] ?? view.usage.scopes.all;
  const count = Math.min(view.usage.days.length, data?.daily.length ?? 0, WIDGET_DAYS);
  // Same days as the view; the series is collected alongside it, so it only lines up when its length matches.
  const seriesDaily = series && series.daily.length === view.usage.days.length && count > 0
    ? series.daily.slice(-count) : undefined;
  const seriesTokens = seriesDaily ? series!.tokens.slice(-count) : undefined;
  const strings: Record<string, string> = {};
  for (const key of UI_KEYS) {
    const value = view.strings[key];
    if (value !== undefined) strings[key] = value;
  }
  for (const key of DURATION_KEYS) {
    const value = raw(`menubar.durationShort.${key}`);
    if (value !== null) strings[`durationShort.${key}`] = value;
  }
  const resetsIn = raw('menubar.cell.resetsIn');
  if (resetsIn !== null) strings.resetsIn = resetsIn;
  let updatedAtMs = view.updatedAtMs;
  if (target === 'mobile' && desktopOnly.size > 0) {
    // An excluded desktop reading cannot make the quota rows on the phone look fresh.
    const retained = new Set(sources.map(source => source.id));
    updatedAtMs = null;
    for (const source of sourceInputs) {
      if (!retained.has(source.id)) continue;
      const at = source.kind === 'subscription' ? source.updatedAtMs : source.kind === 'balance' ? source.observedAtMs : null;
      if (at !== null && (updatedAtMs === null || at > updatedAtMs)) updatedAtMs = at;
    }
  }
  return {
    version: 1,
    generatedAtMs: nowMs,
    updatedAtMs,
    locale: view.locale,
    moneySymbol: view.moneySymbol,
    sources,
    usage: {
      scope,
      days: count > 0 ? view.usage.days.slice(-count) : [],
      daily: count > 0 && data ? data.daily.slice(-count).map((day, i) => {
        const models = seriesDaily?.[i];
        const modelTokens = seriesTokens?.[i];
        return { ...day, ...(models && modelTokens ? { models, modelTokens } : {}) };
      }) : [],
      ...(seriesDaily ? { models: series!.models } : {}),
    },
    strings,
  };
}
