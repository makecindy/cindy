/**
 * 设置 → 模型组 → 总览：一张「现在怎么走」的关系图（路线 → 来源），「最近的选择」收在图下面那一行里，点开才列出。
 * 连线按节点的实际位置画在一层 SVG 上，尺寸变化时重画；悬停或聚焦一个节点时，与它相连的整条路径换成深一档的线色。
 * 每一格都写订阅余额、带悬停卡片(一个数怎么取见 lib/quotaHeadline.ts；卡片放哪见 tipPlace，悬停时账号格写哪个数见
 * scopedAccountLeft)。读不到账号的来源(别人分享来的、没读到账号的别的电脑、没有账号池的)用最近一次选路时读到的额度，已过重置时刻的不显示。
 * 自己的另一台电脑上的账号经账号管理通道读回来画在它后面(useRemoteProviderAccountPools，2026-11-30 用户要求)。
 * 合并整个供应商的路由按供应商画：右边一个成员一格，不按它展开出的几十个模型逐个画(2026-11-25 用户反馈)。
 * 两种路由各占一段(「自定义路由」在上、「合并的供应商」在下，中间一条分隔线)，不穿插排列；只有一种时就只画那一段。分段的只是
 * 左边的路由、来源两列；右边的账号那一列上下两段共用：同一个账号整张图只画一格，被谁用到
 * 就从谁连过来(2026-11-28 用户裁决：同一个账号被几条路由、几台电脑引用是常态，连线交叉是正常的体验)。
 * 一共三列：路由 → 来源 → 账号(2026-11-30 用户裁决，取代 11-27 的「电脑单独一列」：别的电脑本来就画在来源那一列，
 * 组里再单独一列电脑是同一样东西的第二种画法)。来源是几台电脑合成的组时，每台电脑上的账号直接接在它后面，不在本机的
 * 第二行写在哪台电脑；读不到账号的那台电脑在账号那一列占一格。没有账号可画时不画这一列。不在任何合并路由里、
 * 自己有几个账号的供应商(含插件引擎)也画在「合并的供应商」那一段，放在最左一列、与合并的路由平级(2026-11-28 dash：OpenAI、
 * Anthropic、Antigravity 应当平级；取代 11-27 的「左列留空」)：它自己就是在几个账号之间挑的那一层，线从来源列的空位直穿到账号。
 * 产品规则见 docs/product-rules/model-groups.md。
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Minus, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { ProviderMark } from '@/components/new-chat/ModelSelector';
import { QuotaHoverCard } from '@/components/status/QuotaHoverCard';
import { QUOTA_TEXT_COLOR_CLASSES } from '@/components/status/QuotaBar';
import { remainingQuotaLevel, tightestRemainingPercent } from '@/lib/quotaHeadline';
import { Collapse } from '@/components/ui/collapse';
import { SettingsBlock, SettingsCard, SettingsSection } from '@/components/ui/settings-rows';
import { Tooltip } from '@/components/ui/tooltip';
import { modelGroupWhyText } from '@/features/model-groups/modelGroupsClient';
import {
  type ShareQuotaView,
} from '@/features/model-groups/providerAccountPools';
import {
  buildRelationGraph,
  decisionCandidate,
  memberKey,
  nodeId,
  useRelationGraphData,
  type CandidateNames,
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
import {
  type ProviderGroupConfig,
} from '../../../shared/providerGroup';
import { type SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import {
  modelGroupCandidateKey,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupTraceQuota,
} from '../../../shared/modelGroups';

const log = createLogger('ModelGroupsOverview');
const NO_DECISIONS: readonly ModelGroupDecision[] = [];
const RECENT_ROWS = 10;

/** 从一个节点沿连线只向前、只向后各走到头：与它同在一条路径上的节点。 */
function relatedNodes(id: string, edges: readonly MapEdge[]): Set<string> {
  const out = new Set([id]);
  const walk = (start: string, forward: boolean) => {
    const queue = [start];
    const seen = new Set([start]);
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const edge of edges) {
        const [from, to] = forward ? [edge.from, edge.to] : [edge.to, edge.from];
        if (from !== current || seen.has(to)) continue;
        seen.add(to);
        out.add(to);
        queue.push(to);
      }
    }
  };
  walk(id, true);
  walk(id, false);
  return out;
}

/** 余额数字的颜色：各端共用的那条规则(剩 30% 以下黄、10% 以下红)，正常时用次要文字色。 */
function leftTone(left: number): string {
  return QUOTA_TEXT_COLOR_CLASSES[remainingQuotaLevel(left)] ?? 'text-[var(--text-tertiary)]';
}

/**
 * 悬停一格时，它后面的账号格写哪个数(2026-11-30 用户反馈：选中 Antigravity 的 Claude 那一格，卡片里写的是 Claude 那一组的
 * 余额，右边亮起来的账号格写的却还是几组里最紧的 Gemini 那一组，对不上)：从悬停的这一格往后走，到一个账号的每条路都经过
 * 「只按某几个模型算」的格子时，账号格改写按那几个模型算的数(经过几个这样的格子取最紧的)；只要有一条路不经过这样的格子
 * (整个引擎那一格、账号自己)，仍写它平时的数。不悬停时都写平时的数。
 */
function scopedAccountLeft(id: string, edges: readonly MapEdge[], nodes: ReadonlyMap<string, MapNode>): Map<string, number> {
  const next = new Map<string, string[]>();
  for (const edge of edges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to]);
  const reached = new Map<string, { scopes: Set<string>; whole: boolean }>();
  const visited = new Set<string>();
  const walk = (at: string, scope: string | null) => {
    const key = `${at}\u0000${scope ?? ''}`;
    if (visited.has(key)) return;
    visited.add(key);
    const node = nodes.get(at);
    const within = node?.scopedLeft ? at : scope;
    if (node?.kind === 'account') {
      const entry = reached.get(at) ?? { scopes: new Set<string>(), whole: false };
      if (within) entry.scopes.add(within);
      else entry.whole = true;
      reached.set(at, entry);
      return;
    }
    for (const to of next.get(at) ?? []) walk(to, within);
  };
  walk(id, null);
  const out = new Map<string, number>();
  for (const [account, entry] of reached) {
    if (entry.whole) continue;
    const left = tightestRemainingPercent([...entry.scopes].map((scope) => nodes.get(scope)?.scopedLeft?.[account]));
    if (left != null) out.set(account, left);
  }
  return out;
}

interface Point { l: number; r: number; y: number }

interface TipPlace { side: 'top' | 'bottom' | 'left' | 'right'; align: 'start' | 'center' | 'end' }
const TIP_GAP = 8;
const TIP_EDGE = 12;
/**
 * 余额卡弹在哪(2026-11-30 用户反馈：卡片弹在旁边，正好盖住这一格连出去的那几格)：悬停一格时要看的是它连到谁，而连到的
 * 格子一定在别的列。所以卡片放在这一格的正下方，下面放不下放正上方，尽量留在它自己那一列里——同一列的别的格子与它无关。
 * 卡片比这一列宽时会伸到旁边的列里：在放得下的几种放法(下方或上方 × 三种对齐)里挑盖住高亮格子最少的，一样多时先下方、
 * 往图的外侧伸(最左一列往左、最右一列往右)。
 * 上下都放不下(窗口很矮、卡片很长)才放到旁边。按卡片实际量到的大小算，不靠估。
 * 为了总能放得下，窗口多的卡片(TIP_ROWS_FROM 个起)改成一行一个窗口，见 MapNodeButton。
 */
const TIP_ROWS_FROM = 3;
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
      // 贴到窗口边上时浮层会被推回来：按推回来之后的位置算。
      const left = Math.min(Math.max(leftAt[align], TIP_EDGE), Math.max(TIP_EDGE, window.innerWidth - TIP_EDGE - width));
      const covered = related.reduce((sum, rect) => sum
        + Math.max(0, Math.min(rect.right, left + width) - Math.max(rect.left, left))
        * Math.max(0, Math.min(rect.bottom, top + height) - Math.max(rect.top, top)), 0);
      if (covered < least) { best = { side, align }; least = covered; }
    }
  }
  return best;
}

function MapNodeButton({ node, left, active, latest, enterDelayMs, nowMs, onHover, register, providers, paygLabel, fold, onToggleFold }: {
  node: MapNode;
  /** 这一格后面还有格子时：是不是收起了、后面有几格。没有就不给收起的钮。 */
  fold?: { collapsed: boolean; count: number };
  onToggleFold(id: string): void;
  /** 这一格此刻写的余额：平时是它自己的(node.left)，悬停别的格子时可能改写成按那一格的模型算的数。 */
  left: number | null | undefined;
  /** 按量计费的格子上写的字。 */
  paygLabel: string;
  active: boolean;
  /** 最近一次任务实际经过这一格。 */
  latest: boolean;
  /** 入场错开的毫秒数：从左到右一列一列出现。 */
  enterDelayMs: number;
  nowMs: number;
  onHover(id: string | null): void;
  register(id: string, element: HTMLElement | null): void;
  providers: CandidateNames;
}) {
  const names = node.candidate ? providers(node.candidate) : null;
  const cell = useRef<HTMLElement | null>(null);
  const [tip, setTip] = useState<TipPlace>({ side: 'bottom', align: 'center' });
  // 卡片挂上来时量一次再定位置(同一次提交里完成，不会先闪在别处)。
  const kind = node.kind;
  const placeTip = useCallback((content: HTMLElement | null) => {
    if (content && cell.current) setTip(tipPlace(cell.current, content, kind));
  }, [kind]);
  const icon = node.icon ?? (node.kind === 'route' && !node.candidate
    ? <Sparkles size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
    : node.candidate?.agentKind === 'acp'
      ? <PluginEngineIcon size={14} iconDataUrl={names?.pluginEngine?.iconDataUrl} className="text-[var(--text-primary)]" />
      : node.candidate
        ? <ProviderMark providerId={node.candidate.providerId} name={names?.provider?.name} routing={names?.provider?.routing}
            logoKind={names?.provider?.logoKind} customIcon={names?.provider?.customIcon}
            colorClass="text-[var(--text-primary)]" withMargin={false} dense />
        : null);
  // 悬停提示与读屏读完整的一句：名字连同第二行。有详细订阅余额卡时不再挂浏览器原生 title，避免叠在一起。
  const full = node.detail ? `${node.name} · ${node.detail}` : node.name;
  const button = (
    <button
      ref={(element) => { cell.current = element; register(node.id, element); }}
      type="button"
      data-model-group-node={node.id}
      data-model-group-related={active ? '' : undefined}
      data-settings-search-action="Opens the route or account allocation behind a map node, or highlights the paths reaching it; changes no setting"
      title={node.usageCard ? undefined : full}
      aria-label={node.openLabel ?? full}
      onClick={node.open}
      onMouseEnter={() => onHover(node.id)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(node.id)}
      onBlur={() => onHover(null)}
      data-latest={latest ? '' : undefined}
      style={{ animationDelay: `${enterDelayMs}ms`, animationFillMode: 'both' }}
      className={cn(
        'animate-fade-in motion-reduce:animate-none',
        // peer：键盘聚焦到这一格时，旁边收起的钮跟着出现(见 foldButton)。
        'peer relative z-[1] flex min-h-9 w-full min-w-0 items-center gap-2 rounded-lg border bg-[var(--settings-theme-card-bg)] px-2.5 text-left text-13 font-medium leading-[1.38] text-[var(--text-primary)] outline-none',
        // 有第二行(所在位置)的格子高一点；只有一行的仍是原来的高度。
        node.detail ? 'py-1' : 'h-9',
        'transition-[border-color,background-color] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
        'hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
        active ? 'border-[var(--text-secondary)]' : latest ? 'border-[var(--text-tertiary)]' : 'border-[var(--settings-theme-card-border)]',
        !node.open && 'cursor-default',
      )}
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        {/* 余额跟在名字那一行的右边：第二行(在哪、合了几个来源)占满整格的宽度，不被数字挤得截断。 */}
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
          {left != null ? (
            <span data-model-group-node-left className={cn('shrink-0 text-12 font-normal tabular-nums leading-[1.33]', leftTone(left))}>{left}%</span>
          ) : node.payg && (
            <span data-model-group-node-payg className="shrink-0 text-12 font-normal leading-[1.33] text-[var(--text-tertiary)]">{paygLabel}</span>
          )}
        </span>
        {node.detail && <span data-model-group-node-detail className="truncate text-12 font-normal leading-[1.33] text-[var(--text-tertiary)]">{node.detail}</span>}
      </span>
      {latest && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--text-secondary)]" />}
    </button>
  );
  const { t } = useTranslation();
  // 收起／展开的钮：贴在右边缘、线出发的地方。展开着时分三档(2026-11-30 用户裁决)：鼠标不在这一格上时不显示；放到这一格上
  // 时出现、淡淡的；直接放到钮上才变深。键盘同理：聚焦到这一格时淡、聚焦到钮上时深。收起后写后面有几格，一直是深的。
  // 它是格子外面的另一个按钮(按钮里不能再套按钮)，悬停它时这一格的路径照样亮着。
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
        // 钮放在格子外面、紧贴右边缘(只压住 4px)，不盖住格子里的余额和「最近走过」的圆点。
        'absolute right-0 top-1/2 z-[2] flex h-5 min-w-5 -translate-y-1/2 translate-x-[calc(100%-4px)] items-center justify-center rounded-full border px-1',
        'border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] text-11 font-medium tabular-nums leading-none text-[var(--text-secondary)] outline-none',
        'transition-[opacity,background-color,color] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
        'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
        // 展开着的：不在这一格上时不显示，在这一格上时淡，在钮上时深(叠了 group-hover 的那两条是为了压过「在这一格上时淡」)。
        // 不按「格子里有焦点」算：鼠标点过之后焦点还留在钮上，那样它会一直留在图上，和别的格子不一样。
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
        {node.usageCard.windows.length >= TIP_ROWS_FROM ? (
          // 窗口多的(额度按模型分了几组的账号、有几个成员的路由)：一行一个窗口，与供应商页账号列表同一种写法。
          // 照完整卡片的排法它有四五百像素高，格子上下都放不下，只能弹到旁边盖住连着的格子。
          <div
            data-model-group-tip-rows
            className="w-max min-w-[300px] max-w-[min(460px,calc(100vw-24px))] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] pt-1.5"
            style={{ boxShadow: 'var(--shadow-menu)' }}
          >
            <QuotaHoverCard variant="embedded" account={node.usageCard} nowMs={nowMs} />
          </div>
        ) : (
          <QuotaHoverCard account={node.usageCard} nowMs={nowMs} />
        )}
      </Tooltip.Content>
    </Tooltip.Root>
    {foldButton}
    </div>
  );
}

function RelationMap({ userRoutes, providerRoutes, standalone, pools, remotePools, shareQuota, providerGroups, providerName, providerIcon, payAsYouGo, decisions, liveQuota, liveNames, onOpenRoute, onOpenSourceRoute, providerOpener, namesOf }: {
  userRoutes: readonly ModelGroupRoute[];
  providerRoutes: readonly ProviderRouteView[];
  standalone: readonly StandaloneProvider[];
  /** 本机供应商 id → 它的账号池(读到的那些)。 */
  pools: ReadonlyMap<string, SubscriptionPoolView>;
  /** 自己的另外几台电脑上的供应商 → 那里的账号池(读到的那些，键见 remoteAccountPoolKey)。 */
  remotePools: ReadonlyMap<string, SubscriptionPoolView>;
  /** 收到的分享 id → 对方开放时带过来的不记名额度(一个账号一份)。 */
  shareQuota: ReadonlyMap<string, ShareQuotaView>;
  /** 本机建的供应商组(几台电脑合成的组，或本机几个账号连接混成的组)，按组所在的供应商 id。 */
  providerGroups: Readonly<Record<string, ProviderGroupConfig>>;
  /** 本机一个供应商连接的显示名；不认识时为 null。 */
  providerName(id: string): string | null;
  /** 本机一个供应商(或插件引擎)的图标；不认识时为 null。 */
  providerIcon(id: string): ReactNode;
  /** 本机这个连接是不是按量计费(没有订阅余额可读)。 */
  payAsYouGo(id: string): boolean;
  decisions: readonly ModelGroupDecision[];
  liveQuota: ReadonlyMap<string, ModelGroupTraceQuota | null>;
  liveNames: ReadonlyMap<string, string>;
  onOpenRoute(id: string): void;
  onOpenSourceRoute?(id: string): void;
  /** 这个来源在「模型供应商」里有没有详情可看：有就返回打开它的函数(ProviderLink.tsx)。 */
  providerOpener: ProviderOpener | null;
  namesOf: CandidateNames;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;

  const { groups: allGroups, accounts: allAccounts, edges: allEdges, parents, memberCells, nowMs } = useMemo(() => buildRelationGraph({
    userRoutes, providerRoutes, standalone, pools, remotePools, shareQuota, providerGroups, providerName, providerIcon, payAsYouGo,
    decisions, liveQuota, liveNames, namesOf, onOpenRoute, onOpenSourceRoute, providerOpener, t, locale,
  }), [userRoutes, providerRoutes, standalone, pools, remotePools, shareQuota, providerGroups, providerName, providerIcon, payAsYouGo, decisions, liveQuota, liveNames, namesOf, onOpenRoute, onOpenSourceRoute, providerOpener, t, locale]);

  // 收起与展开(2026-11-30 用户要求：模型多的时候让用户自己整理想怎么看)：后面还有格子的格子可以收起，收起后它连出去的线和
  // 只经它才连得到的格子不画；别的没收起的格子也连着的照样画。数字不变(仍按整张图算)，收起只是不画。用不到的列随之去掉。
  const folds = useModelGroupMapFolds();
  const { groups, accounts, edges, foldOf, foldableRoutes } = useMemo(() => {
    const everyNode = [...allGroups.flatMap((group) => [...group.routes, ...group.sources]), ...allAccounts];
    const kindOf = new Map(everyNode.map((node) => [node.id, node.kind]));
    const next = new Map<string, MapEdge[]>();
    for (const edge of allEdges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge]);
    /** 这一格后面真正的格子(看穿空位)有几个：收起后写在钮上。 */
    const behind = (id: string, seen = new Set<string>()): Set<string> => {
      for (const edge of next.get(id) ?? []) {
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
    const keep = (node: MapNode) => shown.has(node.id);
    const shownEdges = allEdges.filter((edge) => shown.has(edge.from) && shown.has(edge.to) && !folds.collapsed.has(edge.from));
    const foldOf = new Map<string, { collapsed: boolean; count: number }>();
    for (const node of everyNode) {
      if (node.kind === 'via' || node.kind === 'account') continue;
      const count = behind(node.id).size;
      if (count > 0) foldOf.set(node.id, { collapsed: folds.collapsed.has(node.id), count });
    }
    return {
      // sourcesEmpty：这一段本来就没有来源(写「还没有」)，与来源都被收起来了分开。
      groups: allGroups.map((group) => ({ ...group, sources: group.sources.filter(keep), sourcesEmpty: group.sources.length === 0 })),
      accounts: allAccounts.filter(keep),
      edges: shownEdges,
      foldOf,
      foldableRoutes: allGroups.flatMap((group) => group.routes).filter((route) => foldOf.has(route.id)).map((route) => route.id),
    };
  }, [allGroups, allAccounts, allEdges, folds.collapsed]);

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

  // 这张图上有没有收起的格子(别的页面、已经没有的格子留下的记录不算)。
  const anyFolded = [...foldOf.values()].some((item) => item.collapsed);
  const withAccounts = accounts.length > 0;
  const related = useMemo(() => (hovered ? relatedNodes(hovered, edges) : null), [hovered, edges]);
  const scoped = useMemo(() => {
    if (!hovered) return null;
    const nodes = new Map<string, MapNode>();
    for (const node of [...groups.flatMap((group) => [...group.routes, ...group.sources]), ...accounts]) nodes.set(node.id, node);
    return scopedAccountLeft(hovered, edges, nodes);
  }, [hovered, edges, groups, accounts]);
  // 最近一次任务实际走的路：选的路线和最后落到的来源。时段例外改走了别的路线时，选的路线连不到那个来源，不标。
  const latest = useMemo(() => {
    const last = decisions.find((item) => !!decisionCandidate(item));
    const picked = last ? decisionCandidate(last) : null;
    const out = new Set<string>();
    if (!last || !picked) return out;
    // 经合并整个供应商的路由开的任务，记录里记的是它在那个模型上展开出的那一条：标在那条路由和选中的成员上。
    const parent = parents.get(last.groupId);
    const group = parent ?? nodeId(last.groupType, last.groupId);
    const end = parent ? memberCells.get(`${parent}\u0000${memberKey(picked)}`) ?? '' : nodeId('source', modelGroupCandidateKey(picked));
    // 按整张图认(那条线被收起来了，路由那一格照样标着)。
    if (allEdges.some((edge) => edge.from === group && edge.to === end)) {
      out.add(group);
      out.add(end);
    }
    return out;
  }, [decisions, allEdges, parents, memberCells]);
  const paths = edges
    .map((edge) => {
      const a = points.get(edge.from);
      const b = points.get(edge.to);
      if (!a || !b) return null;
      const dx = (b.l - a.r) / 2;
      return {
        key: `${edge.from}>${edge.to}`,
        d: `M${a.r} ${a.y} C${a.r + dx} ${a.y}, ${b.l - dx} ${b.y}, ${b.l} ${b.y}`,
        on: !!related && related.has(edge.from) && related.has(edge.to),
        latest: latest.has(edge.from) && latest.has(edge.to),
        off: edge.off,
      };
    })
    .filter((item): item is NonNullable<typeof item> => !!item);
  // 空位里的那一段：左右两边各接着一条线，中间画一条直线把它们连起来。
  for (const node of groups.flatMap((group) => group.sources)) {
    const at = node.kind === 'via' ? points.get(node.id) : undefined;
    if (!at) continue;
    const touching = edges.filter((edge) => edge.from === node.id || edge.to === node.id);
    paths.push({
      key: `${node.id}:through`, d: `M${at.l} ${at.y} L${at.r} ${at.y}`,
      on: !!related && related.has(node.id), latest: false, off: touching.every((edge) => edge.from !== node.id || edge.off),
    });
  }
  paths
    // 高亮的线最后画，叠在别的线上面。
    .sort((x, y) => (Number(x.on) * 2 + Number(x.latest)) - (Number(y.on) * 2 + Number(y.latest)));

  const column = (key: string, title: string, nodes: readonly MapNode[], columnIndex: number, emptyNote = false) => (
    <div key={key} data-model-group-column={key} className="flex min-w-0 flex-col gap-2.5">
      <div className="truncate text-12 font-medium leading-[1.33] text-[var(--text-tertiary)]">{title}</div>
      <div className="flex flex-1 flex-col justify-center gap-2">
        {nodes.map((node, rowIndex) => (node.kind === 'via' ? (
          // 直穿这一列的线经过的空位：只占一行的高度，不可点、读屏不读。
          <div key={node.id} ref={(element) => register(node.id, element)} aria-hidden data-model-group-via={node.id} className="h-9 w-full" />
        ) : (
          <MapNodeButton
            key={node.id}
            node={node}
            left={scoped?.get(node.id) ?? node.left}
            active={!!related?.has(node.id)}
            latest={latest.has(node.id)}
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
        {/* 只有来源那一列写「还没有」：其余几列为空是这一段没有那一层。来源都被收起来了不算。 */}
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
      {/* 一下子全部收起或展开：有两条以上可收起的路由、或已经有收起的格子时才给。 */}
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
      {/* 连线跟在格子后面淡入；动的是外层 HTML 元素，不在 SVG 上做动画。 */}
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
              path.on ? 'stroke-[var(--text-primary)]' : path.latest ? 'stroke-[var(--text-tertiary)]' : 'stroke-[var(--border-default)]',
            )}
          />
        ))}
      </svg>
      </div>
      {/* 左边两列(路由、来源)按「自定义路由」「合并的供应商」分成上下两段；右边账号那一列两段共用。 */}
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
  const formatTime = useMemo(() => {
    const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
    const dated = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return (at: number) => (sameDay(new Date(at), new Date()) ? time : dated).format(at);
  }, [locale]);

  if (decisions.length === 0) {
    return <SettingsBlock className="text-13 leading-[1.5] text-[var(--text-secondary)]">{t('modelGroups.overview.recentEmpty')}</SettingsBlock>;
  }
  return (
    // 各行共用一套列：时间长短不一(今天只写时刻、更早的写日期)时，模型那一列仍在同一位置对齐。
    <div data-testid="model-groups-recent" className="grid grid-cols-[minmax(0,1fr)_minmax(0,232px)_auto] gap-x-4">
      {decisions.slice(0, RECENT_ROWS).map((item) => {
        const routed = item.outcome === 'routed';
        const picked = decisionCandidate(item);
        // 运行位置的名字按现在的写，与路线里那一行一致；读不到目录时用记录里当时的名字。
        const names = picked ? namesOf(picked, { modelName: item.modelName, sourceName: item.sourceName }) : null;
        const provider = names?.provider;
        const reason = routed
          ? item.why ? modelGroupWhyText({ why: item.why, quota: item.quota ?? null, limitedUntilMs: item.limitedUntilMs }, t, locale) : ''
          : t('modelGroups.overview.keptOriginal');
        const effort = item.effort ? t(`effortLevels.${item.effort}`, { defaultValue: item.effort }) : '';
        // 本机的照旧写记录时的来源名；别的电脑或分享来的连同位置一起写。
        const detail = [item.agentDeviceId ? names?.sourceLabel : item.sourceName, picked ? modelGroupHarnessLabel(picked.agentKind) : null, effort].filter(Boolean).join(' · ');
        return (
          <SettingsBlock
            key={`${item.at}:${item.groupType}:${item.groupId}`}
            data-model-group-decision={item.outcome}
            className="col-span-3 grid grid-cols-subgrid items-center py-3"
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-13 font-medium leading-[1.5] text-[var(--settings-section-sublabel)]" title={item.groupName}>{item.groupName}</span>
              {reason && <span className="text-12 leading-[1.4] text-[var(--text-secondary)] [text-wrap:pretty]">{reason}</span>}
            </div>
            <div className="flex min-w-0 items-center gap-2">
              {routed && item.providerId ? (
                <>
                  {picked?.agentKind === 'acp' ? (
                    <PluginEngineIcon size={14} iconDataUrl={names?.pluginEngine?.iconDataUrl} className="text-[var(--text-primary)]" />
                  ) : (
                    <ProviderMark providerId={item.providerId} name={provider?.name} routing={provider?.routing} logoKind={provider?.logoKind} customIcon={provider?.customIcon}
                      colorClass="text-[var(--text-primary)]" withMargin={false} dense />
                  )}
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate text-13 leading-[1.5] text-[var(--text-primary)]" title={item.modelName}>{item.modelName ?? names?.modelName ?? item.model}</span>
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

export function ModelGroupsOverview({ config, onOpenRoute, onOpenSourceRoute }: {
  /** 完整的一份：用户按模型排的路由、合并整个供应商的路由(sourceRoutes)和它们展开出的路由(带 parent)。 */
  config: ModelGroupsConfig;
  onOpenRoute(id: string): void;
  onOpenSourceRoute?(id: string): void;
}) {
  const providerOpener = useContext(ProviderOpenerContext);
  const { t } = useTranslation();
  const [decisions, setDecisions] = useState<ModelGroupDecision[] | null>(null);
  const [recentOpen, setRecentOpen] = useState(false);
  // 读哪些数据、怎么算在 features/model-groups/relationGraph.tsx：模型选择器与右下角用量指示器写的混合余额用的是同一份。
  const {
    userRoutes, providerRoutes, namesOf, live, providers, engines, providerGroups, providerName, payAsYouGo,
    pools, remotePools, shareQuota, standalone, standaloneShown,
  } = useRelationGraphData(config, decisions ?? NO_DECISIONS);
  const providerIcon = useCallback((id: string): ReactNode => {
    const provider = providers.find((item) => item.id === id);
    if (provider) {
      return <ProviderMark providerId={provider.id} name={provider.name} routing={provider.routing} logoKind={provider.logoKind} customIcon={provider.customIcon}
        colorClass="text-[var(--text-primary)]" withMargin={false} dense />;
    }
    const engine = engines.find((item) => item.providerId === id);
    return engine ? <PluginEngineIcon size={14} iconDataUrl={engine.iconDataUrl} className="text-[var(--text-primary)]" /> : null;
  }, [providers, engines]);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.modelGroups.decisions()
      .then((list) => { if (!cancelled) setDecisions(Array.isArray(list) ? list : []); })
      .catch((error: unknown) => {
        log.warn('recent model group choices unavailable', error);
        if (!cancelled) setDecisions([]);
      });
    return () => { cancelled = true; };
  }, []);

  if (userRoutes.length === 0 && providerRoutes.length === 0 && !standaloneShown) return null;
  const routed = (decisions ?? []).some((item) => item.outcome === 'routed');
  return (
    <SettingsSection title={t('modelGroups.overview.mapTitle')} description={t('modelGroups.overview.mapDescription')}>
      <SettingsCard>
        <RelationMap userRoutes={userRoutes} providerRoutes={providerRoutes} standalone={standalone} pools={pools} remotePools={remotePools} shareQuota={shareQuota} providerGroups={providerGroups} providerName={providerName}
          providerIcon={providerIcon} payAsYouGo={payAsYouGo}
          decisions={decisions ?? []} liveQuota={live.quota} liveNames={live.names}
          onOpenRoute={onOpenRoute} onOpenSourceRoute={onOpenSourceRoute} providerOpener={providerOpener} namesOf={namesOf} />
        {decisions && (
          <>
            {/* 「最近的选择」平时收着(2026-11-25 用户反馈：平时不看，占地方)：这一行既是图上圆点的说明，也是展开它的开关。 */}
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
              {routed && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--text-secondary)]" />}
              <span className="min-w-0 flex-1 truncate">{routed ? t('modelGroups.overview.latest') : ''}</span>
              <span className="shrink-0">{t('modelGroups.overview.recentTitle')}</span>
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
