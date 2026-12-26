import { useRoutingPrivacy } from './routingPrivacy';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Minus, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { ProviderMark } from '@/components/new-chat/ModelSelector';
import { QuotaHoverCard } from '@/components/status/QuotaHoverCard';
import { Collapse } from '@/components/ui/collapse';
import { SettingsBlock, SettingsCard, SettingsSection } from '@/components/ui/settings-rows';
import { Tooltip } from '@/components/ui/tooltip';
import { modelGroupWhyText } from '@/features/model-groups/modelGroupsClient';
import { useModelGroupsTarget } from '@/features/model-groups/modelGroupsTarget';
import type { CreditsBackup } from '@/features/model-groups/creditsBackup';
import { QUOTA_TEXT_COLOR_CLASSES } from '@/components/status/QuotaBar';
import { remainingPercentLabel, remainingQuotaLevel } from '@/lib/quotaHeadline';
import { SourceQuotaBalance } from './ModelGroupRowControls';
import { isQuotaResetReason } from '@/features/model-groups/sourceAvailability';
import {
  type ShareQuotaView,
} from '@/features/model-groups/providerAccountPools';
import {
  buildRelationGraph,
  createRelationGraphTraversal,
  decisionCandidate,
  mapEdgeKey,
  nodeId,
  reachableCredits,
  useRelationGraphData,
  type CandidateNames,
  type LiveSourceQuota,
  type RelationGraphInput,
  type MapEdge,
  type MapNode,
  type NodeKind,
  type ProviderRouteView,
  type StandaloneProvider,
} from '@/features/model-groups/relationGraph';
import { useModelGroupMapFolds } from '@/lib/modelGroupMapFolds';
import { Button } from '@/components/ui/button';
import { createLogger } from '@/lib/logger';
import { cn } from '@/lib/utils';

import { modelGroupHarnessLabel } from '../../../shared/modelGroupRouteNoteText';
import type { ModelGroupDecision } from '../../../shared/modelGroupDecisions';
import { ProviderOpenerContext, type ProviderOpener } from './ProviderLink';
import { useStandaloneSharedPluginEngines } from './ModelGroupsAutoRoutes';
import { pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import {
  type ProviderGroupConfig,
} from '../../../shared/providerGroup';
import { type SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import {
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupTraceQuota,
} from '../../../shared/modelGroups';
import { useProvidersPageApi } from './providersPageApi';

const log = createLogger('ModelGroupsOverview');
const NO_DECISIONS: readonly ModelGroupDecision[] = [];
const RECENT_ROWS = 10;

interface Point { l: number; r: number; y: number }

interface TipPlace { side: 'top' | 'bottom' | 'left' | 'right'; align: 'start' | 'center' | 'end' }
const TIP_GAP = 8;
const TIP_EDGE = 12;
const TIP_ROWS_FROM = 3;
const MAX_TIMEOUT_MS = 2_147_483_647;
function tipPlace(trigger: HTMLElement, content: HTMLElement, kind: NodeKind): TipPlace {
  const box = trigger.getBoundingClientRect();
  const width = content.offsetWidth;
  const height = content.offsetHeight;
  const sides = ([
    ['bottom', window.innerHeight - box.bottom - TIP_GAP - TIP_EDGE, box.bottom + TIP_GAP],
    ['top', box.top - TIP_GAP - TIP_EDGE, box.top - TIP_GAP - height],
  ] as const).filter(([, room]) => height <= room);
  if (sides.length === 0) return { side: kind === 'account' ? 'left' : 'right', align: 'center' };
  const related = [...(trigger.closest('[data-testid="model-groups-map"]')?.querySelectorAll<HTMLElement>('[data-model-group-related]') ?? [])]
    .filter((element) => element !== trigger)
    .map((element) => element.getBoundingClientRect());
  const leftAt: Record<TipPlace['align'], number> = { start: box.left, center: box.left + (box.width - width) / 2, end: box.right - width };
  const order: TipPlace['align'][] = kind === 'route' ? ['end', 'center', 'start'] : kind === 'account' ? ['start', 'center', 'end'] : ['center', 'start', 'end'];
  let best: TipPlace = { side: sides[0]![0], align: order[0]! };
  let least = Infinity;
  for (const [side, , top] of sides) {
    for (const align of order) {
      const left = Math.min(Math.max(leftAt[align], TIP_EDGE), Math.max(TIP_EDGE, window.innerWidth - TIP_EDGE - width));
      const covered = related.reduce((sum, rect) => sum
        + Math.max(0, Math.min(rect.right, left + width) - Math.max(rect.left, left))
        * Math.max(0, Math.min(rect.bottom, top + height) - Math.max(rect.top, top)), 0);
      if (covered < least) { best = { side, align }; least = covered; }
    }
  }
  return best;
}

function creditsAccountNodeId(
  source: { providerId: string; accountId?: string },
  pools: ReadonlyMap<string, SubscriptionPoolView>,
): string | null {
  const accounts = pools.get(source.providerId)?.accounts;
  const accountId = source.accountId ?? (accounts?.length === 1 ? accounts[0].id : undefined);
  return accountId ? nodeId('account', `${source.providerId}\u0000${accountId}`) : null;
}

function unapprovedCreditsAccounts(
  routes: readonly ModelGroupRoute[],
  providerGroups: Readonly<Record<string, ProviderGroupConfig>>,
  pools: ReadonlyMap<string, SubscriptionPoolView>,
) {
  const explicitAccounts = new Map<string, string>();
  const accountsWithOptIn = new Set<string>();
  const pooledProviders = new Set<string>();
  for (const route of routes) {
    for (const candidate of route.candidates) {
      if (candidate.off || candidate.agentDeviceId || candidate.agentKind !== 'codex') continue;
      const group = providerGroups[candidate.providerId];
      const account = creditsAccountNodeId(candidate, pools);
      if (!account || candidate.merged || candidate.via || group) {
        pooledProviders.add(candidate.providerId);
        for (const member of group?.members ?? []) {
          if (!member.paused && member.kind === 'local') pooledProviders.add(member.providerId);
        }
        continue;
      }
      explicitAccounts.set(account, candidate.providerId);
      if (candidate.allowCredits === true) accountsWithOptIn.add(account);
    }
  }
  return new Set([...explicitAccounts].flatMap(([id, provider]) =>
    accountsWithOptIn.has(id) || pooledProviders.has(provider) ? [] : [id]));
}

function MapNodeButton({ node, left, exhausted, credits, creditsIsolated, creditsUnapproved, creditsManagedByPool, active, off, reason, enterDelayMs, nowMs, onHover, register, providers, paygLabel, fold, onToggleFold }: {
  node: MapNode;
  credits?: CreditsBackup | null;
  creditsIsolated: boolean;
  creditsUnapproved: boolean;
  creditsManagedByPool: boolean;
  fold?: { collapsed: boolean; count: number };
  onToggleFold(id: string): void;
  left: number | null | undefined;
  exhausted?: boolean;
  paygLabel: string;
  active: boolean;
  off: boolean;
  reason?: string;
  enterDelayMs: number;
  nowMs: number;
  onHover(id: string | null): void;
  register(id: string, element: HTMLElement | null): void;
  providers: CandidateNames;
}) {
  const { t } = useTranslation();
  const names = node.candidate ? providers(node.candidate) : null;
  const remoteCredits = node.remoteCredits;
  const backup = creditsIsolated ? null
    : remoteCredits ?? node.subscriptionQuota?.credits ?? node.credits ?? (left != null && left <= 0 ? credits : null);
  const showCredits = !!backup && node.kind !== 'route';
  const creditsDisabled = showCredits && !remoteCredits && creditsUnapproved && !creditsManagedByPool && !off;
  const creditsHint = creditsDisabled ? t('modelGroups.overview.balance.creditsDisabledHint')
    : showCredits && !remoteCredits && creditsManagedByPool && !off ? t('modelGroups.settings.poolCreditsNote') : undefined;
  const sourceBalance = node.kind !== 'route' && (!!node.subscriptionQuota || showCredits);
  const balanceClassName = 'shrink-0 text-12 font-normal tabular-nums leading-[1.33]';
  const cell = useRef<HTMLElement | null>(null);
  const [tip, setTip] = useState<TipPlace>({ side: 'bottom', align: 'center' });
  const kind = node.kind;
  const placeTip = useCallback((content: HTMLElement | null) => {
    if (content && cell.current) setTip(tipPlace(cell.current, content, kind));
  }, [kind]);
  const icon = node.icon ?? (node.kind === 'route' && !node.candidate
    ? <Sparkles size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
    : node.candidate?.agentKind === 'acp' && !names?.provider
      ? <PluginEngineIcon size={14} iconDataUrl={names?.pluginEngine?.iconDataUrl} className="text-[var(--text-primary)]" />
      : node.candidate
        ? <ProviderMark providerId={names?.provider?.id ?? node.candidate.providerId} name={names?.provider?.name} routing={names?.provider?.routing}
            logoKind={names?.provider?.logoKind} customIcon={names?.provider?.customIcon}
            colorClass="text-[var(--text-primary)]" withMargin={false} dense />
        : null);
  const full = node.detail ? `${node.name} · ${node.detail}` : node.name;
  const actionLabel = node.openLabel ?? full;
  const status = off ? reason ?? t('modelGroups.why.off') : undefined;
  const resetReason = left === 0 && isQuotaResetReason(status, t) ? status : undefined;
  const stackedBalance = showCredits || !!resetReason;
  const button = (
    <button
      ref={(element) => { cell.current = element; register(node.id, element); }}
      type="button"
      data-model-group-node={node.id}
      data-model-group-related={active ? '' : undefined}
      data-settings-search-action="Opens the route or account allocation behind a map node, or highlights the paths reaching it; changes no setting"
      title={node.usageCard ? undefined : [full, status, creditsHint].filter(Boolean).join(' · ')}
      aria-label={[actionLabel, status].filter(Boolean).join(' · ')}
      onClick={node.open}
      onMouseEnter={() => onHover(node.id)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(node.id)}
      onBlur={() => onHover(null)}
      style={{ animationDelay: `${enterDelayMs}ms`, animationFillMode: 'both' }}
      className={cn(
        'animate-fade-in motion-reduce:animate-none',
        'peer relative z-[1] flex min-h-9 w-full min-w-0 items-center gap-2 rounded-lg border bg-[var(--settings-theme-card-bg)] px-2.5 text-left text-13 font-medium leading-[1.38] text-[var(--text-primary)] outline-none',
        node.detail || stackedBalance ? 'py-1' : 'h-9',
        'transition-[border-color,background-color] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
        'hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
        active ? 'border-[var(--text-secondary)]' : 'border-[var(--settings-theme-card-border)]',
        off && '[&>*]:opacity-60',
        !node.open && 'cursor-default',
      )}
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn('flex min-w-0', stackedBalance ? 'flex-col items-start' : 'items-center gap-2')}>
          <span className={cn('min-w-0 truncate', stackedBalance ? 'max-w-full' : 'flex-1')}>{node.name}</span>
          {sourceBalance || resetReason ? (
            <span data-model-group-node-left data-model-group-node-credits={showCredits ? '' : undefined}
              className={cn(balanceClassName, stackedBalance && 'max-w-full whitespace-normal [overflow-wrap:anywhere]')}>
              {resetReason && <><span className="text-[var(--text-secondary)]">{resetReason}</span>{showCredits && ' · '}</>}
              {(!resetReason || showCredits) && <SourceQuotaBalance left={resetReason ? null : left ?? null} credits={backup ?? null} creditsDisabled={creditsDisabled}
                usingCredits={showCredits && (exhausted ?? left === 0) && !off && !reason && !creditsDisabled} />}
            </span>
          ) : left != null ? (
            <span data-model-group-node-left className={cn(balanceClassName,
              QUOTA_TEXT_COLOR_CLASSES[credits && left <= 0 ? 'warn' : remainingQuotaLevel(left)] ?? 'text-[var(--text-tertiary)]')}>{remainingPercentLabel(left)}%</span>
          ) : node.payg && (
            <span data-model-group-node-payg className="shrink-0 text-12 font-normal leading-[1.33] text-[var(--text-tertiary)]">{paygLabel}</span>
          )}
        </span>
        {node.detail && <span data-model-group-node-detail className="truncate text-12 font-normal leading-[1.33] text-[var(--text-tertiary)]">{node.detail}</span>}
      </span>
    </button>
  );
  const foldLabel = fold ? t(fold.collapsed ? 'modelGroups.overview.fold.expand' : 'modelGroups.overview.fold.collapse', { name: node.name, count: fold.count }) : '';
  const foldButton = fold && (
    <button
      type="button"
      data-model-group-fold={fold.collapsed ? 'collapsed' : 'expanded'}
      data-settings-search-action="Collapses or expands what is behind one cell of the routing map; changes no setting"
      aria-expanded={!fold.collapsed}
      aria-label={foldLabel}
      title={foldLabel}
      onClick={() => onToggleFold(node.id)}
      onMouseEnter={() => onHover(node.id)}
      onMouseLeave={() => onHover(null)}
      className={cn(
        'absolute right-0 top-1/2 z-[2] flex h-5 min-w-5 -translate-y-1/2 translate-x-[calc(100%-4px)] items-center justify-center rounded-full border px-1',
        'border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] text-11 font-medium tabular-nums leading-none text-[var(--text-secondary)] outline-none',
        'transition-[opacity,background-color,color] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
        'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
        !fold.collapsed && [
          'opacity-0 group-hover/cell:opacity-50 peer-focus-visible:opacity-50',
          'group-hover/cell:hover:opacity-100 group-hover/cell:focus-visible:opacity-100',
        ],
      )}
    >
      {fold.collapsed ? `+${fold.count}` : <Minus size={10} aria-hidden />}
    </button>
  );
  if (!node.usageCard) return <div className="group/cell relative w-full">{button}{foldButton}</div>;
  return (
    <div className="group/cell relative w-full">
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{button}</Tooltip.Trigger>
      <Tooltip.Content
        ref={placeTip}
        data-smart-routing-quota-tooltip
        side={tip.side}
        align={tip.align}
        sideOffset={TIP_GAP}
        collisionPadding={TIP_EDGE}
        className="pointer-events-none max-w-none break-normal border-0 bg-transparent p-0 text-inherit shadow-none"
      >
        {status && <div className="rounded-lg bg-[var(--surface-elevated)] px-3 py-1 text-13 text-[var(--text-primary)]">{status}</div>}
        {node.usageCard.windows.length >= TIP_ROWS_FROM ? (
          <div
            data-model-group-tip-rows
            className="w-max min-w-[300px] max-w-[min(460px,calc(100vw-24px))] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] pt-1.5"
            style={{ boxShadow: 'var(--shadow-menu)' }}
          >
            <QuotaHoverCard variant="embedded" account={node.usageCard} pool={node.poolSummary} detailNote={creditsHint} nowMs={nowMs} />
          </div>
        ) : (
          <QuotaHoverCard account={node.usageCard} pool={node.poolSummary} detailNote={creditsHint} nowMs={nowMs} />
        )}
      </Tooltip.Content>
    </Tooltip.Root>
    {foldButton}
    </div>
  );
}

function RelationMap({ creditsUnapproved, availability, userRoutes, providerRoutes, standalone, pools, remotePools, remoteGroupQuotaMembers, shareQuota, providerGroups, providerName, providerIcon, payAsYouGo, decisions, liveQuota, liveNames, onOpenRoute, onOpenSourceRoute, providerOpener, namesOf }: {
  creditsUnapproved: ReadonlySet<string>;
  availability?: RelationGraphInput['availability'];
  userRoutes: readonly ModelGroupRoute[];
  providerRoutes: readonly ProviderRouteView[];
  standalone: readonly StandaloneProvider[];
  pools: ReadonlyMap<string, SubscriptionPoolView>;
  remotePools: ReadonlyMap<string, SubscriptionPoolView>;
  remoteGroupQuotaMembers: RelationGraphInput['remoteGroupQuotaMembers'];
  shareQuota: ReadonlyMap<string, ShareQuotaView>;
  providerGroups: Readonly<Record<string, ProviderGroupConfig>>;
  providerName(id: string): string | null;
  providerIcon(id: string, iconDataUrl?: string): ReactNode;
  payAsYouGo: RelationGraphInput['payAsYouGo'];
  decisions: readonly ModelGroupDecision[];
  liveQuota: ReadonlyMap<string, ModelGroupTraceQuota | null>;
  liveNames: ReadonlyMap<string, string>;
  onOpenRoute(id: string): void;
  onOpenSourceRoute?(id: string): void;
  providerOpener: ProviderOpener | null;
  namesOf: CandidateNames;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;

  const [quotaResetRevision, setQuotaResetRevision] = useState(0);
  const { groups: allGroups, accounts: allAccounts, edges: allEdges, nowMs, nextQuotaResetAtMs } = useMemo(() => buildRelationGraph({
    userRoutes, providerRoutes, standalone, pools, remotePools, remoteGroupQuotaMembers, shareQuota, providerGroups, providerName, providerIcon, payAsYouGo,
    availability, decisions, liveQuota, liveNames, namesOf, onOpenRoute, onOpenSourceRoute, providerOpener, t, locale,
  }), [availability, userRoutes, providerRoutes, standalone, pools, remotePools, remoteGroupQuotaMembers, shareQuota, providerGroups, providerName, providerIcon, payAsYouGo, decisions, liveQuota, liveNames, namesOf, onOpenRoute, onOpenSourceRoute, providerOpener, t, locale, quotaResetRevision]);

  useEffect(() => {
    if (nextQuotaResetAtMs === null) return;
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, nextQuotaResetAtMs - Date.now()));
    const timer = window.setTimeout(() => setQuotaResetRevision((previous) => previous + 1), delay);
    return () => window.clearTimeout(timer);
  }, [nextQuotaResetAtMs, quotaResetRevision]);

  const privacy = useRoutingPrivacy();
  const displayNode = (node: MapNode): MapNode => {
    if (!privacy) return node;
    const candidate = node.candidate;
    const separate = node.kind === 'route' && node.provider
      ? standalone.find(item => node.id === nodeId('route', ['standalone', item.agentDeviceId, item.providerId].filter(Boolean).join('\0')))
      : undefined;
    const route = node.kind === 'route' && !node.provider;
    const name = node.kind === 'account' ? privacy.account(node.accountAliasKey ?? node.id.slice('account:'.length))
      : separate ? privacy.source(separate)
      : route ? privacy.route(node.id.slice('route:'.length))
      : candidate ? [
        !node.provider && privacy.model(node.referenceModelName ?? namesOf(candidate).modelName),
        node.merged ? privacy.route(node.merged.id) : privacy.source(candidate),
      ].filter(Boolean).join(' · ')
      : privacy.account(node.id);
    return {
      ...node, name, detail: route ? node.detail : undefined, usageCard: null,
      openLabel: node.open ? t('modelGroups.overview.openRoute', { name }) : undefined,
      icon: node.kind === 'route' ? <Sparkles size={14} aria-hidden /> : false,
    };
  };

  const folds = useModelGroupMapFolds();
  const { groups, accounts, edges, enabledNodes, reasons, creditsAt, poolCreditAccounts, localAccountCreditsUnapproved, foldOf, foldableRoutes } = useMemo(() => {
    const everyNode = [...allGroups.flatMap((group) => [...group.routes, ...group.sources]), ...allAccounts];
    const kindOf = new Map(everyNode.map((node) => [node.id, node.kind]));
    const next = new Map<string, MapEdge[]>();
    for (const edge of allEdges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge]);
    const enabledNodes = new Set<string>();
    const poolCreditAccounts = new Set<string>();
    const visitEnabled = (id: string) => {
      if (enabledNodes.has(id)) return;
      enabledNodes.add(id);
      for (const edge of next.get(id) ?? []) {
        if (!edge.off && !edge.unavailable) {
          if (edge.creditsManagedByPool) poolCreditAccounts.add(edge.to);
          visitEnabled(edge.to);
        }
      }
    };
    for (const group of allGroups) for (const route of group.routes) visitEnabled(route.id);
    const nodesById = new Map(everyNode.map((node) => [node.id, node]));
    const localAccountCreditsUnapproved = new Map<string, boolean>();
    for (const edge of allEdges) {
      if (edge.displayOnly !== 'localAccount' || edge.off || edge.unavailable || !enabledNodes.has(edge.from)) continue;
      const candidate = nodesById.get(edge.from)?.candidate;
      const accountId = candidate && creditsAccountNodeId(candidate, pools);
      if (accountId) localAccountCreditsUnapproved.set(edge.to,
        (localAccountCreditsUnapproved.get(edge.to) ?? true) && creditsUnapproved.has(accountId));
    }
    const creditsReach = reachableCredits(allEdges, nodesById);
    const creditsAt = (id: string): CreditsBackup | null => (enabledNodes.has(id) ? creditsReach(id) : null);
    const behind = (id: string, seen = new Set<string>()): Set<string> => {
      for (const edge of next.get(id) ?? []) {
        if (edge.back) continue;
        if (kindOf.get(edge.to) === 'via') behind(edge.to, seen);
        else seen.add(edge.to);
      }
      return seen;
    };
    const shown = new Set<string>();
    const walk = (id: string) => {
      if (shown.has(id)) return;
      shown.add(id);
      if (folds.collapsed.has(id)) return;
      for (const edge of next.get(id) ?? []) walk(edge.to);
    };
    for (const group of allGroups) for (const route of group.routes) walk(route.id);
    const reasons = new Map<string, string>();
    const propagate = (id: string, reason: string) => {
      if (enabledNodes.has(id) || reasons.has(id)) return;
      reasons.set(id, reason);
      for (const edge of next.get(id) ?? []) if (!edge.off || edge.unavailable) propagate(edge.to, edge.unavailable ?? reason);
    };
    for (const edge of allEdges) if (edge.unavailable && enabledNodes.has(edge.from)) propagate(edge.to, edge.unavailable);
    const keep = (node: MapNode) => shown.has(node.id);
    const shownEdges = allEdges.filter((edge) => shown.has(edge.from) && shown.has(edge.to) && !folds.collapsed.has(edge.from));
    const foldOf = new Map<string, { collapsed: boolean; count: number }>();
    for (const node of everyNode) {
      if (node.kind === 'via' || node.kind === 'account') continue;
      const count = behind(node.id).size;
      if (count > 0) foldOf.set(node.id, { collapsed: folds.collapsed.has(node.id), count });
    }
    return {
      groups: allGroups.map((group) => ({ ...group, sources: group.sources.filter(keep), sourcesEmpty: group.sources.length === 0 })),
      accounts: allAccounts.filter(keep),
      edges: shownEdges,
      enabledNodes, reasons, creditsAt, poolCreditAccounts, localAccountCreditsUnapproved,
      foldOf,
      foldableRoutes: allGroups.flatMap((group) => group.routes).filter((route) => foldOf.has(route.id)).map((route) => route.id),
    };
  }, [allGroups, allAccounts, allEdges, folds.collapsed, creditsUnapproved, pools]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef(new Map<string, HTMLElement>());
  const register = useCallback((id: string, element: HTMLElement | null) => {
    if (element) nodeRefs.current.set(id, element);
    else nodeRefs.current.delete(id);
  }, []);
  const [points, setPoints] = useState<Map<string, Point>>(() => new Map());
  const [hovered, setHovered] = useState<string | null>(null);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const box = container.getBoundingClientRect();
    const next = new Map<string, Point>();
    for (const [id, element] of nodeRefs.current) {
      const rect = element.getBoundingClientRect();
      next.set(id, { l: rect.left - box.left, r: rect.right - box.left, y: rect.top - box.top + rect.height / 2 });
    }
    setPoints(next);
  }, []);

  useLayoutEffect(() => {
    measure();
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(container);
    return () => observer.disconnect();
  }, [measure, groups, accounts]);

  const anyFolded = [...foldOf.values()].some((item) => item.collapsed);
  const withAccounts = accounts.length > 0;
  const traversal = useMemo(() => {
    const nodes = new Map<string, MapNode>();
    for (const node of [...groups.flatMap((group) => [...group.routes, ...group.sources]), ...accounts]) nodes.set(node.id, node);
    return createRelationGraphTraversal(edges, nodes);
  }, [edges, groups, accounts]);
  const related = useMemo(() => (hovered ? traversal.related(hovered) : null), [hovered, traversal]);
  const scoped = useMemo(() => (hovered ? traversal.accountBalance(hovered) : null), [hovered, traversal]);
  const groupAccounts = new Set<string>();
  const otherAccounts = new Set<string>();
  if (related) for (const edge of edges) {
    if (!related.edges.has(mapEdgeKey(edge)) || !edge.to.startsWith('account:')) continue;
    (edge.displayOnly === 'remoteGroup' ? groupAccounts : otherAccounts).add(edge.to);
  }
  const edgeEnabled = (edge: MapEdge) => !edge.off && !edge.unavailable && enabledNodes.has(edge.from);
  const paths = edges
    .map((edge) => {
      const a = points.get(edge.back ? edge.to : edge.from);
      const b = points.get(edge.back ? edge.from : edge.to);
      if (!a || !b) return null;
      const dx = (b.l - a.r) / 2;
      const key = mapEdgeKey(edge);
      const on = !!related && related.edges.has(key);
      if (edge.back && !on) return null;
      return {
        key,
        d: `M${a.r} ${a.y} C${a.r + dx} ${a.y}, ${b.l - dx} ${b.y}, ${b.l} ${b.y}`,
        on,
        off: !edgeEnabled(edge),
      };
    })
    .filter((item): item is NonNullable<typeof item> => !!item);
  for (const node of groups.flatMap((group) => group.sources)) {
    const at = node.kind === 'via' ? points.get(node.id) : undefined;
    if (!at) continue;
    paths.push({
      key: `${node.id}:through`, d: `M${at.l} ${at.y} L${at.r} ${at.y}`,
      on: !!related && related.nodes.has(node.id),
      off: !edges.some((edge) => edge.from === node.id && edgeEnabled(edge)),
    });
  }
  paths
    .sort((x, y) => Number(x.on) - Number(y.on));

  const column = (key: string, title: string, nodes: readonly MapNode[], columnIndex: number, emptyNote = false) => (
    <div key={key} data-model-group-column={key} className="flex min-w-0 flex-col gap-2.5">
      <div className="truncate text-12 font-medium leading-[1.33] text-[var(--text-tertiary)]">{title}</div>
      <div className="flex flex-1 flex-col justify-center gap-2">
        {nodes.map((node, rowIndex) => (node.kind === 'via' ? (
          <div key={node.id} ref={(element) => register(node.id, element)} aria-hidden data-model-group-via={node.id} className="h-9 w-full" />
        ) : (
          <MapNodeButton
            key={node.id}
            node={displayNode(node)}
            left={scoped?.has(node.id) ? scoped.get(node.id)?.left : node.subscriptionQuota?.left ?? node.left}
            exhausted={scoped?.get(node.id)?.exhausted ?? node.subscriptionQuota?.exhausted}
            credits={creditsAt(node.id)}
            creditsIsolated={groupAccounts.has(node.id) && !otherAccounts.has(node.id)}
            creditsManagedByPool={poolCreditAccounts.has(node.id)}
            creditsUnapproved={node.kind === 'account' ? !!node.credits && (localAccountCreditsUnapproved.get(node.id) ?? creditsUnapproved.has(node.id))
              : node.kind === 'source' && !!node.candidate && !node.candidate.agentDeviceId
                && creditsUnapproved.has(creditsAccountNodeId(node.candidate, pools) ?? '')}
            active={!!related?.nodes.has(node.id)}
            off={!enabledNodes.has(node.id)} reason={reasons.get(node.id)}
            enterDelayMs={columnIndex * 70 + rowIndex * 25}
            nowMs={nowMs}
            onHover={setHovered}
            register={register}
            providers={namesOf}
            paygLabel={t('modelGroups.overview.balance.payg')}
            fold={foldOf.get(node.id)}
            onToggleFold={folds.toggle}
          />
        )))}
        {emptyNote && (
          <div className="truncate text-12 leading-[1.33] text-[var(--text-tertiary)]">{t('modelGroups.overview.columnEmpty')}</div>
        )}
      </div>
    </div>
  );
  return (
    <Tooltip.Provider delayDuration={200} skipDelayDuration={200} disableHoverableContent>
    <div
      ref={containerRef}
      data-testid="model-groups-map"
      className={cn(
        'relative grid px-4 pb-4 pt-3',
        withAccounts ? 'grid-cols-[minmax(0,0.9fr)_minmax(0,1.2fr)_minmax(0,1fr)] gap-x-10'
          : 'grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-x-12',
      )}
    >
      {(foldableRoutes.length >= 2 || folds.collapsed.size > 0) && (
        <Button
          variant="secondary" tone="quiet" size="xxs" compact
          data-model-group-fold-all={anyFolded ? 'expand' : 'collapse'}
          data-settings-search-action="Collapses or expands every route on the routing map; changes no setting"
          className="absolute right-3 top-2 z-[2]"
          onClick={() => folds.setAll(anyFolded ? [] : foldableRoutes)}
        >
          {t(anyFolded ? 'modelGroups.overview.fold.expandAll' : 'modelGroups.overview.fold.collapseAll')}
        </Button>
      )}
      <div className="pointer-events-none absolute inset-0 animate-fade-in motion-reduce:animate-none" style={{ animationDelay: 'var(--motion-enter)', animationFillMode: 'both' }} aria-hidden>
      <svg className="absolute inset-0 size-full overflow-visible">
        {paths.map((path) => (
          <path
            key={path.key}
            d={path.d}
            fill="none"
            strokeWidth={1}
            strokeDasharray={path.off ? '3 3' : undefined}
            className={cn(
              'transition-[stroke] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
              path.on ? 'stroke-[var(--text-primary)]' : 'stroke-[var(--border-default)]',
            )}
          />
        ))}
      </svg>
      </div>
      <div className="col-span-2 grid grid-cols-subgrid">
        {groups.map((group, groupIndex) => (
          <div
            key={group.key}
            role="group"
            aria-label={group.title}
            data-model-group-kind={group.key}
            className={cn('col-span-2 grid grid-cols-subgrid', groupIndex > 0 && 'mt-4 border-t border-[var(--settings-theme-card-border)] pt-3')}
          >
            {column('routes', group.title, group.routes, 0)}
            {column('sources', t('modelGroups.overview.columnSources'), group.sources, 1, group.sourcesEmpty)}
          </div>
        ))}
      </div>
      {withAccounts && column('accounts', t('modelGroups.overview.columnAccounts'), accounts, 2)}
    </div>
    </Tooltip.Provider>
  );
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function RecentDecisions({ decisions, namesOf }: { decisions: readonly ModelGroupDecision[]; namesOf: CandidateNames }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const privacy = useRoutingPrivacy();
  const formatTime = useMemo(() => {
    const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
    const dated = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return (at: number) => (sameDay(new Date(at), new Date()) ? time : dated).format(at);
  }, [locale]);

  if (decisions.length === 0) {
    return <SettingsBlock className="text-13 leading-[1.5] text-[var(--text-secondary)]">{t('modelGroups.overview.recentEmpty')}</SettingsBlock>;
  }
  return (
    <div data-testid="model-groups-recent" className="grid grid-cols-[minmax(0,1fr)_minmax(0,232px)_auto] gap-x-4">
      {decisions.slice(0, RECENT_ROWS).map((item) => {
        const routed = item.outcome === 'routed';
        const picked = decisionCandidate(item);
        const names = picked ? namesOf(picked, { modelName: item.modelName, sourceName: item.sourceName }) : null;
        const provider = names?.provider;
        const modelName = item.modelName ?? names?.modelName ?? item.model;
        const displayModel = privacy && modelName ? privacy.model(modelName) : modelName;
        const groupName = privacy?.route(item.groupId) ?? item.groupName;
        const sourceName = privacy ? picked ? privacy.source(picked) : undefined : item.sourceName;
        const reason = routed
          ? item.why ? modelGroupWhyText({ why: item.why, quota: item.quota ?? null, limitedUntilMs: item.limitedUntilMs, sourceName }, t, locale) : ''
          : t('modelGroups.overview.keptOriginal');
        const effort = item.effort ? t(`effortLevels.${item.effort}`, { defaultValue: item.effort }) : '';
        const detail = [
          !privacy && item.agentDeviceId ? names?.sourceLabel : sourceName,
          picked ? ((!privacy ? names?.harnessName : undefined) ?? modelGroupHarnessLabel(picked.agentKind)) : null,
          effort,
        ].filter(Boolean).join(' · ');
        return (
          <SettingsBlock
            key={`${item.at}:${item.groupType}:${item.groupId}`}
            data-model-group-decision={item.outcome}
            className="col-span-3 grid grid-cols-subgrid items-center py-3"
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-13 font-medium leading-[1.5] text-[var(--settings-section-sublabel)]" title={groupName}>{groupName}</span>
              {reason && <span className="text-12 leading-[1.4] text-[var(--text-secondary)] [text-wrap:pretty]">{reason}</span>}
            </div>
            <div className="flex min-w-0 items-center gap-2">
              {routed && item.providerId ? (
                <>
                  {privacy ? null : picked?.agentKind === 'acp' && !provider ? (
                    <PluginEngineIcon size={14} iconDataUrl={names?.pluginEngine?.iconDataUrl} className="text-[var(--text-primary)]" />
                  ) : (
                    <ProviderMark providerId={provider?.id ?? item.providerId} name={provider?.name} routing={provider?.routing} logoKind={provider?.logoKind} customIcon={provider?.customIcon}
                      colorClass="text-[var(--text-primary)]" withMargin={false} dense />
                  )}
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate text-13 leading-[1.5] text-[var(--text-primary)]" title={displayModel}>{displayModel}</span>
                    {detail && <span className="truncate text-12 leading-[1.4] text-[var(--text-tertiary)]" title={detail}>{detail}</span>}
                  </div>
                </>
              ) : (
                <span className="truncate text-13 leading-[1.5] text-[var(--text-tertiary)]">{t('modelGroups.overview.keptOriginalShort')}</span>
              )}
            </div>
            <time dateTime={new Date(item.at).toISOString()} className="whitespace-nowrap text-right text-12 tabular-nums leading-[1.33] text-[var(--text-tertiary)]">
              {formatTime(item.at)}
            </time>
          </SettingsBlock>
        );
      })}
    </div>
  );
}

export function useModelGroupsOverviewData(config: ModelGroupsConfig, sharedLive?: LiveSourceQuota, listVisible = true) {
  const pageApi = useProvidersPageApi();
  const remoteTarget = useModelGroupsTarget();
  const [decisions, setDecisions] = useState<ModelGroupDecision[] | null>(null);
  const standaloneSharedEngines = useStandaloneSharedPluginEngines(config, listVisible);
  const graph = useRelationGraphData(config, decisions ?? NO_DECISIONS, { extraStandalone: standaloneSharedEngines, sharedLive, quotaActive: listVisible });

  useEffect(() => {
    if (remoteTarget || !listVisible) return undefined;
    let cancelled = false;
    pageApi.modelGroups.decisions()
      .then((list) => { if (!cancelled) setDecisions(Array.isArray(list) ? list : []); })
      .catch((error: unknown) => {
        log.warn('recent model group choices unavailable', error);
        if (!cancelled) setDecisions([]);
      });
    return () => { cancelled = true; };
  }, [remoteTarget, listVisible]);

  return { graph, decisions };
}

export function ModelGroupsOverview({ config, data, availability, onOpenRoute, onOpenSourceRoute }: {
  config: ModelGroupsConfig;
  data: ReturnType<typeof useModelGroupsOverviewData>;
  availability?: RelationGraphInput['availability'];
  onOpenRoute(id: string): void;
  onOpenSourceRoute?(id: string): void;
}) {
  const privacy = useRoutingPrivacy();
  const providerOpener = useContext(ProviderOpenerContext);
  const { t } = useTranslation();
  const [recentOpen, setRecentOpen] = useState(false);
  const { decisions, graph } = data;
  const {
    userRoutes, providerRoutes, namesOf, live, providers, engines, providerGroups, providerName, payAsYouGo,
    pools, remotePools, remoteGroupQuotaMembers, shareQuota, standalone, standaloneShown,
  } = graph;
  const creditsUnapproved = useMemo(() => unapprovedCreditsAccounts(config.routes, providerGroups, pools), [config.routes, providerGroups, pools]);
  const providerIcon = useCallback((id: string, iconDataUrl?: string): ReactNode => {
    const hostId = pluginEngineHostProviderIdFromProviderId(id);
    if (iconDataUrl || (!hostId && pluginEngineKeyFromProviderId(id))) {
      const engine = engines.find((item) => item.providerId === id);
      return <PluginEngineIcon size={14} iconDataUrl={iconDataUrl ?? engine?.iconDataUrl} className="text-[var(--text-primary)]" />;
    }
    const provider = providers.find((item) => item.id === (hostId ?? id));
    if (provider) {
      return <ProviderMark providerId={provider.id} name={provider.name} routing={provider.routing} logoKind={provider.logoKind} customIcon={provider.customIcon}
        colorClass="text-[var(--text-primary)]" withMargin={false} dense />;
    }
    const key = pluginEngineKeyFromProviderId(id);
    const engine = engines.find((item) => item.providerId === id || (key !== null && item.key === key));
    return engine ? <PluginEngineIcon size={14} iconDataUrl={engine.iconDataUrl} className="text-[var(--text-primary)]" /> : null;
  }, [providers, engines]);

  if (userRoutes.length === 0 && providerRoutes.length === 0 && !standaloneShown) return null;
  return (
    <SettingsSection title={t('modelGroups.overview.mapTitle')} description={privacy ? undefined : t('modelGroups.overview.mapDescription')}>
      <SettingsCard>
        <RelationMap creditsUnapproved={creditsUnapproved} availability={availability} userRoutes={userRoutes} providerRoutes={providerRoutes} standalone={standalone} pools={pools} remotePools={remotePools} remoteGroupQuotaMembers={remoteGroupQuotaMembers} shareQuota={shareQuota} providerGroups={providerGroups} providerName={providerName}
          providerIcon={providerIcon} payAsYouGo={payAsYouGo}
          decisions={decisions ?? NO_DECISIONS} liveQuota={live.quota} liveNames={live.names}
          onOpenRoute={onOpenRoute} onOpenSourceRoute={onOpenSourceRoute} providerOpener={providerOpener} namesOf={namesOf} />
        {decisions && (
          <>
            <button
              type="button"
              data-model-groups-recent-toggle
              data-settings-search-action="Shows or hides the recent route choices; changes no setting"
              aria-expanded={recentOpen}
              onClick={() => setRecentOpen((open) => !open)}
              className={cn(
                'flex min-h-9 w-full items-center gap-1.5 border-t border-[var(--settings-theme-card-border)] px-4 py-2 text-left text-12 leading-[1.33] text-[var(--text-tertiary)] outline-none',
                'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
                'hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] focus-visible:bg-[var(--surface-hover)] focus-visible:text-[var(--text-secondary)]',
              )}
            >
              <span className="min-w-0 flex-1 truncate">{t('modelGroups.overview.recentTitle')}</span>
              <ChevronDown size={14} aria-hidden
                className={cn('shrink-0 transition-transform duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none', recentOpen && 'rotate-180')} />
            </button>
            <Collapse open={recentOpen} className="border-t border-[var(--settings-theme-card-border)]">
              <RecentDecisions decisions={decisions} namesOf={namesOf} />
            </Collapse>
          </>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
