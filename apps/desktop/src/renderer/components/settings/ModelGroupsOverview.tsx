/**
 * 设置 → 模型组 → 总览：一张「现在怎么走」的关系图（路线 → 来源），「最近的选择」收在图下面那一行里，点开才列出。
 * 连线按节点的实际位置画在一层 SVG 上，尺寸变化时重画；悬停或聚焦一个节点时，与它相连的整条路径换成深一档的线色。
 * 每一格都写订阅余额、带悬停卡片(一个数怎么取见 lib/quotaHeadline.ts；卡片放哪见 tipPlace，悬停时账号格写哪个数见
 * scopedAccountLeft)。读不到账号的来源(不在本机的、没有账号池的)用最近一次选路时读到的额度，已过重置时刻的不显示。
 * 合并整个供应商的路由按供应商画：右边一个成员一格，不按它展开出的几十个模型逐个画(2026-11-25 用户反馈)。
 * 两种路由各占一段(「自定义路由」在上、「合并的供应商」在下，中间一条分隔线)，不穿插排列；只有一种时就只画那一段。分段的只是
 * 左边的路由、来源两列；右边的电脑、账号两列上下两段共用：同一个账号、同一个供应商在同一台电脑上整张图只画一格，被谁用到
 * 就从谁连过来(2026-11-28 用户裁决：同一个账号被几条路由、几台电脑引用是常态，连线交叉是正常的体验)。
 * 本机来源背后还有几层时按层加列(2026-11-27 dash 要求，用户裁决「按层加列」，不压进格子)：来源是几台电脑合成的组时
 * 先分到电脑，再到那台电脑上的账号；只有几个账号时直接到账号。用不到的列不画，没有这一层的路径跨过它。不在任何合并路由里、
 * 自己有几个账号的供应商(含插件引擎)也画在「合并的供应商」那一段，放在最左一列、与合并的路由平级(2026-11-28 dash：OpenAI、
 * Anthropic、Antigravity 应当平级；取代 11-27 的「左列留空」)：它自己就是在几个账号之间挑的那一层，线从来源列的空位直穿到账号。
 * 产品规则见 docs/product-rules/model-groups.md。
 */
import { agentOptionOf } from '@/components/new-chat/agentOptions';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Monitor, Sparkles, UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { ProviderMark } from '@/components/new-chat/ModelSelector';
import { QuotaHoverCard } from '@/components/status/QuotaHoverCard';
import { QUOTA_TEXT_COLOR_CLASSES } from '@/components/status/QuotaBar';
import type { UsageCardAccount } from '@/components/status/usageCardModel';
import { averageRemainingPercent, remainingQuotaLevel, tightestRemainingPercent } from '@/lib/quotaHeadline';
import { isPayAsYouGoProvider } from '../../../shared/providerQuotaSource';
import { Collapse } from '@/components/ui/collapse';
import { SettingsBlock, SettingsCard, SettingsSection } from '@/components/ui/settings-rows';
import { Tooltip } from '@/components/ui/tooltip';
import { modelGroupWhyText, useModelGroupCandidateNames } from '@/features/model-groups/modelGroupsClient';
import { accountLeftPercent, accountUsageCard, useProviderAccountPools } from '@/features/model-groups/providerAccountPools';
import { useLocalProviderGroups } from '@/features/provider-group/useLocalProviderGroups';
import { usePluginEngines } from '@/hooks/usePluginEngines';
import { useProviders } from '@/hooks/useProviders';
import { createLogger } from '@/lib/logger';
import { cn } from '@/lib/utils';

import { modelGroupHarnessLabel } from '../../../shared/modelGroupRouteNoteText';
import type { ModelGroupDecision } from '../../../shared/modelGroupDecisions';
import { ProviderOpenerContext, type ProviderOpener } from './ProviderLink';
import {
  providerGroupPhysicalDeviceKey,
  withLocalProviderGroupAccounts,
  type ProviderGroupConfig,
  type ProviderGroupMember,
} from '../../../shared/providerGroup';
import type { SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import {
  isMergedRouteSource,
  modelGroupCandidateKey,
  modelGroupSourceKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSourceRoute,
  type ModelGroupTraceQuota,
} from '../../../shared/modelGroups';

const log = createLogger('ModelGroupsOverview');
const RECENT_ROWS = 10;

type CandidateRef = Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>;
type CandidateNames = ReturnType<typeof useModelGroupCandidateNames>;

/** 「最近的选择」里一条记录选中的来源；不是选中(沿用原来的)或记录不全时为 null。 */
function decisionCandidate(item: ModelGroupDecision): CandidateRef | null {
  return item.outcome === 'routed' && item.agentKind && item.providerId && item.model
    ? {
        agentKind: item.agentKind,
        providerId: item.providerId,
        model: item.model,
        ...(item.agentDeviceId ? { agentDeviceId: item.agentDeviceId } : {}),
        ...(item.accountId ? { accountId: item.accountId } : {}),
      }
    : null;
}

type NodeKind = 'route' | 'source' | 'computer' | 'via' | 'account';
interface MapNode {
  id: string;
  kind: NodeKind;
  name: string;
  /** 打开对应的路线；来源节点没有。 */
  open?: () => void;
  /** 打开时的读屏名称，如「打开路线：主力编程」。 */
  openLabel?: string;
  candidate?: CandidateRef;
  /**
   * 这一格的订阅余额(%)，每一层都写(2026-11-29 用户裁决，规则见 lib/quotaHeadline.ts)：账号是它最紧的那个窗口；
   * 下面还有格子的(路由、有几个账号的来源、电脑)是下面各格的平均；读不到的不写。
   */
  left?: number | null;
  /** 按量计费的本机连接：没有订阅余额，不写百分比，写「按量」。 */
  payg?: boolean;
  /**
   * 名字下面的第二行，名字那一行不被它挤得截断：来源不在这台电脑上时写它在哪(哪台电脑、谁的分享)；合并整个供应商的路由写
   * 「自动 · 4 个来源」(自动合成的才有「自动」，与自己建的同名路由分得开)；只并同名模型的来源写这条路由用它的几个模型。
   */
  detail?: string;
  /** 这一格是一整个供应商(合并整个供应商的路由的成员)，不是某个模型。 */
  provider?: boolean;
  /**
   * 这一格的余额只按这几个模型算：指定了模型的插件引擎来源是它那一个；只并同名模型的来源(别家的插件引擎，如 Anthropic 路由里的
   * Antigravity)是路由用到它的那几个。插件引擎的额度按模型分组，不这样算会被别的模型那一组拖低。
   */
  quotaModels?: { id: string; displayName: string }[];
  /**
   * 余额只按某几个模型算的格子(见 quotaModels)：它后面每个账号按这几个模型算各剩多少(账号格的 id → %)。悬停时账号格改写这个数，
   * 见 scopedAccountLeft。
   */
  scopedLeft?: Record<string, number>;
  /** 不按来源取图标时用的图标：账号、插件引擎。 */
  icon?: ReactNode;
  /**
   * 悬停时弹出的订阅余额卡(与状态栏和供应商页共用 QuotaHoverCard)，每一层都有：账号格是这个账号的完整余额卡，
   * 别的格子逐个列出它下面各格的余额(平均会盖住个别用完的)。
   */
  usageCard?: UsageCardAccount | null;
}
/** 不在任何合并路由里、自己有几个账号的本机供应商(含插件引擎)：画在「合并的供应商」那一段的最左一列，与合并的路由平级。 */
interface StandaloneProvider { providerId: string; name: string; icon: ReactNode }
/** 合并整个供应商的路由，连同它在每个模型上展开出的那些路由。 */
interface ProviderRouteView { route: ModelGroupSourceRoute; children: ModelGroupRoute[] }

const memberKey = (item: { agentDeviceId?: string; providerId: string; accountId?: string }) => modelGroupSourceKey(item);
/**
 * 关系图里一个成员格的身份。本机有几个账号的供应商在合并路由里按账号拆成了几个来源(每个账号可以单独开关、排先后)，
 * 图上仍是一个供应商一格，它在这条路由里的那几个账号画在账号那一列：同一个东西整张图只画一格。
 * `accounts`：这条路由点名了哪些账号，以及各账号是否被关掉。账号集合或开关不同的路由各画一格，
 * 避免把两条路由的可用账号合成并集，连线与余额都按各自的开关计算。
 */
const mapMemberKey = (item: { agentDeviceId?: string; providerId: string; accountId?: string }, accounts?: ReadonlyMap<string, boolean>) => {
  if (!item.accountId || item.agentDeviceId) return memberKey(item);
  const base = memberKey({ providerId: item.providerId });
  return accounts ? `${base}\u0001${[...accounts].sort(([a], [b]) => a.localeCompare(b)).map(([id, off]) => `${id}:${off ? 1 : 0}`).join('\u0001')}` : base;
};

/**
 * 读余量时要解析哪些路由：用户按模型排的每条都读；合并整个供应商的只挑刚好覆盖全部成员的几条展开(通常一两条)，
 * 不把几十个模型逐个解析一遍。
 */
function quotaProbes(userRoutes: readonly ModelGroupRoute[], providerRoutes: readonly ProviderRouteView[]): ModelGroupRoute[] {
  const probes = [...userRoutes];
  for (const { children } of providerRoutes) {
    const covered = new Set<string>();
    for (const child of children) {
      const fresh = child.candidates.filter((candidate) => !covered.has(memberKey(candidate)));
      if (fresh.length === 0) continue;
      for (const candidate of child.candidates) covered.add(memberKey(candidate));
      probes.push(child);
    }
  }
  return probes;
}
interface MapEdge { from: string; to: string; off?: boolean }

const nodeId = (kind: NodeKind, key: string) => `${kind}:${key}`;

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

/** 一份额度读数还剩多少；读不到或已过重置时刻时为 null。 */
function leftOf(quota: ModelGroupTraceQuota | null | undefined, now: number): number | null {
  if (!quota || (quota.resetAtMs !== null && quota.resetAtMs <= now)) return null;
  return Math.max(0, Math.min(100, Math.round(100 - quota.usedPercent)));
}

/**
 * 来源格子上的余量：先用此刻读到的额度(与「试一下」、新任务选路同一份)；读不到时退回最近一次选中它时记下的。
 */
function remainingFor(
  candidate: CandidateRef,
  live: ReadonlyMap<string, ModelGroupTraceQuota | null>,
  decisions: readonly ModelGroupDecision[],
  now: number,
): number | null {
  const key = modelGroupCandidateKey(candidate);
  const current = leftOf(live.get(key), now);
  if (current !== null) return current;
  const last = decisions.find((item) => {
    const picked = decisionCandidate(item);
    return !!picked && modelGroupCandidateKey(picked) === key;
  });
  return leftOf(last?.quota, now);
}

/**
 * 打开总览时读各条路线每个来源此刻的额度：与「试一下」同一个只看不选的解析(不推进轮流、不记录)。
 * 读两遍：先要手头已有的读数(立刻回来，打开就有数)，再照常读一遍(额度没读全时最多等两秒)把数换成新的。
 * 只在路线或来源变了时重读，不轮询。
 */
function useLiveSourceQuota(routes: readonly ModelGroupRoute[]): {
  quota: ReadonlyMap<string, ModelGroupTraceQuota | null>;
  names: ReadonlyMap<string, string>;
} {
  const [live, setLive] = useState<{
    quota: ReadonlyMap<string, ModelGroupTraceQuota | null>;
    names: ReadonlyMap<string, string>;
  }>(() => ({ quota: new Map(), names: new Map() }));
  const routesKey = routes
    .map((route) => `${route.id}\u0001${route.candidates.map((candidate) => modelGroupCandidateKey(candidate)).join('\u0002')}`)
    .join('\u0003');
  useEffect(() => {
    let cancelled = false;
    const ids = routesKey ? routesKey.split('\u0003').map((entry) => entry.split('\u0001')[0]) : [];
    let settled = false;
    const read = (cachedQuota: boolean) => Promise.all(ids.map((id) => window.electronAPI.modelGroups
      .resolve({ selection: { type: 'route', id }, dryRun: true, ...(cachedQuota ? { cachedQuota: true } : {}) })
      .catch((error: unknown) => { log.warn('model group source quota unavailable', error); return null; })))
      .then((results) => {
        // 手头的读数晚于新读数回来时不盖掉新的。
        if (cancelled || (cachedQuota && settled)) return;
        if (!cachedQuota) settled = true;
        const nextQuota = new Map<string, ModelGroupTraceQuota | null>();
        const nextNames = new Map<string, string>();
        for (const result of results) {
          for (const entry of result?.trace ?? []) {
            const key = modelGroupCandidateKey(entry);
            if (!nextQuota.get(key)) nextQuota.set(key, entry.quota ?? null);
            if (entry.sourceName && !nextNames.has(memberKey(entry))) {
              nextNames.set(memberKey(entry), entry.sourceName);
            }
          }
        }
        // 新读数里读不到的来源，沿用手头那份里有的：不让已经显示的数又消失。
        // 手头读数(cachedQuota)同样合并：改了来源以后，已经显示的百分比不先消失再出现(2026-11-26 排查)。
        setLive((previous) => {
          const mergedQuota = new Map(previous.quota);
          for (const [key, value] of nextQuota) if (value || !mergedQuota.get(key)) mergedQuota.set(key, value);
          const mergedNames = new Map(previous.names);
          for (const [key, value] of nextNames) mergedNames.set(key, value);
          return { quota: mergedQuota, names: mergedNames };
        });
      });
    void read(true);
    void read(false);
    return () => { cancelled = true; };
  }, [routesKey]);
  return live;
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

function MapNodeButton({ node, left, active, latest, enterDelayMs, nowMs, onHover, register, providers, paygLabel }: {
  node: MapNode;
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
        'relative z-[1] flex min-h-9 w-full min-w-0 items-center gap-2 rounded-lg border bg-[var(--settings-theme-card-bg)] px-2.5 text-left text-13 font-medium leading-[1.38] text-[var(--text-primary)] outline-none',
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
  if (!node.usageCard) return button;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{button}</Tooltip.Trigger>
      <Tooltip.Content
        ref={placeTip}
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
  );
}

function RelationMap({ userRoutes, providerRoutes, standalone, pools, providerGroups, providerName, providerIcon, payAsYouGo, decisions, liveQuota, liveNames, onOpenRoute, onOpenSourceRoute, providerOpener, namesOf }: {
  userRoutes: readonly ModelGroupRoute[];
  providerRoutes: readonly ProviderRouteView[];
  standalone: readonly StandaloneProvider[];
  /** 本机供应商 id → 它的账号池(读到的那些)。 */
  pools: ReadonlyMap<string, SubscriptionPoolView>;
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

  const { groups, computers, accounts, edges, parents, memberCells, nowMs } = useMemo(() => {
    const now = Date.now();
    const sources = new Map<string, MapNode>();
    const list: MapEdge[] = [];
    // 电脑与账号这两列上下两段共用：同一个账号、同一个供应商在同一台电脑上，整张图只画一格，被谁用到就从谁连过来
    // (2026-11-28 用户裁决：同一个账号被几条路由、几台电脑引用是常态，连线交叉是正常的；取代此前的「每一段各自一份」，
    // 也不改成「每条路由下各画一遍」的分组树)。
    const accounts = new Map<string, MapNode>();
    // 点供应商、它的电脑或账号，去「模型供应商」里它的详情(2026-11-28 用户裁决：账号、登录、用量与先后都在那一页管)。
    const openProvider = (source: { providerId: string; agentDeviceId?: string }, name: string): Pick<MapNode, 'open' | 'openLabel'> => {
      const open = providerOpener?.({ providerId: source.providerId, ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}) });
      return open ? { open, openLabel: t('modelGroups.overview.openProvider', { name }) } : {};
    };
    const openAccounts = (providerId: string, name: string) => openProvider({ providerId }, name);
    const computers = new Map<string, MapNode>();
    type Landing = { drawn: boolean; read: boolean };
    /** 最后一列的一格(账号，或组里的一个本机连接)；整张图里同一个只画一次，连线每次都接。 */
    const leaf = (from: string, key: string, make: () => Omit<MapNode, 'id' | 'kind'>, paused: boolean): MapNode => {
      let node = accounts.get(key);
      if (!node) {
        const made = make();
        // 账号格带它所属供应商的图标：两列共用以后，两个供应商里同名的账号(同一个邮箱登了两家)靠图标分得开，不用顺着线找。
        node = { id: nodeId('account', key), kind: 'account', ...made, icon: made.icon ?? <UserRound size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" /> };
        accounts.set(key, node);
      }
      // 暂停的照样画出来，连线用虚线，与路由里停用的来源同一种写法。
      list.push({ from, to: node.id, off: paused });
      return node;
    };
    /**
     * 这个本机供应商账号池里的账号接在 from 后面；有两个以上账号才画。`only`：只画路由点名的那几个账号
     * (账号 id → 在路由里是不是被关掉了)，这时一个也照画——那条路由就是只用它。
     */
    const addAccounts = (from: string, providerId: string, providerName: string, only?: ReadonlyMap<string, boolean>): Landing => {
      const pool = pools.get(providerId);
      if (!pool || (only ? !pool.accounts.some((account) => only.has(account.id)) : pool.accounts.length < 2)) return { drawn: false, read: false };
      let read = false;
      pool.accounts.forEach((account, index) => {
        if (only && !only.has(account.id)) return;
        const label = account.identity || t('providerGroup.member.accountFallback', { index: index + 1 });
        const node = leaf(from, `${providerId}\u0000${account.id}`, () => ({
          name: label,
          left: accountLeftPercent(account, t, now),
          usageCard: accountUsageCard(account, { providerName, label, t, nowMs: now, locale }),
          icon: providerIcon(providerId), ...openAccounts(providerId, providerName),
        }), account.paused || only?.get(account.id) === true);
        if (node.left != null) read = true;
      });
      return { drawn: true, read };
    };
    /** 组里同一台电脑上的几个连接(本机混在一个组里的几个账号连接，或同一个人从同一台电脑分享的几个)：各画一格。 */
    const addConnections = (from: string, groupId: string, groupName: string, items: readonly ProviderGroupMember[]): Landing => {
      let read = false;
      for (const member of items) {
        const node = leaf(from, `${groupId}\u0000${member.key}`, () => {
          const own = member.kind === 'local' ? pools.get(member.providerId) : undefined;
          // 这个连接自己只有一个账号时，余量就是那个账号的。
          const only = own?.accounts.length === 1 ? own.accounts[0] : undefined;
          const label = (member.kind === 'local' ? providerName(member.providerId) : null) ?? member.providerName ?? member.label ?? member.providerId;
          return {
            name: label,
            left: only ? accountLeftPercent(only, t, now) : null,
            usageCard: only ? accountUsageCard(only, { providerName: groupName, label, t, nowMs: now, locale }) : null,
            icon: (member.kind === 'local' ? providerIcon(member.providerId) : null) ?? providerIcon(groupId), ...openAccounts(groupId, groupName),
          };
        }, member.paused);
        if (node.left != null) read = true;
      }
      return { drawn: items.length > 0, read };
    };
    /**
     * 不分电脑、直接到账号的路径在电脑那一列占一个空位，线从空位里直穿过去：不从别的电脑格子后面穿过，看起来像连到了那台电脑。
     * 整张图都没有电脑这一列时，最后把空位去掉、线直接连到账号。
     */
    const vias = new Map<string, string>();
    const direct = (from: string, land: (at: string) => Landing): Landing => {
      const id = nodeId('via', from);
      const landed = land(id);
      if (!landed.drawn) return landed;
      computers.set(id, { id, kind: 'via', name: '' });
      vias.set(id, from);
      list.push({ from, to: id });
      return landed;
    };
    /**
     * 一个本机来源最后落到哪：它是几台电脑合成的组时先分到电脑(第三列)，再到那台电脑上的账号(第四列)；
     * 只有本机的几个账号时直接到账号。别的电脑上的账号读不到，只画到那台电脑(同一台上有几个分享来的账号时各画一格)。
     */
    const addLanding = (from: string, providerId: string, name: string): Landing => {
      const group = providerGroups[providerId];
      if (!group) return direct(from, (at) => addAccounts(at, providerId, name));
      const members = withLocalProviderGroupAccounts(group, providerId).members;
      const byDevice = new Map<string, ProviderGroupMember[]>();
      for (const member of members) {
        const key = providerGroupPhysicalDeviceKey(member);
        byDevice.set(key, [...(byDevice.get(key) ?? []), member]);
      }
      const local = members.filter((member) => member.kind === 'local');
      const localLanding = (at: string) => (local.length >= 2 ? addConnections(at, providerId, name, local) : addAccounts(at, providerId, name));
      if (byDevice.size < 2) return direct(from, localLanding);
      let read = false;
      for (const [device, items] of byDevice) {
        const key = `${providerId}\u0000${device}`;
        // 一格是「这个供应商在这台电脑上」：几条路由都用到这个供应商时共用，不同供应商在同一台电脑上各画各的
        // (它们背后的账号不同，合成一格会画出走不通的路)。
        let computer = computers.get(key);
        if (!computer) {
          const first = items[0]!;
          computer = {
            id: nodeId('computer', key), kind: 'computer',
            name: first.kind === 'local' ? t('providerGroup.member.local') : first.label || first.providerName || first.providerId,
            icon: <Monitor size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />, ...openAccounts(providerId, name),
          };
          computers.set(key, computer);
        }
        list.push({ from, to: computer.id, off: items.every((member) => member.paused) });
        const landed = items[0]!.kind === 'local' ? localLanding(computer.id)
          : items.length >= 2 ? addConnections(computer.id, providerId, name, items) : { drawn: false, read: false };
        if (landed.read) read = true;
      }
      return { drawn: true, read };
    };
    // 不在这台电脑上的来源：在哪(哪台电脑、谁的分享)写在第二行，名字那一行不再被位置挤得截断。
    // 读不到位置名字时(名字表里没有)仍写完整的一行，不丢掉「不在本机」这件事。
    const named = (candidate: CandidateRef, model?: string): Pick<MapNode, 'name' | 'detail'> => {
      // 点名了账号的来源，目录里只认得供应商：账号的名字用选路时读回来的那一份。
      const accountName = candidate.accountId ? liveNames.get(memberKey(candidate)) : undefined;
      const names = namesOf(candidate, accountName ? { sourceName: accountName } : undefined);
      const lead = model ? `${model} · ` : '';
      return names.location ? { name: `${lead}${names.sourceName}`, detail: names.location } : { name: `${lead}${names.sourceLabel}` };
    };
    const source = (candidate: CandidateRef) => {
      const key = modelGroupCandidateKey(candidate);
      const id = nodeId('source', key);
      if (!sources.has(key)) {
        const names = namesOf(candidate);
        sources.set(key, { id, kind: 'source', ...named(candidate, names.modelName), candidate, left: remainingFor(candidate, liveQuota, decisions, now) });
      }
      return id;
    };
    const routes: MapNode[] = userRoutes.map((route) => {
      const id = nodeId('route', route.id);
      for (const candidate of route.candidates) list.push({ from: id, to: source(candidate), off: candidate.off });
      return { id, kind: 'route', name: route.name, open: () => onOpenRoute(route.id), openLabel: t('modelGroups.overview.openRoute', { name: route.name }) };
    });
    // 按模型排的来源：余量是这个模型自己的那一份，账号画出来也照旧写着。每一格都能点进它的供应商(别处的也是)。
    for (const node of sources.values()) {
      const candidate = node.candidate!;
      Object.assign(node, openProvider(candidate, namesOf(candidate).sourceLabel));
      if (candidate.agentDeviceId) continue;
      const name = namesOf(candidate).sourceLabel;
      // 点名了账号的来源只连到那一个账号。
      if (candidate.accountId) direct(node.id, (at) => addAccounts(at, candidate.providerId, name, new Map([[candidate.accountId!, false]])));
      else addLanding(node.id, candidate.providerId, name);
    }
    // 合并整个供应商的路由：右边一个成员一格。同一个供应商在几条这样的路由里时共用一格。
    const members = new Map<string, MapNode>();
    // 成员格 → 路由点名的账号(账号 id → 在用到它的路由里是不是都被关掉了)。
    const memberAccounts = new Map<string, Map<string, boolean>>();
    // 路由格 + 路由里的一个来源 → 它画在哪个成员格上(「最近一次任务走的路」按它找)。
    const memberCells = new Map<string, string>();
    const providerNodes: MapNode[] = [];
    const parents = new Map<string, string>();
    for (const { route, children } of providerRoutes) {
      const id = nodeId('route', route.id);
      for (const child of children) parents.set(child.id, id);
      const off = new Set(route.sources.filter((item) => item.off).map(memberKey));
      // 只并同名模型的来源(别家的插件引擎)：在这条路由里单独画一格，不和它在别处的那一格共用——这里只算它的那几个模型。
      const sameOnly = new Set(route.sources.filter((item) => item.sameModelsOnly).map(memberKey));
      const routeCandidates = children.flatMap((child) => child.candidates);
      // 这条路由点名了每个本机供应商的哪几个账号。
      const routeAccounts = new Map<string, Map<string, boolean>>();
      for (const candidate of routeCandidates) {
        if (!candidate.accountId || candidate.agentDeviceId) continue;
        const provider = memberKey({ providerId: candidate.providerId });
        const accounts = routeAccounts.get(provider) ?? new Map<string, boolean>();
        accounts.set(candidate.accountId, off.has(memberKey(candidate)) && accounts.get(candidate.accountId) !== false);
        routeAccounts.set(provider, accounts);
      }
      const cellKey = (item: CandidateRef) => mapMemberKey(item, routeAccounts.get(memberKey({ providerId: item.providerId })));
      const seen = new Set<string>();
      for (const candidate of routeCandidates) {
        const sourceKey = memberKey(candidate);
        if (seen.has(sourceKey)) continue;
        seen.add(sourceKey);
        const same = sameOnly.has(sourceKey);
        const key = same ? `same\u0000${route.id}\u0000${sourceKey}` : cellKey(candidate);
        const whole: CandidateRef = same || key === sourceKey
          ? candidate
          : { agentKind: candidate.agentKind, providerId: candidate.providerId, model: candidate.model };
        const inCell = (item: CandidateRef) => (same ? memberKey(item) === sourceKey : !sameOnly.has(memberKey(item)) && cellKey(item) === key);
        if (candidate.accountId && key !== sourceKey) {
          const picked = memberAccounts.get(key) ?? new Map<string, boolean>();
          picked.set(candidate.accountId, off.has(sourceKey) && picked.get(candidate.accountId) !== false);
          memberAccounts.set(key, picked);
        }
        if (!members.has(key)) {
          // 余量取这个成员读到的几份里最紧的一份：有的额度只管某个模型。
          const readings = routeCandidates
            .filter(inCell)
            .map((item) => remainingFor(item, liveQuota, decisions, now))
            .filter((value): value is number => value !== null);
          const label = named(whole);
          const used = same ? children.filter((child) => child.candidates.some((item) => memberKey(item) === sourceKey)) : [];
          members.set(key, {
            id: nodeId('source', `provider\u0000${key}`), kind: 'source', ...label, candidate: whole, provider: true,
            left: readings.length > 0 ? Math.min(...readings) : null,
            // 第二行写明这条路由只用它的几个模型(在哪台电脑上照旧写在前面)。
            ...(same ? {
              detail: [label.detail, t('modelGroups.sources.sameModelsCount', { count: used.length })].filter(Boolean).join(' · '),
              quotaModels: used.flatMap((child) => child.candidates.filter((item) => memberKey(item) === sourceKey)
                .map((item) => ({ id: item.model, displayName: child.name }))),
            } : {}),
          });
        }
        list.push({ from: id, to: members.get(key)!.id, off: off.has(sourceKey) });
        memberCells.set(`${id}\u0000${sourceKey}`, members.get(key)!.id);
      }
      // 图标用这一家自己的成员的：只并同名模型的来源被拖到最前面时，这一格仍是这一家的样子。
      const first = routeCandidates.find((item) => !sameOnly.has(memberKey(item))) ?? routeCandidates[0];
      providerNodes.push({
        // 合并整个供应商的路由用第一个成员的品牌图标，一眼和按模型排的路由分开。
        id, kind: 'route', name: route.name, ...(first ? { candidate: first } : {}),
        // 自动合成的写明「自动」：与自己建的同名路由(都叫 Antigravity)分得开。
        // 第二行写合了几个来源(2026-11-29 用户裁决：对合并的供应商，有意义的是合了几个来源；写模型数让人以为它是模型列表)。
        // 数的与路由列表那一行、路由详情里的行数相同：没关掉的来源，本机按账号拆开的每个账号各算一个。
        detail: [...(route.auto ? [t('modelGroups.sources.autoTag')] : []),
          t('modelGroups.sourceCount', { count: route.sources.filter((item) => !item.off).length })].join(' · '),
        ...(onOpenSourceRoute ? { open: () => onOpenSourceRoute(route.id) } : {}),
        openLabel: t('modelGroups.overview.openRoute', { name: route.name }),
      });
    }
    for (const [key, node] of members) {
      const candidate = node.candidate!;
      Object.assign(node, openProvider(candidate, namesOf(candidate).sourceLabel));
      if (candidate.agentDeviceId) continue;
      const picked = memberAccounts.get(key);
      if (picked) direct(node.id, (at) => addAccounts(at, candidate.providerId, node.name, picked));
      else addLanding(node.id, candidate.providerId, node.name);
    }
    // 不在任何合并路由里的、自己有几个账号的供应商：放在最左一列，与合并的路由平级；来源那一列它没有可分的，占一个空位让线直穿。
    // 在某条路由里被取消参与的成员也算(与路由列表同一条规则)：它在那条路由里仍画着(虚线)，这里再单独占一格，两边连到同一组账号。
    for (const item of standalone) {
      const id = nodeId('route', `standalone\u0000${item.providerId}`);
      const via = nodeId('via', `source\u0000${id}`);
      if (!addLanding(via, item.providerId, item.name).drawn) continue;
      providerNodes.push({ id, kind: 'route', name: item.name, provider: true, icon: item.icon, ...openAccounts(item.providerId, item.name) });
      members.set(via, { id: via, kind: 'via', name: '' });
      list.push({ from: id, to: via });
    }
    // 一台电脑都没画出来：不需要电脑这一列，空位去掉，线直接从来源连到账号。
    const anyComputer = [...computers.values()].some((node) => node.kind === 'computer');
    let edgesOut = list;
    if (!anyComputer) {
      computers.clear();
      edgesOut = list.filter((edge) => !vias.has(edge.to)).map((edge) => (vias.has(edge.from) ? { ...edge, from: vias.get(edge.from)! } : edge));
    }
    // 同一格被几处用到时，后面那一段(电脑 → 账号)每次都会再接一遍：同一条线只留一条(都暂停才算暂停)。
    const unique = new Map<string, MapEdge>();
    for (const edge of edgesOut) {
      const key = `${edge.from}>${edge.to}`;
      const known = unique.get(key);
      unique.set(key, known ? { ...known, off: !!known.off && !!edge.off } : edge);
    }
    // 每一层都写订阅余额、都有悬停卡片(2026-11-29 用户裁决，规则见 lib/quotaHeadline.ts)。从右往左算：账号是它自己的数；
    // 下面还有格子的(有几个账号的来源、电脑、路由)是下面各格的平均，关掉或暂停的那几条线不算；下面没有可读的数时，
    // 用它自己读到的那一份(不在本机的来源、没有账号池的连接：选路时读到的余额)。空位只是让线直穿，算的时候看穿过去。
    const all = new Map<string, MapNode>();
    for (const node of [...routes, ...providerNodes, ...sources.values(), ...members.values(), ...computers.values(), ...accounts.values()]) all.set(node.id, node);
    const below = new Map<string, MapEdge[]>();
    for (const edge of unique.values()) below.set(edge.from, [...(below.get(edge.from) ?? []), edge]);
    /** 这一格下面真正的格子(看穿空位)，连同那条线是不是关着。 */
    const membersOf = (id: string, off = false): { node: MapNode; off: boolean }[] => (below.get(id) ?? []).flatMap((edge) => {
      const node = all.get(edge.to);
      if (!node) return [];
      const closed = off || !!edge.off;
      return node.kind === 'via' ? membersOf(node.id, closed) : [{ node, off: closed }];
    });
    const settled = new Map<string, number | null>();
    const leftAt = (id: string): number | null => {
      if (settled.has(id)) return settled.get(id) ?? null;
      const node = all.get(id);
      const parts = membersOf(id).filter((item) => !item.off).map((item) => leftAt(item.node.id));
      const value = averageRemainingPercent(parts) ?? node?.left ?? null;
      settled.set(id, value);
      return value;
    };
    // 只有一个账号的本机连接不画账号格：它那一格就写这个账号的数，卡片也是这个账号的。按量计费的本机连接先标出来。
    for (const node of [...sources.values(), ...members.values()]) {
      const candidate = node.candidate;
      if (node.kind === 'source' && candidate && !candidate.agentDeviceId && candidate.agentKind !== 'acp') node.payg = payAsYouGo(candidate.providerId);
      if (node.kind !== 'source' || !candidate || candidate.agentDeviceId || (below.get(node.id)?.length ?? 0) > 0) continue;
      const pool = pools.get(candidate.providerId);
      const only = candidate.accountId ? pool?.accounts.find((account) => account.id === candidate.accountId)
        : pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
      if (!only) continue;
      const providerLabel = providerName(candidate.providerId) ?? node.name;
      node.left = accountLeftPercent(only, t, now);
      node.usageCard = accountUsageCard(only, { providerName: providerLabel, label: only.identity || providerLabel, t, nowMs: now, locale });
    }
    // 指定了模型的插件引擎来源(如 Gemini 4 Neon · Antigravity)：引擎的额度按模型分组，这一格按它那个模型所在的一组算，
    // 逐个账号列在卡片里——账号格自己写的是它几组里最紧的，直接取平均会被别的模型那一组拖低。
    // 合并路由里只并同名模型的那一格同理：按路由用到它的那几个模型算，几组里取最紧的。
    for (const node of [...sources.values(), ...members.values()]) {
      const candidate = node.candidate;
      if (!candidate || candidate.agentKind !== 'acp' || candidate.agentDeviceId) continue;
      const models = node.quotaModels ?? (node.provider ? [] : [{ id: candidate.model, displayName: namesOf(candidate).modelName }]);
      if (models.length === 0) continue;
      const every = (pools.get(candidate.providerId)?.accounts ?? [])
        .map((account, index) => ({
          account, name: account.identity || t('providerGroup.member.accountFallback', { index: index + 1 }),
          left: tightestRemainingPercent(models.map((model) => accountLeftPercent(account, t, now, model))),
        }))
        .filter((row) => row.left != null && (!candidate.accountId || row.account.id === candidate.accountId));
      // 悬停这一格时账号格改写的数：暂停的账号也给(它那一格照样画着)，算这一格自己的平均时不算它。
      node.scopedLeft = Object.fromEntries(every.map((row) => [nodeId('account', `${candidate.providerId}\u0000${row.account.id}`), row.left!]));
      const rows = every.filter((row) => !row.account.paused);
      if (rows.length === 0) continue;
      const value = averageRemainingPercent(rows.map((row) => row.left));
      settled.set(node.id, value);
      node.usageCard = {
        title: node.name,
        ...(rows.length >= 2 && value != null ? { identity: t('modelGroups.overview.balance.average', { percent: value }) } : {}),
        windows: rows.map((row) => ({ key: row.account.id, title: row.name, showRemaining: true, window: { utilization: 100 - row.left! } })),
      };
    }
    for (const node of all.values()) {
      if (node.kind === 'via') continue;
      const own = node.left ?? null;
      node.left = leftAt(node.id);
      if (node.usageCard) continue;
      const title = node.detail && node.kind !== 'route' ? `${node.name} · ${node.detail}` : node.name;
      const parts = membersOf(node.id);
      const label = (item: MapNode) => (item.detail && item.kind !== 'route' ? `${item.name} · ${item.detail}` : item.name);
      if (parts.length === 0) {
        // 下面没有格子：有读数就写这一个数，没有就说明为什么没有。
        node.usageCard = {
          title,
          windows: own != null
            ? [{ key: 'left', title: t('modelGroups.overview.balance.left'), showRemaining: true, window: { utilization: 100 - own } }]
            : [],
          ...(own == null ? { emptyText: t(node.payg ? 'modelGroups.overview.balance.paygNote' : 'modelGroups.overview.balance.unreadable') } : {}),
        };
        continue;
      }
      const note = (item: { node: MapNode; off: boolean }) => t('modelGroups.overview.balance.memberNote', {
        name: label(item.node),
        note: t(item.off ? 'modelGroups.overview.balance.off'
          : item.node.payg ? 'modelGroups.overview.balance.paygNote' : 'modelGroups.overview.balance.unreadable'),
      });
      // 成员的数按算好的那一份(leftAt)，不看它格子上此刻的值：这一轮里排在后面的格子还没写回去。
      const readable = parts.filter((item) => !item.off && leftAt(item.node.id) != null);
      node.usageCard = {
        title,
        // 一格下面只有一个成员时，平均就是它自己，不再写一遍。
        ...(readable.length >= 2 && node.left != null ? { identity: t('modelGroups.overview.balance.average', { percent: node.left }) } : {}),
        windows: readable.map((item) => ({
          key: item.node.id, title: label(item.node), showRemaining: true, window: { utilization: 100 - leftAt(item.node.id)! },
        })),
        details: parts.filter((item) => item.off || leftAt(item.node.id) == null).map(note),
        ...(readable.length === 0 ? { emptyText: t('modelGroups.overview.balance.unreadable') } : {}),
      };
    }
    return {
      // 两种都有时各自写明是哪一种；只有一种时左边仍写「路由」。
      groups: [
        { key: 'model', title: providerNodes.length > 0 ? t('modelGroups.kinds.byModel') : t('modelGroups.routes'), routes,
          sources: withEngineWhenAmbiguous([...sources.values()]) },
        { key: 'provider', title: routes.length > 0 ? t('modelGroups.kinds.byProvider') : t('modelGroups.routes'), routes: providerNodes,
          sources: [...members.values()] },
      ].filter((group) => group.routes.length > 0 || group.sources.length > 0),
      computers: [...computers.values()],
      accounts: [...accounts.values()],
      edges: [...unique.values()],
      parents,
      memberCells,
      nowMs: now,
    };
  }, [userRoutes, providerRoutes, standalone, pools, providerGroups, providerName, providerIcon, payAsYouGo, decisions, liveQuota, liveNames, namesOf, onOpenRoute, onOpenSourceRoute, providerOpener, t, locale]);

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
  }, [measure, groups, computers, accounts]);

  const withComputers = computers.length > 0;
  const withAccounts = accounts.length > 0;
  const related = useMemo(() => (hovered ? relatedNodes(hovered, edges) : null), [hovered, edges]);
  const scoped = useMemo(() => {
    if (!hovered) return null;
    const nodes = new Map<string, MapNode>();
    for (const node of [...groups.flatMap((group) => [...group.routes, ...group.sources]), ...computers, ...accounts]) nodes.set(node.id, node);
    return scopedAccountLeft(hovered, edges, nodes);
  }, [hovered, edges, groups, computers, accounts]);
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
    if (edges.some((edge) => edge.from === group && edge.to === end)) {
      out.add(group);
      out.add(end);
    }
    return out;
  }, [decisions, edges, parents, memberCells]);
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
  for (const node of [...groups.flatMap((group) => group.sources), ...computers]) {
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

  const column = (key: string, title: string, nodes: readonly MapNode[], columnIndex: number) => (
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
          />
        )))}
        {/* 只有来源那一列写「还没有」：其余几列为空是这一段没有那一层。 */}
        {nodes.length === 0 && key === 'sources' && (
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
        // 电脑那一列名字短(本机、Mac mini)，给窄一点，把宽度留给来源和账号。
        withComputers && withAccounts ? 'grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)_minmax(0,0.6fr)_minmax(0,1fr)] gap-x-8'
          : withComputers || withAccounts ? 'grid-cols-[minmax(0,0.9fr)_minmax(0,1.2fr)_minmax(0,1fr)] gap-x-10'
            : 'grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-x-12',
      )}
    >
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
      {/* 左边两列(路由、来源)按「自定义路由」「合并的供应商」分成上下两段；右边的电脑、账号两列两段共用，各只有一列。 */}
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
            {column('sources', t('modelGroups.overview.columnSources'), group.sources, 1)}
          </div>
        ))}
      </div>
      {withComputers && column('computers', t('modelGroups.overview.columnComputers'), computers, 2)}
      {withAccounts && column('accounts', t('modelGroups.overview.columnAccounts'), accounts, withComputers ? 3 : 2)}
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

/** 同一个模型经不同引擎各算一个来源：名字相同时补上引擎名，否则两格分不清。 */
function withEngineWhenAmbiguous(nodes: MapNode[]): MapNode[] {
  // 名字与所在位置都相同才算分不清(位置写在第二行)。
  const keyOf = (node: MapNode) => `${node.name}\u0000${node.detail ?? ''}`;
  const seen = new Map<string, number>();
  for (const node of nodes) seen.set(keyOf(node), (seen.get(keyOf(node)) ?? 0) + 1);
  return nodes.map((node) => (node.candidate && !node.provider && (seen.get(keyOf(node)) ?? 0) > 1
    ? {
        ...node,
        name: `${node.name} · ${
          node.candidate.agentKind === 'acp'
            ? node.candidate.providerId
            : agentOptionOf(node.candidate.agentKind).label
        }`,
      }
    : node));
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
  const userRoutes = useMemo(() => config.routes.filter((route) => !route.parent), [config]);
  // 隐藏了的不画；一个模型都展开不出来的(成员都没连上)也不画。路由下不显示的模型照样算：它只是选择器里不列，
  // 成员照样是这条路由的来源——不然把模型都关掉显示，这条路由和它的成员就从图上消失了。
  const providerRoutes = useMemo(() => (config.sourceRoutes ?? []).filter((route) => !route.hidden)
    .map((route) => ({ route, children: config.routes.filter((child) => child.parent?.id === route.id) }))
    .filter((item) => item.children.length > 0), [config]);
  // 关系图与「最近的选择」共用一份名字：本机看本机目录，别的电脑或分享来的看那里的目录并写上位置。
  const candidates = useMemo(() => [
    ...config.routes.flatMap((route) => route.candidates),
    ...(decisions ?? []).flatMap((item) => decisionCandidate(item) ?? []),
  ], [config, decisions]);
  const namesOf = useModelGroupCandidateNames(candidates);
  const probes = useMemo(() => quotaProbes(userRoutes, providerRoutes), [userRoutes, providerRoutes]);
  const live = useLiveSourceQuota(probes);

  // 账号那一列：只读这台电脑上可能有几个账号的供应商(账号池管着的、或已核实两个以上登录的，以及支持账号的插件引擎)。
  const { providers } = useProviders();
  const engines = usePluginEngines();
  const providerGroups = useLocalProviderGroups();
  const localUsable = useMemo(() => providers.filter((provider) => provider.connected && !provider.suspended && !provider.removed
    && !provider.subscriptionPoolAlias), [providers]);
  const localPooled = useMemo(() => localUsable.filter((provider) => !!provider.subscriptionAccountPool
    || (provider.subscriptionAccountKeys?.length ?? 0) >= 2), [localUsable]);
  const providerName = useCallback((id: string) => providers.find((provider) => provider.id === id)?.name ?? null, [providers]);
  const payAsYouGo = useCallback((id: string) => isPayAsYouGoProvider(providers.find((provider) => provider.id === id)), [providers]);
  const pooledEngines = useMemo(() => engines.filter((engine) => engine.accounts && !engine.suspended), [engines]);
  const providerIcon = useCallback((id: string): ReactNode => {
    const provider = providers.find((item) => item.id === id);
    if (provider) {
      return <ProviderMark providerId={provider.id} name={provider.name} routing={provider.routing} logoKind={provider.logoKind} customIcon={provider.customIcon}
        colorClass="text-[var(--text-primary)]" withMargin={false} dense />;
    }
    const engine = engines.find((item) => item.providerId === id);
    return engine ? <PluginEngineIcon size={14} iconDataUrl={engine.iconDataUrl} className="text-[var(--text-primary)]" /> : null;
  }, [providers, engines]);
  const poolIds = useMemo(() => [...localPooled.map((provider) => provider.id), ...pooledEngines.map((engine) => engine.providerId)], [localPooled, pooledEngines]);
  const pools = useProviderAccountPools(poolIds);
  // 与路由列表里单个供应商那几行同一个范围(ModelGroupsAutoRoutes.tsx 的 ProviderAllocationRows)：不是任何没隐藏的合并路由里
  // 正在参与的本机成员。插件引擎同样(主干 2026-11 起插件引擎也会并进路由)。账号不足两个的在图里自然不画。
  const standalone = useMemo((): StandaloneProvider[] => {
    const inRoute = new Set((config.sourceRoutes ?? []).filter((route) => !route.hidden)
      .flatMap((route) => route.sources.filter((source) => isMergedRouteSource(source) && !source.agentDeviceId).map((source) => source.providerId)));
    return [
      // 有几个账号的，或建了组(几台电脑、几个账号连接)的。
      ...localUsable.filter((provider) => !inRoute.has(provider.id) && (localPooled.includes(provider) || !!providerGroups[provider.id]))
        .map((provider) => ({ providerId: provider.id, name: provider.name, icon: providerIcon(provider.id) })),
      ...pooledEngines.filter((engine) => !inRoute.has(engine.providerId))
        .map((engine) => ({ providerId: engine.providerId, name: engine.name, icon: providerIcon(engine.providerId) })),
    ];
  }, [localUsable, localPooled, pooledEngines, providerGroups, providerIcon, config.sourceRoutes]);
  // 组里至少有两处可分(两台电脑或两个连接)，或账号池里有两个以上账号，图上才有东西可画。
  const standaloneShown = standalone.some((item) => {
    const group = providerGroups[item.providerId];
    return (group ? withLocalProviderGroupAccounts(group, item.providerId).members.length >= 2 : false)
      || (pools.get(item.providerId)?.accounts.length ?? 0) >= 2;
  });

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
        <RelationMap userRoutes={userRoutes} providerRoutes={providerRoutes} standalone={standalone} pools={pools} providerGroups={providerGroups} providerName={providerName}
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
