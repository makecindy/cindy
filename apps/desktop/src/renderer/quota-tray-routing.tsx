import { useId, type ReactNode } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import type {
  MenubarExpiringItem,
  MenubarQuotaAlert,
  MenubarRouteNode,
  MenubarRouting,
  MenubarRoutingScope,
  MenubarRoutingScopeId,
  MenubarSourceCell,
  MenubarSourceGroup,
  MenubarView,
  MenubarWindowPair,
} from '../shared/menubarQuota';
import { Logo, text } from './quota-tray-pages';
import { CountUp, SourceValue, SparePie, Tube } from './quota-tray-tube';

export const ALL_MODELS_SCOPE: MenubarRoutingScopeId = 'all';

export interface RouteScopeTab {
  id: MenubarRoutingScopeId;
  label: string;
}

export interface RouteLayer {
  scope: MenubarRoutingScope;
  crumbs: MenubarRouteNode[];
  nodes: MenubarRouteNode[];
}

export interface RoutingUiState {
  routeScope: MenubarRoutingScopeId | null;
  routePath: string[];
  routeScopeHeld: boolean;
}

export function scopeTabs(routing: MenubarRouting): RouteScopeTab[] {
  const tabs: RouteScopeTab[] = routing.scopes.map(scope => ({ id: scope.id, label: scope.label }));
  if (routing.allModels) tabs.push({ id: ALL_MODELS_SCOPE, label: routing.allModels.label });
  return tabs;
}

export function isAllModelsShown(routing: MenubarRouting, routeScope: MenubarRoutingScopeId | null): boolean {
  return Boolean(routing.allModels) && (routeScope ?? routing.defaultScope) === ALL_MODELS_SCOPE;
}

export function resolveRouteLayer(
  routing: MenubarRouting,
  routeScope: MenubarRoutingScopeId | null,
  routePath: readonly string[],
): RouteLayer | null {
  const target = routeScope ?? routing.defaultScope;
  const scope = routing.scopes.find(item => item.id === target) ?? routing.scopes[0];
  if (!scope) return null;
  const crumbs: MenubarRouteNode[] = [];
  let ids = scope.nodeIds;
  for (const id of routePath) {
    if (!ids.includes(id)) break;
    const node = routing.nodes[id];
    if (!node || node.childIds.length === 0) break;
    crumbs.push(node);
    ids = node.childIds;
  }
  const nodes = ids.map(id => routing.nodes[id]).filter((node): node is MenubarRouteNode => Boolean(node));
  return { scope, crumbs, nodes };
}

export function reconcileRoutingState(
  state: RoutingUiState,
  routing: MenubarRouting | undefined,
  previousRouting: MenubarRouting | undefined,
  panelVisible: boolean,
): RoutingUiState {
  if (!routing) {
    if (state.routeScope === null && state.routePath.length === 0 && !state.routeScopeHeld) return state;
    return { routeScope: null, routePath: [], routeScopeHeld: false };
  }
  let { routeScope, routeScopeHeld } = state;
  if (
    routeScope !== null &&
    !routing.scopes.some(scope => scope.id === routeScope) &&
    !(routeScope === ALL_MODELS_SCOPE && routing.allModels)
  ) {
    routeScope = null;
  }
  if (
    panelVisible &&
    routeScope === null &&
    previousRouting &&
    !isAllModelsShown(previousRouting, null) &&
    isAllModelsShown(routing, null)
  ) {
    const onScreen = resolveRouteLayer(previousRouting, null, state.routePath)?.scope.id;
    routeScope = routing.scopes.find(scope => scope.id === onScreen)?.id ?? routing.scopes[0]?.id ?? null;
    routeScopeHeld = true;
  }
  const resolved = isAllModelsShown(routing, routeScope)
    ? []
    : (resolveRouteLayer(routing, routeScope, state.routePath)?.crumbs.map(node => node.id) ?? []);
  const pathSame = resolved.length === state.routePath.length && resolved.every((id, i) => id === state.routePath[i]);
  if (routeScope === state.routeScope && routeScopeHeld === state.routeScopeHeld && pathSame) return state;
  return { routeScope, routePath: pathSame ? state.routePath : resolved, routeScopeHeld };
}

export type AllModelsRow =
  | { kind: 'account'; id: string; cell: MenubarSourceCell; child: boolean }
  | { kind: 'pool'; id: string; group: MenubarSourceGroup; members: MenubarSourceCell[]; open: boolean }
  | { kind: 'summary'; id: string; group: MenubarSourceGroup };

export function buildAllModelsRows(
  cells: readonly MenubarSourceCell[],
  groups: readonly MenubarSourceGroup[],
  openPools: ReadonlySet<string>,
): AllModelsRow[] {
  const byId = new Map<string, MenubarSourceGroup>();
  for (const group of groups) if (!byId.has(group.id)) byId.set(group.id, group);
  const placed = new Set<string>();
  const rows: AllModelsRow[] = [];
  for (const cell of cells) {
    const groupId = cell.groupId;
    const group = groupId ? byId.get(groupId) : undefined;
    if (!groupId || !group) {
      rows.push({ kind: 'account', id: cell.id, cell, child: false });
      continue;
    }
    if (placed.has(groupId)) continue;
    placed.add(groupId);
    const members = cells.filter(item => item.groupId === groupId);
    const open = openPools.has(groupId);
    rows.push({ kind: 'pool', id: group.id, group, members, open });
    if (open) {
      for (const member of members) rows.push({ kind: 'account', id: member.id, cell: member, child: true });
    } else if (group.summary) {
      rows.push({ kind: 'summary', id: `${group.id}:summary`, group });
    } else {
      for (const member of members) {
        if (member.low) rows.push({ kind: 'account', id: member.id, cell: member, child: true });
      }
    }
  }
  return rows;
}

export function isCellDrained(cell: MenubarSourceCell): boolean {
  return cell.low === true && cell.fill === 0;
}

export function layerExpiringItems(layer: RouteLayer): MenubarExpiringItem[] {
  const parent = layer.crumbs.length > 0 ? layer.crumbs[layer.crumbs.length - 1] : null;
  return parent ? (parent.expiringItems ?? []) : (layer.scope.expiringItems ?? []);
}

function crumbLabel(scopeLabel: string, crumbs: readonly MenubarRouteNode[], index: number): string {
  const node = crumbs[index]!;
  const before = index === 0 ? scopeLabel : crumbs[index - 1]!.title;
  return node.title === before && node.subtitle ? node.subtitle : node.title;
}

interface ExpiringNotice {
  percent: number;
  badge: string;
  tooltip: string;
  onOpen?: () => void;
}

function HeaderNotices({ alert, expiring }: { alert?: MenubarQuotaAlert; expiring?: ExpiringNotice }) {
  if (!alert && !expiring) return null;
  return <div className="quota-notices">
    {alert && <span className="quota-alert-pill" data-level={alert.level} title={alert.detail} aria-label={`${alert.badge}: ${alert.detail}`}>
      <i aria-hidden="true"/><span>{alert.badge}</span>
    </span>}
    {expiring && (expiring.onOpen ? <button type="button" className="expiring-pill" title={expiring.tooltip} aria-label={expiring.tooltip} onClick={expiring.onOpen}>
      <SparePie percent={expiring.percent} size={9}/><span>{expiring.badge}</span><ChevronRight size={10} aria-hidden="true"/>
    </button> : <span className="expiring-pill" data-static="true" title={expiring.tooltip} aria-label={expiring.tooltip}>
      <SparePie percent={expiring.percent} size={9}/><span>{expiring.badge}</span>
    </span>)}
  </div>;
}

function RouteScopeSwitch({ tabs, selectedId, onSelect }: {
  tabs: readonly RouteScopeTab[]; selectedId: MenubarRoutingScopeId; onSelect: (id: MenubarRoutingScopeId) => void;
}) {
  return <nav className="quota-scope-tabs" role="tablist">
    {tabs.map(tab => <button key={tab.id} type="button" role="tab" aria-selected={tab.id === selectedId}
      onClick={() => onSelect(tab.id)}>{tab.label}</button>)}
  </nav>;
}

function ExpiringBreadcrumb({ backLabel, crumbs, expiringLabel, expiringPercent, count, onBack, onSelectCrumb }: {
  backLabel: string; crumbs: readonly string[]; expiringLabel: string; expiringPercent: number; count: number;
  onBack: () => void; onSelectCrumb: (index: number) => void;
}) {
  return <div className="quota-breadcrumb">
    <button type="button" className="icon-button quota-back" aria-label={backLabel} onClick={onBack}>
      <ChevronLeft size={15} aria-hidden="true"/>
    </button>
    {crumbs.map((title, index) => <span className="quota-crumb-part" key={`${index}:${title}`}>
      {index > 0 && <ChevronRight size={10} className="quota-crumb-sep" aria-hidden="true"/>}
      <button type="button" className="quota-crumb-btn" onClick={() => onSelectCrumb(index)}>{title}</button>
    </span>)}
    {crumbs.length > 0 && <ChevronRight size={10} className="quota-crumb-sep" aria-hidden="true"/>}
    <span className="quota-crumb-current">
      <SparePie percent={expiringPercent} size={9}/>
      <span>{expiringLabel || 'Use freely'}</span>
      {count > 1 && <b className="metric quota-crumb-spare-count">{count}</b>}
    </span>
  </div>;
}

function RouteBreadcrumb({ backLabel, layer, onBack, onPopTo }: {
  backLabel: string; layer: RouteLayer; onBack: () => void; onPopTo: (depth: number) => void;
}) {
  return <div className="quota-breadcrumb">
    <button type="button" className="icon-button quota-back" aria-label={backLabel} onClick={onBack}>
      <ChevronLeft size={15} aria-hidden="true"/>
    </button>
    <button type="button" className="quota-crumb-btn" onClick={() => onPopTo(0)}>{layer.scope.label}</button>
    {layer.crumbs.map((node, index) => {
      const isLast = index === layer.crumbs.length - 1;
      const label = crumbLabel(layer.scope.label, layer.crumbs, index);
      const pct = isLast && node.cell.value ? `${node.cell.value}${node.cell.valueUnit ?? ''}` : null;
      return <span className="quota-crumb-part" key={node.id}>
        <ChevronRight size={10} className="quota-crumb-sep" aria-hidden="true"/>
        {isLast ? <span className="quota-crumb-current">
          <span>{label}</span>
          {pct && <b className="metric quota-crumb-value">{pct}</b>}
        </span> : <button type="button" className="quota-crumb-btn" onClick={() => onPopTo(index + 1)}>{label}</button>}
      </span>;
    })}
  </div>;
}

function BranchRail({ columns }: { columns: number }) {
  if (columns <= 0) return null;
  const width = 320;
  const height = 12;
  const spacing = columns > 6 ? 4 : 8;
  const colWidth = (width - spacing * (columns - 1)) / columns;
  const centers = Array.from({ length: columns }, (_, i) => colWidth / 2 + i * (colWidth + spacing));
  const mid = width / 2;
  const railY = height * 0.45;
  const first = centers[0]!;
  const last = centers[centers.length - 1]!;
  const corner = 3;
  const parts: string[] = [`M${mid.toFixed(2)} 0L${mid.toFixed(2)} ${railY.toFixed(2)}`];
  if (last > first) {
    const left = columns > 1 ? first + corner : first;
    const right = columns > 1 ? last - corner : last;
    if (right > left) parts.push(`M${left.toFixed(2)} ${railY.toFixed(2)}L${right.toFixed(2)} ${railY.toFixed(2)}`);
  }
  for (const cx of centers) {
    const outer = columns > 1 && (cx === first || cx === last);
    if (outer) {
      const sign = cx < mid ? 1 : -1;
      parts.push(`M${(cx + sign * corner).toFixed(2)} ${railY.toFixed(2)}Q${cx.toFixed(2)} ${railY.toFixed(2)} ${cx.toFixed(2)} ${(railY + corner).toFixed(2)}L${cx.toFixed(2)} ${height}`);
    } else {
      parts.push(`M${cx.toFixed(2)} ${railY.toFixed(2)}L${cx.toFixed(2)} ${height}`);
    }
  }
  return <svg className="branch-rail" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
    <path d={parts.join('')}/>
  </svg>;
}

function SourceTubeCell({
  cell,
  index,
  locale,
  visible,
  tubeHeight,
  expandable = false,
  displayName,
  tooltip,
  tint,
  stackCount,
  onClick,
}: {
  cell: MenubarSourceCell;
  index: number;
  locale: string;
  visible: boolean;
  tubeHeight: number;
  expandable?: boolean;
  displayName?: string;
  tooltip?: string;
  tint?: string;
  stackCount?: number;
  onClick: () => void;
}) {
  const count = stackCount ?? cell.accountCount ?? 1;
  const isSpareWhen = cell.unusedAtReset || cell.whenLevel === 'warn' || cell.whenLevel === 'error';
  return <button
    type="button"
    className="source"
    data-expandable={expandable || undefined}
    style={{ animationDelay: `${index * 60}ms` }}
    aria-label={cell.accessibilityLabel}
    title={tooltip || undefined}
    onClick={onClick}
  >
    <SourceValue source={cell} locale={locale} visible={visible} delay={index * 0.06}/>
    <Tube
      fill={cell.fill ?? 0}
      cycleFill={cell.cycleFill ?? null}
      index={index}
      active={cell.active}
      visible={visible}
      height={tubeHeight}
      emphasized={false}
      level={cell.level}
      stackCount={count}
      reserve={cell.reserve}
      tint={tint}
    />
    <span className="source-brand">
      <Logo svg={cell.logoSvg}/>
      {count > 1 && <em className="source-stack-count">×{count}</em>}
    </span>
    <span className="source-name">
      <span className="source-name-text" title={displayName ?? cell.name}>{displayName ?? cell.name}</span>
      {expandable && <ChevronRight size={10} className="source-chevron" aria-hidden="true"/>}
    </span>
    <small className="source-when" data-spare={isSpareWhen || undefined} data-level={cell.whenLevel}>
      {cell.expiringPercent !== undefined && <SparePie percent={cell.expiringPercent} size={8.5}/>}
      <span title={cell.when}>{cell.when}</span>
    </small>
  </button>;
}

function ExpiringLayerView({ items, locale, visible, tubeHeight, onOpenDetail }: {
  items: readonly MenubarExpiringItem[]; locale: string; visible: boolean; tubeHeight: number;
  onOpenDetail: (sourceId: string, groupId?: string) => void;
}) {
  if (items.length <= 4) {
    return <section className="sources" data-dense={false}>
      {items.map((item, index) => {
        const caption = items.length <= 3 || item.title.length <= 14 ? item.title : item.cell.name;
        const tooltip = [item.title, item.subtitle].filter(Boolean).join(' · ');
        return <SourceTubeCell
          key={item.id}
          cell={item.cell}
          index={index}
          locale={locale}
          visible={visible}
          tubeHeight={tubeHeight}
          displayName={caption}
          tooltip={tooltip}
          tint="var(--spare)"
          stackCount={1}
          onClick={() => onOpenDetail(item.detailId, item.detailGroupId)}
        />;
      })}
    </section>;
  }
  return <section className="expiring-list">
    {items.map(item => <button
      key={item.id}
      type="button"
      className="expiring-row"
      aria-label={`${item.title}, ${item.cell.value ?? ''}${item.cell.valueUnit ?? ''}, ${item.cell.when}`}
      onClick={() => onOpenDetail(item.detailId, item.detailGroupId)}
    >
      <span className="expiring-row-icon"><Logo svg={item.cell.logoSvg}/></span>
      <span className="expiring-row-text">
        <strong>{item.title}</strong>
        {item.subtitle && <small>{item.subtitle}</small>}
      </span>
      <span className="expiring-row-metrics">
        {item.cell.value && <b className="metric">{item.cell.value}{item.cell.valueUnit ?? ''}</b>}
        <small className="expiring-row-when">
          {item.cell.expiringPercent !== undefined && <SparePie percent={item.cell.expiringPercent} size={8.5}/>}
          <span>{item.cell.when}</span>
        </small>
      </span>
      <ChevronRight size={12} className="expiring-row-chevron" aria-hidden="true"/>
    </button>)}
  </section>;
}

function QuotaBar({ fill, level, cycleFill = null, reserve = false, drained = false, visible, index }: {
  fill: number | null; level: string; cycleFill?: number | null; reserve?: boolean; drained?: boolean; visible: boolean; index: number;
}) {
  const rawId = useId();
  const hatchId = `qbar-hatch-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const fraction = Math.max(0, Math.min(1, fill ?? 0));
  const cycleFraction = typeof cycleFill === 'number' && Number.isFinite(cycleFill) ? Math.max(0, Math.min(1, cycleFill)) : 0;
  const showCycle = fill !== null && !reserve && cycleFraction > fraction + 0.01;
  const pct = fraction > 0 ? Math.max(6, fraction * 100) : 0;
  const cyclePct = showCycle ? Math.min(100, Math.max(pct + 4, cycleFraction * 100)) : 0;
  return <span className="quota-bar" data-level={level} data-drained={drained || undefined} aria-hidden="true">
    <span className="quota-bar-well">
      {reserve && <svg className="reserve-hatch" aria-hidden="true">
        <defs>
          <pattern id={hatchId} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
            <line x1="0" y1="0" x2="0" y2="4" stroke="var(--ink4)" strokeWidth="1.2"/>
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${hatchId})`}/>
      </svg>}
      {showCycle && <em className="cycle-fill" data-full={cycleFraction >= 0.985} style={{ width: `${cyclePct}%` }}/>}
      {pct > 0 && <i className="quota-bar-fill" data-visible={visible} style={{ width: `${pct}%`, transitionDelay: `${Math.min(index, 12) * 35}ms` }}/>}
    </span>
  </span>;
}

function AllModelsValue({ cell, locale, visible, index }: { cell: MenubarSourceCell; locale: string; visible: boolean; index: number }) {
  if (cell.reserve && cell.value) {
    return <span className="all-row-value" data-reserve="true">
      <b className="metric">{cell.value}</b>
      {cell.valueUnit && <small>{cell.valueUnit}</small>}
    </span>;
  }
  if (cell.value) {
    return <span className="all-row-value metric">
      <CountUp text={cell.value} locale={locale} visible={visible} delay={index * 0.04}/>
      {cell.valueUnit && <small>{cell.valueUnit}</small>}
    </span>;
  }
  return <span className="all-row-value" data-label="true">{cell.valueLabel ?? ''}</span>;
}

function PairedWindowColumns({ cell, pair, locale, visible, index }: {
  cell: MenubarSourceCell; pair: MenubarWindowPair; locale: string; visible: boolean; index: number;
}) {
  const lines = [
    { key: 'short', window: pair.short, spare: pair.short.whenLevel !== 'normal' },
    { key: 'week', window: pair.week, spare: cell.unusedAtReset || pair.week.whenLevel !== 'normal' },
  ];
  const sharedWhen = lines.every(({ window }) => !window.when) ? cell.when : '';
  return <>
    <span className="all-pair all-pair-bars">
      {lines.map(({ key, window }) => <span key={key} className="all-pair-line">
        <small className="all-pair-label">{window.label}</small>
        <QuotaBar fill={window.fill} level={window.level} cycleFill={window.cycleFill} reserve={cell.reserve && window.fill === 0}
          drained={cell.low === true && window.fill === 0} visible={visible} index={index}/>
      </span>)}
    </span>
    <span className="all-pair">
      {lines.map(({ key, window }) => <span key={key} className="all-pair-line all-row-value metric">
        <CountUp text={window.value} locale={locale} visible={visible} delay={index * 0.04}/><small>%</small>
      </span>)}
    </span>
    {sharedWhen ? <small className="all-row-when">{sharedWhen}</small> : <span className="all-pair">
      {lines.map(({ key, window, spare }) => <small key={key} className="all-pair-line all-row-when" title={window.when} data-spare={spare || undefined}>{window.when}</small>)}
    </span>}
  </>;
}

function AllModelsList({ view, visible, short, openPools, onTogglePool, onOpenDetail }: {
  view: MenubarView; visible: boolean; short: boolean; openPools: ReadonlySet<string>;
  onTogglePool: (groupId: string) => void; onOpenDetail: (sourceId: string) => void;
}) {
  const measured = view.sources.filter(source => source.fill !== null);
  const unmeasured = view.sources.filter(source => source.fill === null);
  const rows = buildAllModelsRows(measured, view.sourceGroups ?? [], openPools);
  const verdict = view.quotaVerdict;
  return <section className="all-models" data-short={short || undefined}>
    {verdict && <div className="quota-verdict" data-level={verdict.level}>
      <div className="quota-verdict-main">
        {verdict.level !== 'normal' && <i className="quota-verdict-dot" aria-hidden="true"/>}
        <span className="quota-verdict-text">{verdict.text}</span>
        {verdict.count && <small className="quota-verdict-count">{verdict.count}</small>}
      </div>
      {verdict.detail && <small className="quota-verdict-detail">{verdict.detail}</small>}
    </div>}
    <div className="all-models-rows">
      {rows.map((row, index) => {
        if (row.kind === 'account') {
          const { cell, child } = row;
          const quiet = child && !cell.low;
          const isSpareWhen = cell.unusedAtReset || cell.whenLevel === 'warn' || cell.whenLevel === 'error';
          const pair = cell.windowPair;
          if (pair) return <button key={row.id} type="button" className="all-row" data-pair data-child={child || undefined} data-quiet={quiet || undefined}
            title={cell.name} aria-label={pair.accessibilityLabel} onClick={() => onOpenDetail(cell.id)}>
            <span className="all-row-logo">{!child && <Logo svg={cell.logoSvg}/>}</span>
            <span className="all-pair-name">
              <span className="all-row-name">{cell.name}</span>
              {cell.reserve && <small className="all-pair-credits">{cell.value} {cell.valueUnit}</small>}
            </span>
            <PairedWindowColumns cell={cell} pair={pair} locale={view.locale} visible={visible} index={index}/>
          </button>;
          return <button key={row.id} type="button" className="all-row" data-child={child || undefined} data-quiet={quiet || undefined}
            title={cell.name} aria-label={cell.accessibilityLabel} onClick={() => onOpenDetail(cell.id)}>
            <span className="all-row-logo">{!child && <Logo svg={cell.logoSvg}/>}</span>
            <span className="all-row-name">{cell.name}</span>
            <QuotaBar fill={cell.fill} level={cell.level} cycleFill={cell.cycleFill} reserve={cell.reserve} drained={isCellDrained(cell)} visible={visible} index={index}/>
            <AllModelsValue cell={cell} locale={view.locale} visible={visible} index={index}/>
            <small className="all-row-when" data-spare={isSpareWhen || undefined}>{cell.when}</small>
          </button>;
        }
        if (row.kind === 'pool') {
          const { group, members, open } = row;
          const avgFill = group.fill ?? members.reduce((sum, item) => sum + (item.fill ?? 0), 0) / Math.max(1, members.length);
          return <button key={row.id} type="button" className="all-row all-pool-row" aria-expanded={open}
            aria-label={group.accessibilityLabel} onClick={() => onTogglePool(group.id)}>
            <span className="all-row-logo"><Logo svg={group.logoSvg}/></span>
            <span className="all-row-name"><span title={group.name}>{group.name}</span><small className="all-pool-count">{members.length}</small></span>
            <span className="all-pool-bars">
              {!open && (members.length > 10
                ? <QuotaBar fill={avgFill} level={group.level ?? 'normal'} cycleFill={group.cycleFill} drained={members.every(isCellDrained)} visible={visible} index={index}/>
                : members.map((member, offset) => <QuotaBar key={member.id} fill={member.fill} level={member.level} cycleFill={member.cycleFill} reserve={member.reserve} drained={isCellDrained(member)} visible={visible} index={index + offset}/>))}
            </span>
            <span className="all-row-when all-pool-chevron" aria-hidden="true">
              {open ? <ChevronDown size={12}/> : <ChevronRight size={12}/>}
            </span>
          </button>;
        }
        const summary = row.group.summary!;
        return <button key={row.id} type="button" className="all-row all-summary-row" data-level={summary.level}
          onClick={() => onTogglePool(row.group.id)}>
          <span className="all-row-logo"><i className="all-summary-dot" aria-hidden="true"/></span>
          <span className="all-row-name" title={summary.text}>{summary.text}</span>
          <small className="all-row-when" title={summary.when}>{summary.when}</small>
        </button>;
      })}
      {unmeasured.map(cell => {
        const status = [cell.valueLabel, cell.when].filter(part => part && part !== '—').join(' · ');
        return <button key={cell.id} type="button" className="all-row all-reason-row" aria-label={cell.accessibilityLabel} onClick={() => onOpenDetail(cell.id)}>
          <span className="all-row-logo"><Logo svg={cell.logoSvg}/></span>
          <span className="all-row-name" title={cell.name}>{cell.name}</span>
          <small className="all-reason-status" title={status}>{status}</small>
          <ChevronRight size={12} className="all-reason-chevron" aria-hidden="true"/>
        </button>;
      })}
    </div>
  </section>;
}

function UnmeasuredRow({ cell, opens, onClick }: { cell: MenubarSourceCell; opens: boolean; onClick: () => void }) {
  return <button type="button" className="unmeasured" disabled={!opens} aria-label={cell.accessibilityLabel} onClick={onClick}>
    <Logo svg={cell.logoSvg}/>
    <span>{cell.name}</span>
    <small>{cell.valueLabel ?? cell.when}</small>
    {opens && <ChevronRight size={14} aria-hidden="true"/>}
  </button>;
}

export function QuotaSection({
  view,
  visible,
  short,
  tubeHeight,
  routeScope,
  routePath,
  showingExpiring,
  openPools,
  onSelectScope,
  onOpenNode,
  onPopRoute,
  onPopTo,
  onOpenExpiring,
  onCloseExpiring,
  onTogglePool,
  onOpenDetail,
}: {
  view: MenubarView;
  visible: boolean;
  short: boolean;
  tubeHeight: number;
  routeScope: MenubarRoutingScopeId | null;
  routePath: readonly string[];
  showingExpiring: boolean;
  openPools: ReadonlySet<string>;
  onSelectScope: (id: MenubarRoutingScopeId) => void;
  onOpenNode: (node: MenubarRouteNode) => void;
  onPopRoute: () => void;
  onPopTo: (depth: number) => void;
  onOpenExpiring: () => void;
  onCloseExpiring: () => void;
  onTogglePool: (groupId: string) => void;
  onOpenDetail: (sourceId: string, groupId?: string) => void;
}) {
  const s = view.strings;
  const routing = view.routing;
  const layer = routing ? resolveRouteLayer(routing, routeScope, routePath) : null;

  if (routing && layer) {
    const tabs = scopeTabs(routing);
    const allModels = isAllModelsShown(routing, routeScope);
    const parent = layer.crumbs.length > 0 ? layer.crumbs[layer.crumbs.length - 1] : null;
    const activeExpiring = allModels ? (view.expiringItems ?? []) : layerExpiringItems(layer);
    const expiringOpen = showingExpiring && activeExpiring.length > 0;

    let header: ReactNode;
    if (allModels) {
      const label = routing.allModels?.label ?? '';
      if (expiringOpen) {
        header = <ExpiringBreadcrumb
          backLabel={s.back ?? ''}
          crumbs={[label]}
          expiringLabel={view.expiringLabel ?? ''}
          expiringPercent={view.headlineExpiringPercent ?? activeExpiring[0]?.cell.expiringPercent ?? 0}
          count={activeExpiring.length}
          onBack={onCloseExpiring}
          onSelectCrumb={() => onCloseExpiring()}
        />;
      } else {
        const expiring: ExpiringNotice | undefined =
          view.headlineExpiringPercent !== undefined && view.headlineExpiringBadge
            ? {
                percent: view.headlineExpiringPercent,
                badge: view.headlineExpiringBadge,
                tooltip: view.headlineExpiringDetail ?? view.headlineExpiringBadge,
                onOpen: activeExpiring.length > 0 ? onOpenExpiring : undefined,
              }
            : undefined;
        header = <div className="quota-header-row">
          <RouteScopeSwitch tabs={tabs} selectedId={ALL_MODELS_SCOPE} onSelect={onSelectScope}/>
          <HeaderNotices expiring={expiring}/>
        </div>;
      }
    } else if (expiringOpen) {
      const crumbTitles = [
        layer.scope.label,
        ...layer.crumbs.map((_, idx) => crumbLabel(layer.scope.label, layer.crumbs, idx)),
      ];
      header = <ExpiringBreadcrumb
        backLabel={s.back ?? ''}
        crumbs={crumbTitles}
        expiringLabel={view.expiringLabel ?? ''}
        expiringPercent={(parent?.headlineExpiringPercent ?? layer.scope.headlineExpiringPercent) ?? activeExpiring[0]?.cell.expiringPercent ?? 0}
        count={activeExpiring.length}
        onBack={onCloseExpiring}
        onSelectCrumb={index => {
          if (index === crumbTitles.length - 1) onCloseExpiring();
          else onPopTo(index);
        }}
      />;
    } else {
      const expPercent = parent ? parent.headlineExpiringPercent : layer.scope.headlineExpiringPercent;
      const expBadge = parent ? parent.headlineExpiringBadge : layer.scope.headlineExpiringBadge;
      const expTooltip = (parent ? parent.headlineSecondary : layer.scope.headlineSecondary) ?? expBadge ?? '';
      const alert = parent ? parent.quotaAlert : layer.scope.quotaAlert;
      const expiring: ExpiringNotice | undefined =
        expPercent !== undefined && expBadge
          ? {
              percent: expPercent,
              badge: expBadge,
              tooltip: expTooltip,
              onOpen: activeExpiring.length > 0 ? onOpenExpiring : undefined,
            }
          : undefined;
      header = <div className="quota-header-row">
        {layer.crumbs.length > 0 ? <RouteBreadcrumb backLabel={s.back ?? ''} layer={layer} onBack={onPopRoute} onPopTo={onPopTo}/>
          : tabs.length > 1 ? <RouteScopeSwitch tabs={tabs} selectedId={layer.scope.id} onSelect={onSelectScope}/>
          : <span className="quota-header-title">{layer.scope.label}</span>}
        <HeaderNotices alert={alert} expiring={expiring}/>
      </div>;
    }

    const measured = layer.nodes.filter(node => node.cell.fill !== null);
    const unmeasured = layer.nodes.filter(node => node.cell.fill === null);

    return <div className="quota-section" data-short={short || undefined}>
      <div className="quota-bar-header">{header}</div>
      {expiringOpen ? <ExpiringLayerView items={activeExpiring} locale={view.locale} visible={visible} tubeHeight={tubeHeight} onOpenDetail={onOpenDetail}/>
        : allModels ? <AllModelsList view={view} visible={visible} short={short} openPools={openPools} onTogglePool={onTogglePool} onOpenDetail={id => onOpenDetail(id)}/>
        : <>
          {parent && measured.length > 0 && <div className="branch-rail-wrap"><BranchRail columns={measured.length}/></div>}
          {measured.length > 0 && <section className="sources" data-dense={measured.length > 6} data-drilled={parent !== null || undefined}>
            {measured.map((node, index) => <SourceTubeCell
              key={node.id}
              cell={node.cell}
              index={index}
              locale={view.locale}
              visible={visible}
              tubeHeight={tubeHeight}
              expandable={node.childIds.length > 0}
              tooltip={node.childIds.length > 0 ? text(view, 'routingOpenLayer', { name: node.title }) : undefined}
              onClick={() => onOpenNode(node)}
            />)}
          </section>}
          {unmeasured.map(node => <UnmeasuredRow
            key={node.id}
            cell={node.cell}
            opens={node.childIds.length > 0 || Boolean(node.detailId)}
            onClick={() => onOpenNode(node)}
          />)}
        </>}
    </div>;
  }

  const headerTitle = view.providersLabel ?? '';
  const flatExpiring = view.expiringItems ?? [];
  const showFlatExpiring = showingExpiring && flatExpiring.length > 0;
  const hasFlatHeader = Boolean(headerTitle) || Boolean(view.quotaAlert) || (view.headlineExpiringPercent !== undefined && Boolean(view.headlineExpiringBadge));
  const measured = view.sources.filter(source => source.fill !== null);
  const unmeasured = view.sources.filter(source => source.fill === null);
  const flatExpiringNotice: ExpiringNotice | undefined =
    view.headlineExpiringPercent !== undefined && view.headlineExpiringBadge
      ? {
          percent: view.headlineExpiringPercent,
          badge: view.headlineExpiringBadge,
          tooltip: view.headlineExpiringDetail ?? view.headlineSecondary ?? view.headlineExpiringBadge,
          onOpen: flatExpiring.length > 0 ? onOpenExpiring : undefined,
        }
      : undefined;

  return <div className="quota-section" data-short={short || undefined}>
    {hasFlatHeader ? <div className="quota-bar-header">
      {showFlatExpiring ? <ExpiringBreadcrumb
        backLabel={s.back ?? ''}
        crumbs={headerTitle ? [headerTitle] : []}
        expiringLabel={view.expiringLabel ?? ''}
        expiringPercent={view.headlineExpiringPercent ?? flatExpiring[0]?.cell.expiringPercent ?? 0}
        count={flatExpiring.length}
        onBack={onCloseExpiring}
        onSelectCrumb={() => onCloseExpiring()}
      /> : <div className="quota-header-row">
        <span className="quota-header-title">{headerTitle}</span>
        <HeaderNotices alert={view.quotaAlert} expiring={flatExpiringNotice}/>
      </div>}
    </div> : <div className="headline">
      <h1>{view.headlinePrimary}</h1>
      <p className="secondary" data-alert={view.headlineAlert}>{view.headlineSecondary}</p>
    </div>}
    {showFlatExpiring ? <ExpiringLayerView items={flatExpiring} locale={view.locale} visible={visible} tubeHeight={tubeHeight} onOpenDetail={onOpenDetail}/> : <>
      {measured.length > 0 && <section className="sources" data-dense={measured.length > 6}>
        {measured.map((source, index) => <SourceTubeCell
          key={source.id}
          cell={source}
          index={index}
          locale={view.locale}
          visible={visible}
          tubeHeight={tubeHeight}
          onClick={() => onOpenDetail(source.id)}
        />)}
      </section>}
      {unmeasured.map(source => <UnmeasuredRow key={source.id} cell={source} opens={Boolean(view.details[source.id])} onClick={() => onOpenDetail(source.id)}/>)}
      {measured.length === 0 && unmeasured.length === 0 && hasFlatHeader && <div className="quota-empty-copy">
        <p className="quota-empty-primary">{view.headlinePrimary}</p>
        {view.headlineSecondary && <small>{view.headlineSecondary}</small>}
      </div>}
    </>}
  </div>;
}
