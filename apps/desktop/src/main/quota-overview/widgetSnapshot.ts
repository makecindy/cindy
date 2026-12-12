import type {
  MobileUsageWidgetSnapshot,
  MobileUsageWidgetSource,
} from '@cindy/maker-shared/device-link-contract';

import type { MenubarView } from '../../shared/menubarQuota.js';
import { familyLogo, MENUBAR_CINDY_LOGO } from '../menubar/logos.js';
import type { MenubarFamily, MenubarModelSeries, MenubarSourceInput } from '../menubar/snapshot.js';

const WIDGET_DAYS = 30;
const FAMILIES = ['claude', 'codex', 'grok', 'kimi'] as const satisfies readonly MenubarFamily[];

const UI_KEYS = [
  'today', 'dailyAverage', 'paid', 'tokenUnit', 'noUsage', 'scopeLocal', 'scopeAll',
  'monthScopeLocal', 'monthScopeAll', 'updatedJustNow', 'updatedMinutes', 'updatedHours', 'updatedDays',
  'harness.claude-code', 'harness.codex', 'harness.pi',
];
const DURATION_KEYS = ['daysHours', 'days', 'hoursMinutes', 'hours', 'minutes'];

function widgetColor(color: string, groupedMobileRings = false): string {
  if (groupedMobileRings && color === 'fill') return 'ink';
  if (color === 'fill2') return groupedMobileRings ? 'ink2' : 'ink3';
  if (color === 'fill3') return 'ink3';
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
    if (cell.kind === 'payg' || cell.fill === null) continue;
    if (target === 'mobile' && desktopOnly.has(cell.id)) continue;
    const detail = view.details[cell.id];
    const defaultGroup = detail?.groups && detail.groups.length >= 2
      ? (detail.groups.find(group => group.id === detail.defaultGroupId) ?? detail.groups[0])
      : undefined;
    const groupedMobileRings = target === 'mobile' && (defaultGroup?.rings.length ?? 0) > 1;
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
      when: target === 'mobile' && cell.resetsAtMs == null && !cell.stale
        && cell.logoSvg === familyLogo('stepfun-plan') ? '' : cell.when,
      resetsAtMs: cell.resetsAtMs ?? null,
      ...(cell.stale ? { stale: true } : {}),
      ...(cell.unusedAtReset ? { unusedAtReset: true } : {}),
      ...(detail ? {
        detail: {
          title: detail.title,
          plan: widgetPlan,
          rings: detail.rings.map(ring => ({ fraction: ring.fraction, color: widgetColor(ring.color, groupedMobileRings) })),
          bigValue: detail.bigValue,
          bigUnit: detail.bigUnit,
          bigColor: detail.bigColor ? widgetColor(detail.bigColor) : null,
          bigCompact: detail.bigCompact,
          bigCaption: detail.bigCaption,
          legend: detail.legend.map(item => ({ label: item.label, color: widgetColor(item.color, groupedMobileRings) })),
        },
      } : {}),
    });
  }
  const scope = view.settings.scope;
  const data = view.usage.scopes[scope] ?? view.usage.scopes.all;
  const count = Math.min(view.usage.days.length, data?.daily.length ?? 0, WIDGET_DAYS);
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
