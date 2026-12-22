import { CINDY_MARK_PATH, CINDY_MARK_TRANSFORM } from '@cindy/model-providers/branding';

import {
  getAgentIslandQuotaChipWidth,
  getAgentIslandQuotaTextWidth,
  type AgentIslandQuotaItem,
} from '../../shared/agentIsland.js';
import type { MenubarView } from '../../shared/menubarQuota.js';
import { MENUBAR_CINDY_LOGO, MENUBAR_ROUTE_LOGO, monogramLogo } from '../menubar/logos.js';
import { quotaOverview } from '../menubar/routing.js';
import type { QuotaOverviewService } from '../quota-overview/service.js';
import type { AgentIslandService } from './service.js';

const CINDY_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="#000" fill-rule="evenodd" transform="${CINDY_MARK_TRANSFORM}" d="${CINDY_MARK_PATH}"/></svg>`;

export function buildAgentIslandQuota(view: MenubarView | null): AgentIslandQuotaItem[] {
  if (!view || view.gate) return [];
  const lowestText = view.statusTextByMode.lowest;
  const { selected } = quotaOverview(view.routing);
  const cells = selected?.nodes.map(node => node.cell) ?? view.sources;
  if (selected?.id === 'routes') {
    cells.push(...view.sources.filter(cell => cell.kind === 'balance'));
  }
  const readings = cells.flatMap((cell) => {
    if (cell.kind === 'payg' || cell.fill === null) return [];
    const unit = cell.valueUnit ?? '';
    const separator = unit && unit !== '%' ? ' ' : '';
    const text = cell.value !== null ? `${cell.value}${separator}${unit}` : (cell.valueLabel ?? '');
    return text ? [{ cell, text }] : [];
  });
  const lowestCell = lowestText
    ? (readings.find(({ cell, text }) => cell.kind === 'subscription' && !cell.stale && cell.value !== null && text === lowestText)
      ?? readings.find(({ cell }) => cell.kind === 'subscription' && !cell.stale && cell.reserve))?.cell
    : undefined;
  const items: AgentIslandQuotaItem[] = [];
  for (const { cell, text } of readings) {
    const lowest = cell === lowestCell;
    const compactText = lowest && lowestText ? lowestText : undefined;
    items.push({
      id: cell.id,
      logoSvg: cell.logoSvg === MENUBAR_CINDY_LOGO ? CINDY_LOGO_SVG
        : cell.logoSvg === MENUBAR_ROUTE_LOGO ? monogramLogo(cell.name) : cell.logoSvg,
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

export function startAgentIslandQuota(island: AgentIslandService, overview: QuotaOverviewService): () => void {
  let release: (() => void) | null = null;
  let unsubscribe: (() => void) | null = null;
  const publish = (view: MenubarView | null) => island.setQuota(buildAgentIslandQuota(view));
  const sync = (enabled: boolean) => {
    if (enabled && !release) {
      unsubscribe = overview.subscribe((build) => publish(build.view));
      release = overview.acquire();
      publish(overview.latest()?.view ?? null);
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
