/**
 * 智能路由里「谁连到谁、各剩多少」这一份数据：设置里的关系图(components/settings/ModelGroupsOverview.tsx)画的是它，
 * 模型选择器左栏和右下角用量指示器在选的是路由或有几个账号的供应商时写的那个混合余额也从它取(2026-11-30 用户裁决：
 * 各处都显示混合的余额，哪个账号快用完由路由去换，用户不用关心)——同一套算法，三处的数字才对得上。
 * 这里只有数据与计算：读哪些来源(useRelationGraphData)、怎么连、每一格剩多少(buildRelationGraph)；怎么画在各自的界面里。
 * 规则见 docs/product-rules/model-groups.md §3.5 与 lib/quotaHeadline.ts。
 */
import type { RouteTraces } from './sourceAvailability';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { Monitor, UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { earliestExpiringPerAccount, windowsRemainingPercent } from '@cindy/maker-shared/mixed-balance';
import {
  computeWeightedQuotaPool,
  memberRecoveryTargetPercent,
  poolRecoveryTargetPercent,
  type QuotaPoolMemberInput,
  type QuotaPoolWindow,
  type WeightedQuotaPoolResult,
} from '@cindy/maker-shared/quota-pool-math';
import { capacityPlanLabel } from '@cindy/maker-shared/subscription-capacity';
import { verifiedCodexQuota, verifiedQuotaMember } from './verifiedCodexQuota';
import { verifiedPluginQuota } from './verifiedPluginQuota';

import { agentOptionOf } from '@/components/new-chat/agentOptions';
import type { ProviderOpener } from '@/components/settings/ProviderLink';
import type { UsageCardAccount, UsageCardExpiring } from '@/components/status/usageCardModel';
import { useModelGroupCandidateNames } from '@/features/model-groups/modelGroupsClient';
import {
  accountLeftPercent,
  accountResetSoon,
  accountUsageCard,
  remoteAccountPoolKey,
  shareAccountLeftPercent,
  shareAccountQuotaWindows,
  shareAccountUsageCard,
  useProviderAccountPools,
  useRemoteProviderAccountPools,
  useShareQuotaAccounts,
  type RemoteAccountPoolTarget,
  type ShareQuotaView,
} from '@/features/model-groups/providerAccountPools';
import { useLocalProviderGroups } from '@/features/provider-group/useLocalProviderGroups';
import { usePluginEngines } from '@/hooks/usePluginEngines';
import { useLiveQuotaForeground } from '@/hooks/useLiveQuotaForeground';
import { useProviders } from '@/hooks/useProviders';
import { createLogger } from '@/lib/logger';
import { averageRemainingPercent, tightestRemainingPercent } from '@/lib/quotaHeadline';
import type { PluginQuotaModelRef } from '@cindy/maker-shared/plugin-engine-quota';

import type { ModelGroupDecision } from '../../../shared/modelGroupDecisions';
import {
  isMergedRouteSource,
  modelGroupCandidateKey,
  modelGroupSourceKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSource,
  type ModelGroupSourceRoute,
  type ModelGroupTraceEntry,
  type ModelGroupTraceQuota,
} from '../../../shared/modelGroups';
import {
  providerGroupPhysicalDeviceKey,
  withLocalProviderGroupAccounts,
  type ProviderGroupConfig,
  type ProviderGroupMember,
} from '../../../shared/providerGroup';
import { isPayAsYouGoProvider } from '../../../shared/providerQuotaSource';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import { isSubscriptionProvider, isUnusedDefaultAccount, type SubscriptionAccountView, type SubscriptionPoolView } from '../../../shared/subscriptionAccounts';

const log = createLogger('relationGraph');

export type CandidateRef = Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId' | 'merged'>;
export type CandidateNames = ReturnType<typeof useModelGroupCandidateNames>;

/** 「最近的选择」里一条记录选中的来源；不是选中(沿用原来的)或记录不全时为 null。 */
export function decisionCandidate(item: ModelGroupDecision): CandidateRef | null {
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

export type NodeKind = 'route' | 'source' | 'via' | 'account';
export interface MapNode {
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
   * 下面还有格子的(路由、有几个账号的来源)是下面各格的平均；读不到的不写。
   */
  left?: number | null;
  /** Verified windows and independent members behind this balance (for parent route aggregation). */
  quotaParts?: ReadonlyMap<string, number>;
  /** Underlying subscription members for flat capacity-weighted aggregation & recovery forecasting. */
  poolMembers?: readonly QuotaPoolMemberInput[];
  /** Unified capacity-weighted quota summary & recovery forecast for this node. */
  poolSummary?: WeightedQuotaPoolResult | null;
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
  /**
   * 这一格里快重置了、照现在的速度还用不完的账号(accountResetSoon)：账号格是它自己，别的格子是它下面在用的各格里的那几个。
   * 混合余额的界面上只为这件事提醒用户。没有时不带。
   */
  resetSoon?: ResetSoonAccount[];
  /** 按模型算的格子(自定义路由来源 / 引用合并供应商的某一模型)自己的「尽情用」列表，不回退到下面账号格的全账号列表。 */
  scopedResetSoon?: ResetSoonAccount[];
  /**
   * 这一格引用的是下面「合并的供应商」里的哪一格(那一格的 id)：自定义路由里把合并的供应商的一个模型整体当一个来源的那一行
   * (2026-12-01 用户裁决)。线接到那一格上；数字与悬停卡片按被引用的那个模型算。
   */
  sameAs?: string;
}
/** 一个快重置、还没用完的账号：是谁(账号格的名字)、那份额度还剩多少、什么时候重置。卡片里就按这一份写。 */
export type ResetSoonAccount = UsageCardExpiring;
/** 不在任何合并路由里、自己有几个账号的本机供应商(含插件引擎)，以及未合入整家路由的共享插件引擎：画在「合并的供应商」那一段的最左一列，与合并的路由平级。 */
export interface StandaloneProvider {
  providerId: string;
  name: string;
  /** 别人分享来的独立插件引擎：不在本机，点开进它的分享详情，有多个共享账号时展开到账号列。 */
  agentDeviceId?: string;
  /** 分享来源说明(如「来自 Magi 的分享」)。 */
  location?: string;
  /** 共享插件引擎自带图标。 */
  iconDataUrl?: string;
  /** 合并供应商展开到某个模型后只剩这一个本机供应商时，点名参与该模型的几个账号及其开关。 */
  pickedAccounts?: ReadonlyMap<string, boolean>;
}
/** 合并整个供应商的路由，连同它在每个模型上展开出的那些路由。 */
export interface ProviderRouteView { route: ModelGroupSourceRoute; children: ModelGroupRoute[] }

export function visibleProviderRoutes(config: ModelGroupsConfig): ProviderRouteView[] {
  // 隐藏了的不画；一个模型都展开不出来的(成员都没连上)也不画。路由下不显示的模型照样算：它只是选择器里不列，
  // 成员照样是这条路由的来源——不然把模型都关掉显示，这条路由和它的成员就从图上消失了。
  return (config.sourceRoutes ?? []).filter((route) => !route.hidden)
    .map((route) => ({ route, children: config.routes.filter((child) => child.parent?.id === route.id) }))
    .filter((item) => item.children.length > 0);
}

export const memberKey = (item: { agentDeviceId?: string; providerId: string; accountId?: string }) => modelGroupSourceKey(item);
/**
 * 关系图里一个成员格的身份。本机有几个账号的供应商在合并路由里按账号拆成了几个来源(每个账号可以单独开关、排先后)，
 * 图上仍是一个供应商一格，它在这条路由里的那几个账号画在账号那一列：同一个东西整张图只画一格。
 * `accounts`：这条路由点名了哪些账号，以及各账号是否被关掉。账号集合或开关不同的路由各画一格，
 * 避免把两条路由的可用账号合成并集，连线与余额都按各自的开关计算。
 */
export const mapMemberKey = (item: { agentDeviceId?: string; providerId: string; accountId?: string }, accounts?: ReadonlyMap<string, boolean>) => {
  if (!item.accountId || item.agentDeviceId) return memberKey(item);
  const base = memberKey({ providerId: item.providerId });
  return accounts ? `${base}\u0001${[...accounts].sort(([a], [b]) => a.localeCompare(b)).map(([id, off]) => `${id}:${off ? 1 : 0}`).join('\u0001')}` : base;
};

/**
 * 读余量时要解析哪些路由：用户按模型排的每条都读；合并整个供应商的只挑刚好覆盖全部成员的几条展开(通常一两条)，
 * 不把几十个模型逐个解析一遍。
 */
export function quotaProbes(userRoutes: readonly ModelGroupRoute[], providerRoutes: readonly ProviderRouteView[]): ModelGroupRoute[] {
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
export interface MapEdge {
  from: string;
  to: string;
  off?: boolean;
  unavailable?: string;
  /**
   * 引用合并的供应商的那一格(from，在自定义路由的来源那一列)接到下面「合并的供应商」里的那一格(to，在最左一列)：
   * to 在 from 的左边，线从 to 的右边缘画到 from 的左边缘，走两列之间的空当。之后怎么分到账号，看 to 自己连出去的线，不再画一遍。
   */
  back?: boolean;
  /**
   * 仅 back 边使用：这一格引用的模型在合并的供应商(to)里实际用到的成员格 id。
   * 悬停到这条路上时只顺着这些成员继续高亮，不把不支持该模型的成员(如只借了其它同名模型的 Antigravity)和它的账号连带亮起。
   */
  scopedMembers?: readonly string[];
  /**
   * 仅 back 边使用：当某个本机多账号成员格在这一模型下只用其中一部分账号时，记录它实际用到的账号格 id(成员格 id → 账号格 id[])。
   */
  scopedMemberAccounts?: Readonly<Record<string, readonly string[]>>;
}

export const nodeId = (kind: NodeKind, key: string) => `${kind}:${key}`;

export function mapEdgeKey(edge: Pick<MapEdge, 'from' | 'to'>): string {
  return `${edge.from}>${edge.to}`;
}

interface EdgeScope {
  key: string;
  ownerId: string;
  members: ReadonlySet<string>;
  memberAccounts?: Readonly<Record<string, ReadonlySet<string>>>;
}

function scopeFromEdge(edge: MapEdge): EdgeScope | null {
  if (!edge.back || !edge.scopedMembers) return null;
  const memberAccounts = edge.scopedMemberAccounts
    ? Object.fromEntries(Object.entries(edge.scopedMemberAccounts).map(([memberId, ids]) => [memberId, new Set(ids)]))
    : undefined;
  return {
    key: mapEdgeKey(edge),
    ownerId: edge.to,
    members: new Set(edge.scopedMembers),
    ...(memberAccounts ? { memberAccounts } : {}),
  };
}

function forwardAllowed(edge: MapEdge, scope: EdgeScope | null): boolean {
  if (!scope) return true;
  if (edge.from === scope.ownerId) return scope.members.has(edge.to);
  const allowedAccounts = scope.memberAccounts?.[edge.from];
  if (allowedAccounts) return allowedAccounts.has(edge.to);
  return true;
}

/**
 * 从一个节点沿连线只向前、只向后各走到头：返回与它同在一条有效路径上的节点和边。
 * 经过「引用合并供应商某一模型」的回连(edge.back)时，只顺着该模型实际支持的成员与账号继续走；
 * 反向从成员或账号回溯到合并供应商时，也只高亮实际用到该成员/账号的模型引用，不把不支持该模型的成员或路由连带亮起。
 */
export function relatedGraph(id: string, edges: readonly MapEdge[]): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set([id]);
  const activeEdges = new Set<string>();
  const outgoing = new Map<string, MapEdge[]>();
  const incoming = new Map<string, MapEdge[]>();
  for (const edge of edges) {
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
    incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge]);
  }

  const fwdQueue: Array<{ at: string; scope: EdgeScope | null }> = [{ at: id, scope: null }];
  const fwdSeen = new Set<string>([`${id}\u0000`]);
  while (fwdQueue.length > 0) {
    const { at, scope } = fwdQueue.shift()!;
    for (const edge of outgoing.get(at) ?? []) {
      if (!forwardAllowed(edge, scope)) continue;
      const nextScope = scopeFromEdge(edge) ?? scope;
      const stateKey = `${edge.to}\u0000${nextScope?.key ?? ''}`;
      activeEdges.add(mapEdgeKey(edge));
      nodes.add(edge.to);
      if (fwdSeen.has(stateKey)) continue;
      fwdSeen.add(stateKey);
      fwdQueue.push({ at: edge.to, scope: nextScope });
    }
  }

  const bwdQueue: Array<{ at: string; viaMember: string | null; viaAccount: string | null }> = [
    { at: id, viaMember: null, viaAccount: null },
  ];
  const bwdSeen = new Set<string>([`${id}\u0000\u0000`]);
  while (bwdQueue.length > 0) {
    const { at, viaMember, viaAccount } = bwdQueue.shift()!;
    for (const edge of incoming.get(at) ?? []) {
      if (edge.back && edge.scopedMembers && viaMember) {
        if (!edge.scopedMembers.includes(viaMember)) continue;
        const allowedAccounts = edge.scopedMemberAccounts?.[viaMember];
        if (viaAccount && allowedAccounts && !allowedAccounts.includes(viaAccount)) continue;
      }
      let nextViaMember = viaMember;
      let nextViaAccount = viaAccount;
      if (edge.back) {
        nextViaMember = null;
        nextViaAccount = null;
      } else if (at.startsWith('account:')) {
        nextViaAccount = at;
      } else if (at.startsWith('source:')) {
        nextViaMember = at;
      }
      const stateKey = `${edge.from}\u0000${nextViaMember ?? ''}\u0000${nextViaAccount ?? ''}`;
      activeEdges.add(mapEdgeKey(edge));
      nodes.add(edge.from);
      if (bwdSeen.has(stateKey)) continue;
      bwdSeen.add(stateKey);
      bwdQueue.push({ at: edge.from, viaMember: nextViaMember, viaAccount: nextViaAccount });
    }
  }

  return { nodes, edges: activeEdges };
}

/**
 * 悬停一格时，它后面的账号格写哪个数(2026-11-30 用户反馈：选中 Antigravity 的 Claude 那一格，卡片里写的是 Claude 那一组的
 * 余额，右边亮起来的账号格写的却还是几组里最紧的 Gemini 那一组，对不上)：从悬停的这一格往后走，到一个账号的每条路都经过
 * 「只按某几个模型算」的格子时，账号格改写按那几个模型算的数(经过几个这样的格子取最紧的)；只要有一条路不经过这样的格子
 * (整个引擎那一格、账号自己)，仍写它平时的数。不悬停时都写平时的数。
 */
export function scopedAccountLeft(id: string, edges: readonly MapEdge[], nodes: ReadonlyMap<string, MapNode>): Map<string, number> {
  const next = new Map<string, MapEdge[]>();
  for (const edge of edges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge]);
  const reached = new Map<string, { scopes: Set<string>; whole: boolean }>();
  const visited = new Set<string>();
  const walk = (at: string, leftScope: string | null, edgeScope: EdgeScope | null) => {
    const key = `${at}\u0000${leftScope ?? ''}\u0000${edgeScope?.key ?? ''}`;
    if (visited.has(key)) return;
    visited.add(key);
    const node = nodes.get(at);
    // 已带着具体模型引用范围(edgeScope)进入合并供应商时，保留该引用节点按单模型算好的 scopedLeft，不被成员格更宽的多模型 scopedLeft 覆盖。
    const within = edgeScope && leftScope ? leftScope : (node?.scopedLeft ? at : leftScope);
    if (node?.kind === 'account') {
      const entry = reached.get(at) ?? { scopes: new Set<string>(), whole: false };
      if (within) entry.scopes.add(within);
      else entry.whole = true;
      reached.set(at, entry);
      return;
    }
    for (const edge of next.get(at) ?? []) {
      if (!forwardAllowed(edge, edgeScope)) continue;
      walk(edge.to, within, scopeFromEdge(edge) ?? edgeScope);
    }
  };
  walk(id, null, null);
  const out = new Map<string, number>();
  for (const [account, entry] of reached) {
    if (entry.whole) continue;
    const left = tightestRemainingPercent([...entry.scopes].map((scope) => nodes.get(scope)?.scopedLeft?.[account]));
    if (left != null) out.set(account, left);
  }
  return out;
}


/** 一份额度读数还剩多少；读不到或已过重置时刻时为 null。 */
export function leftOf(quota: ModelGroupTraceQuota | null | undefined, now: number): number | null {
  if (!quota || (quota.resetAtMs !== null && quota.resetAtMs <= now)) return null;
  return Math.max(0, Math.min(100, Math.round(100 - quota.usedPercent)));
}

/**
 * 打开总览时读各条路线每个来源此刻的额度：与「试一下」同一个只看不选的解析(不推进轮流、不记录)。
 * 读两遍：先要手头已有的读数(立刻回来，打开就有数)，再照常读一遍(额度没读全时最多等两秒)把数换成新的。
 * 只在路线或来源变了时重读，不轮询。任务右下角传 `passive`：只取已有快照，不续期整份额度采集；
 * 它用到的订阅账号另走定向读取，`refreshKey` 在一轮结束后重读那些账号。
 */
export interface LiveSourceQuota {
  quota: ReadonlyMap<string, ModelGroupTraceQuota | null>;
  names: ReadonlyMap<string, string>;
  traces: RouteTraces;
}

export function useLiveSourceQuota(routes: readonly ModelGroupRoute[], refreshKey: unknown = null, passive = false, collectTraces = false): LiveSourceQuota {
  const [live, setLive] = useState<LiveSourceQuota>(() => ({ quota: new Map(), names: new Map(), traces: new Map() }));
  const routesKey = routes
    .map((route) => `${route.id}\u0001${route.candidates.map((candidate) => modelGroupCandidateKey(candidate)).join('\u0002')}`)
    .join('\u0003');
  const foreground = useLiveQuotaForeground(routesKey.length > 0);
  useEffect(() => {
    let cancelled = false;
    const ids = routesKey ? routesKey.split('\u0003').map((entry) => entry.split('\u0001')[0]) : [];
    let settled = false;
    // 这份读数只是辅助显示：读不了(宿主没有这个接口、调用抛错)就当读不到，不能让用到它的界面(模型选择器)跟着坏掉。
    const api = window.electronAPI?.modelGroups;
    if (!api?.resolve || ids.length === 0 || !foreground) return undefined;
    const invalidated = new Set<string>();
    const deviceKeys = new Map<string, Set<string>>();
    const deviceRoutes = new Map<string, Set<string>>();
    for (const route of routes) {
      for (const candidate of route.candidates) {
        if (!candidate.agentDeviceId) continue;
        const routes = deviceRoutes.get(candidate.agentDeviceId) ?? new Set<string>();
        routes.add(route.id);
        deviceRoutes.set(candidate.agentDeviceId, routes);
      }
    }
    const revisions = new Map<string, number>();
    const offPresence = window.electronAPI?.deviceLink?.onPresenceChanged?.(({ deviceId, online }) => {
      const affected = deviceRoutes.get(deviceId);
      if (!affected || cancelled) return;
      if (online) {
        if (invalidated.delete(deviceId) && !passive) void read(false, deviceId, [...affected]);
        return;
      }
      invalidated.add(deviceId);
      revisions.set(deviceId, (revisions.get(deviceId) ?? 0) + 1);
      const keys = deviceKeys.get(deviceId);
      if (!keys?.size) return;
      setLive((previous) => {
        const quota = new Map(previous.quota);
        for (const key of keys) quota.delete(key);
        return { ...previous, quota, traces: new Map([...previous.traces].map(([id, entries]) => [id, entries.filter(entry => entry.agentDeviceId !== deviceId)])) };
      });
    });
    const read = (cachedQuota: boolean, device?: string, routeIds = ids) => {
      const started = new Map(revisions);
      return Promise.all(routeIds.map((id) => Promise.resolve()
      .then(() => api.resolve({ selection: { type: 'route', id }, dryRun: true, ...(cachedQuota ? { cachedQuota: true } : {}), ...(passive ? { passiveQuota: true } : {}) }))
      .catch((error: unknown) => { log.warn('model group source quota unavailable', error); return null; })))
      .then((results) => {
        // 手头的读数晚于新读数回来时不盖掉新的。
        if (cancelled || (cachedQuota && settled)) return;
        if (!cachedQuota) settled = true;
        const nextQuota = new Map<string, ModelGroupTraceQuota | null>();
        const nextNames = new Map<string, string>();
        const nextTraces = new Map<string, ModelGroupTraceEntry[]>();
        for (const [index, result] of results.entries()) {
          const entries: ModelGroupTraceEntry[] = [];
          const record = collectTraces && !(result?.outcome === 'routed' && result.exceptions?.some(exception => exception.viaRouteName));
          if (collectTraces) nextTraces.set(routeIds[index]!, entries);
          for (const entry of result?.trace ?? []) {
            const key = modelGroupCandidateKey(entry);
            if (entry.agentDeviceId) {
              if ((device && device !== entry.agentDeviceId) || invalidated.has(entry.agentDeviceId) ||
                started.get(entry.agentDeviceId) !== revisions.get(entry.agentDeviceId)) continue;
              const keys = deviceKeys.get(entry.agentDeviceId) ?? new Set<string>();
              keys.add(key);
              deviceKeys.set(entry.agentDeviceId, keys);
            } else if (device) continue;
            if (record) entries.push(entry);
            // An own computer's cached OpenAI trace has no observation time.
            // Wait for its normal read before including that fallback in a live balance.
            const ownRemoteCodex = entry.agentKind === 'codex' && entry.agentDeviceId && !isProviderShareAgentDeviceId(entry.agentDeviceId);
            if ((!ownRemoteCodex || (!cachedQuota && entry.why !== 'unavailable')) && !nextQuota.get(key)) {
              nextQuota.set(key, entry.quota ?? null);
            }
            if (entry.sourceName && !nextNames.has(memberKey(entry))) {
              nextNames.set(memberKey(entry), entry.sourceName);
            }
          }
        }
        // 每轮只展示宿主这次给出的额度，离线或读取失败的来源不能沿用上次的百分比。
        setLive((previous) => {
          const traces = device ? new Map(previous.traces) : new Map(nextTraces);
          for (const [id, entries] of nextTraces) {
            const kept = previous.traces.get(id)?.filter(entry => device
              ? entry.agentDeviceId !== device
              : entry.agentDeviceId && !invalidated.has(entry.agentDeviceId) && started.get(entry.agentDeviceId) !== revisions.get(entry.agentDeviceId));
            if (device || kept?.length) traces.set(id, [...(kept ?? []), ...entries]);
          }
          const mergedNames = new Map(previous.names);
          for (const [key, value] of nextNames) mergedNames.set(key, value);
          if (device) {
            if (started.get(device) !== revisions.get(device) || invalidated.has(device)) return previous;
            const quota = new Map(previous.quota);
            for (const key of deviceKeys.get(device) ?? []) quota.delete(key);
            for (const [key, value] of nextQuota) quota.set(key, value);
            return { quota, traces, names: mergedNames };
          }
          // A reconnect may finish before a read started while the device was offline.
          for (const changedDevice of revisions.keys()) {
            if (!invalidated.has(changedDevice) && started.get(changedDevice) !== revisions.get(changedDevice)) {
              for (const key of deviceKeys.get(changedDevice) ?? []) {
                if (previous.quota.has(key)) nextQuota.set(key, previous.quota.get(key) ?? null);
              }
            }
          }
          return { quota: nextQuota, traces, names: mergedNames };
        });
      });
    };
    void read(true);
    if (!passive) void read(false);
    return () => { cancelled = true; offPresence?.(); };
  }, [routesKey, refreshKey, foreground, passive, collectTraces]);
  return live;
}


/** 别人的一个分享最多画几个不记名账号格：对方是大的电脑组时账号可以很多，图上只画前几个。 */
export const SHARE_ACCOUNT_CELLS = 12;

/** 同一个模型经不同引擎各算一个来源：名字相同时补上引擎名，否则两格分不清。 */
export function withEngineWhenAmbiguous(nodes: MapNode[]): MapNode[] {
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


/** buildRelationGraph 要的全部输入：路由、各处读回来的账号与额度、名字和图标、点了去哪。 */
export interface RelationGraphInput {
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
  /** 本机一个供应商(或插件引擎)的图标；不认识时为 null。只要数字的调用方给一个返回 null 的。 */
  providerIcon(id: string, iconDataUrl?: string): ReactNode;
  /** 本机这个连接是不是按量计费(没有订阅余额可读)。 */
  payAsYouGo(id: string, agent: Exclude<ModelGroupCandidate['agentKind'], 'acp'>): boolean;
  decisions: readonly ModelGroupDecision[];
  liveQuota: ReadonlyMap<string, ModelGroupTraceQuota | null>;
  liveNames: ReadonlyMap<string, string>;
  onOpenRoute(id: string): void;
  onOpenSourceRoute?(id: string): void;
  /** 这个来源在「模型供应商」里有没有详情可看：有就返回打开它的函数(ProviderLink.tsx)。 */
  providerOpener: ProviderOpener | null;
  namesOf: CandidateNames;
  t: TFunction;
  locale: string | undefined;
  /** 指定了具体模型(任务右下角用量指示器、引用合并供应商的某一模型)时，各账号与分享额度按这个模型的窗口算，不拿全账号综合数。 */
  availability?: {
    candidate(route: ModelGroupRoute, candidate: ModelGroupCandidate): string | null | undefined;
    source(source: ModelGroupSource): string | null | undefined;
  };
  scopedModel?: PluginQuotaModelRef | null;
}

export interface RelationGraphGroup {
  key: string;
  title: string;
  routes: MapNode[];
  sources: MapNode[];
}
export interface RelationGraphResult {
  groups: RelationGraphGroup[];
  accounts: MapNode[];
  edges: MapEdge[];
  nowMs: number;
}

/** 把路由、来源、账号连成一张图，并算出每一格的余额与悬停卡片。纯计算：同样的输入给出同样的图。 */
export function buildRelationGraph(input: RelationGraphInput): RelationGraphResult {
    const {
      userRoutes, providerRoutes, standalone, shareQuota, providerGroups, providerName, providerIcon, payAsYouGo,
      liveQuota, liveNames, namesOf, onOpenRoute, onOpenSourceRoute, providerOpener, t, locale, scopedModel = null,
    } = input;
    const now = Date.now();
    const accountPools = [...input.pools.values(), ...input.remotePools.values()];
    const resolveCodexQuota = verifiedCodexQuota(accountPools);
    const resolvePluginQuota = verifiedPluginQuota(accountPools);
    const normalizePools = (source: ReadonlyMap<string, SubscriptionPoolView>) => new Map(
      Array.from(source, ([key, pool]) => [key, {
        ...pool, accounts: pool.accounts.map((account) => resolvePluginQuota(resolveCodexQuota(account))),
      }] as const),
    );
    const pools = normalizePools(input.pools);
    const remotePools = normalizePools(input.remotePools);
    const sources = new Map<string, MapNode>();
    const list: MapEdge[] = [];
    // 账号这一列上下两段共用：同一个账号整张图只画一格，被谁用到就从谁连过来
    // (2026-11-28 用户裁决：同一个账号被几条路由、几台电脑引用是常态，连线交叉是正常的；取代此前的「每一段各自一份」，
    // 也不改成「每条路由下各画一遍」的分组树)。
    const accounts = new Map<string, MapNode>();
    // 点供应商、它的电脑或账号，去「模型供应商」里它的详情(2026-11-28 用户裁决：账号、登录、用量与先后都在那一页管)。
    const openProvider = (source: { providerId: string; agentDeviceId?: string }, name: string): Pick<MapNode, 'open' | 'openLabel'> => {
      const open = providerOpener?.({ providerId: source.providerId, ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}) });
      return open ? { open, openLabel: t('modelGroups.overview.openProvider', { name }) } : {};
    };
    const openAccounts = (providerId: string, name: string) => openProvider({ providerId }, name);
    type Landing = { drawn: boolean; read: boolean };
    /** 一个账号格带的「快重置还没用完」：暂停的账号不提醒(用户自己停的)。key 在最后按格子的 id 补上。 */
    const resetSoonOf = (
      account: SubscriptionAccountView | undefined, name: string, model: PluginQuotaModelRef | null = scopedModel,
    ): Pick<MapNode, 'resetSoon'> => {
      const soon = account && !account.paused ? accountResetSoon(account, now, model) : null;
      return soon ? { resetSoon: [{ key: '', name, ...soon }] } : {};
    };
    /** 最后一列的一格(账号，或组里的一个本机连接)；整张图里同一个只画一次，连线每次都接。 */
    const leaf = (from: string, key: string, make: () => Omit<MapNode, 'id' | 'kind'>, paused: boolean, unavailable?: string): MapNode => {
      let node = accounts.get(key);
      if (!node) {
        const made = make();
        const id = nodeId('account', key);
        // 这一格自己的那份配额用格子的 id：占比和「尽情用」的那一份都按 id 对上，不靠显示名猜(两个账号可以同名)。
        const poolMembers = made.poolMembers?.length === 1 ? [{ ...made.poolMembers[0]!, id }] : made.poolMembers;
        // 账号格带它所属供应商的图标：两列共用以后，两个供应商里同名的账号(同一个邮箱登了两家)靠图标分得开，不用顺着线找。
        node = { id, kind: 'account', ...made, ...(poolMembers ? { poolMembers } : {}), icon: made.icon ?? <UserRound size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" /> };
        accounts.set(key, node);
      }
      // 暂停的照样画出来，连线用虚线，与路由里停用的来源同一种写法。
      list.push({ from, to: node.id, off: paused, unavailable });
      return node;
    };
    /**
     * 这个本机供应商账号池里的账号接在 from 后面；有两个以上账号才画。`only`：只画路由点名的那几个账号
     * (账号 id → 在路由里是不是被关掉了)，这时一个也照画——那条路由就是只用它。
     */
    const addAccounts = (from: string, providerId: string, providerName: string, only?: ReadonlyMap<string, boolean>, allOff = false): Landing => {
      const pool = pools.get(providerId);
      if (!pool || (only ? !pool.accounts.some((account) => only.has(account.id)) : pool.accounts.length < 2)) return { drawn: false, read: false };
      let read = false;
      pool.accounts.forEach((account, index) => {
        if (only && !only.has(account.id)) return;
        const routeOff = allOff || only?.get(account.id) === true;
        const reason = !routeOff && input.availability
          ? input.availability.source({ providerId, accountId: account.id }) ?? (account.paused ? t('settings.remoteControl.v2.providers.status.paused') : undefined)
          : undefined;
        const node = leaf(from, `${providerId}\u0000${account.id}`, accountCell(providerId, providerName, account, index),
          routeOff || account.paused, reason ?? undefined);
        if (node.left != null) read = true;
      });
      return { drawn: true, read };
    };
    const accountFamilyOf = (providerId: string, account: SubscriptionAccountView): string =>
      account.usage?.claude ? 'claude'
        : account.usage?.codex ? 'codex'
          : providerId;
    const tightestModelOf = (account: SubscriptionAccountView, models: readonly PluginQuotaModelRef[]) => {
      let tightest: { model: PluginQuotaModelRef; left: number } | null = null;
      for (const model of models) {
        const left = accountLeftPercent(account, t, now, model);
        if (left !== null && (!tightest || left < tightest.left)) tightest = { model, left };
      }
      return tightest;
    };
    const poolMemberForAccount = (
      id: string,
      providerId: string,
      account: SubscriptionAccountView,
      label: string,
      model?: PluginQuotaModelRef | null,
    ): QuotaPoolMemberInput => ({
      id,
      dedupeKey: verifiedQuotaMember(account, model, now) ?? account.accountKey ?? null,
      name: label,
      family: accountFamilyOf(providerId, account),
      plan: capacityPlanLabel(accountFamilyOf(providerId, account), account),
      usage: account.usage ?? null,
      capacity: account.capacity ?? null,
      model: model ?? null,
      off: account.paused,
      payAsYouGo: Boolean(account.apiKey),
      hasCreditsBackup: Boolean(account.usage?.codex?.credits?.hasCredits || account.usage?.codex?.credits?.unlimited),
    });
    const shareWindowsOf = (account: ShareQuotaView['accounts'][number], models: readonly PluginQuotaModelRef[]): QuotaPoolWindow[] =>
      shareAccountQuotaWindows(account, now, models)
        .map((w) => ({
          remainingPercent: w.remainingPercent,
          resetsAtMs: w.resetsAt,
          windowMinutes: w.windowMinutes && w.windowMinutes > 0 ? w.windowMinutes : w.kind === 'session' ? 300 : 10_080,
          kind: w.kind,
          label: w.label,
          groupKey: models.length === 1 ? '' : undefined,
        }));
    const poolMemberForShare = (
      id: string,
      family: string,
      name: string,
      account: ShareQuotaView['accounts'][number],
      models: readonly PluginQuotaModelRef[],
    ) => ({ id, name, family, windows: shareWindowsOf(account, models) });

    /**
     * 同一个登录(同一份配额)整张图只画一格：自己另一台电脑上读到的账号与本机某个账号是同一个(账号指纹相同)时，线连到本机
     * 那一格；两台别的电脑上是同一个登录时共用先画出来的那一格。认的是宿主核实过的账号指纹，不靠邮箱猜。
     */
    const sameLogin = new Map<string, { key: string; make: () => Omit<MapNode, 'id' | 'kind'> }>();
    const accountCell = (providerId: string, providerLabel: string, account: SubscriptionAccountView, index: number,
      where?: { agentDeviceId: string; location?: string; iconDataUrl?: string }) => () => {
      const label = account.label?.trim() || account.identity || t('providerGroup.member.accountFallback', { index: index + 1 });
      const left = accountLeftPercent(account, t, now, scopedModel);
      const key = verifiedQuotaMember(account, scopedModel, now);
      const memberId = `${where?.agentDeviceId ?? 'local'}\u0000${providerId}\u0000${account.id}`;
      return {
        name: label,
        // 只在别的电脑上有的登录：第二行写它在哪台电脑上。
        ...(where?.location ? { detail: where.location } : {}),
        left,
        ...(key && left != null ? { quotaParts: new Map([[key, left]]) } : {}),
        poolMembers: [poolMemberForAccount(memberId, providerId, account, label, scopedModel)],
        usageCard: accountUsageCard(account, { providerName: providerLabel, label, t, nowMs: now, locale }),
        ...resetSoonOf(account, label),
        icon: providerIcon(providerId, where?.iconDataUrl),
        ...(where ? openProvider({ providerId, agentDeviceId: where.agentDeviceId }, providerLabel) : openAccounts(providerId, providerLabel)),
      };
    };
    for (const [providerId, pool] of pools) {
      pool.accounts.forEach((account, index) => {
        if (account.accountKey && !sameLogin.has(account.accountKey)) {
          sameLogin.set(account.accountKey, { key: `${providerId}\u0000${account.id}`, make: accountCell(providerId, providerName(providerId) ?? providerId, account, index) });
        }
      });
    }
    /**
     * 自己的另一台电脑上这个供应商的账号接在 from 后面(2026-11-30 用户要求：共享的电脑下也要看得到对应的账号)。那台电脑上
     * 只有一个账号也画——用户要看的就是它登的是哪个账号。读不到(离线、旧版本、别人分享来的)就不画，仍只到那台电脑。
     */
    const addRemoteAccounts = (from: string, agentDeviceId: string, providerId: string, providerLabel: string, location?: string, allOff = false, iconDataUrl?: string): Landing => {
      const listed = (remotePools.get(remoteAccountPoolKey({ deviceId: agentDeviceId, providerId }))?.accounts ?? [])
        .map((account, index) => ({ account, index }))
        .filter(({ account }) => !isUnusedDefaultAccount(account));
      if (listed.length === 0) return { drawn: false, read: false };
      let read = false;
      for (const { account, index } of listed) {
        const own = {
          key: `${agentDeviceId}\u0000${providerId}\u0000${account.id}`,
          make: accountCell(providerId, providerLabel, account, index, {
            agentDeviceId,
            location,
            ...(iconDataUrl ? { iconDataUrl } : {}),
          }),
        };
        const cell = (account.accountKey ? sameLogin.get(account.accountKey) : undefined) ?? own;
        if (account.accountKey && cell === own) sameLogin.set(account.accountKey, own);
        const node = leaf(from, cell.key, cell.make, allOff || !!account.paused);
        if (node.left != null) read = true;
      }
      return { drawn: true, read };
    };
    /**
     * 别人分享来的来源后面的账号(2026-11-30 用户裁决：可以画出来)：对方的账号是谁读不到，只有对方开放「查看剩余额度」时带过来的
     * 不记名额度，一个账号一份——画成「账号 1」「账号 2」，各写各的余额。对方只有一个账号时这一格自己就是它，不另画；
     * 没开放、离线或读不到时也不画。一个分享最多画 SHARE_ACCOUNT_CELLS 格。
     */
    const addShareAccounts = (from: string, candidate: CandidateRef, shareId: string, providerLabel: string, location?: string): Landing => {
      const view = shareQuota.get(shareId);
      if (!view || view.accounts.length < 2) return { drawn: false, read: false };
      let read = false;
      view.accounts.slice(0, SHARE_ACCOUNT_CELLS).forEach((account, index) => {
        const label = t('providerShare.insights.account', { number: index + 1 });
        const shareMemberId = `${candidate.agentDeviceId}\u0000${candidate.providerId}\u0000#${index}`;
        const member = poolMemberForShare(shareMemberId, candidate.providerId, label, account, scopedModel ? [scopedModel] : []);
        const shareLeft = windowsRemainingPercent(member.windows);
        const node = leaf(from, shareMemberId, () => ({
          name: label,
          ...(location ? { detail: location } : {}),
          left: shareLeft,
          poolMembers: [member],
          usageCard: shareAccountUsageCard(account, { title: `${providerLabel} · ${label}`, t }),
          ...openProvider(candidate, providerLabel),
        }), false);
        if (node.left != null) read = true;
      });
      return { drawn: true, read };
    };
    /** 一个不在本机的来源后面的账号：自己的另一台电脑上的(含插件引擎)读得到是谁；别人分享来的(含共享插件引擎)只有不记名的额度。 */
    const addRemoteLanding = (from: string, candidate: CandidateRef): Landing => {
      if (!candidate.agentDeviceId) return { drawn: false, read: false };
      const names = namesOf(candidate);
      const shareId = providerShareIdOfAgentDeviceId(candidate.agentDeviceId);
      if (shareId) return addShareAccounts(from, candidate, shareId, names.sourceName, names.location);
      return addRemoteAccounts(
        from,
        candidate.agentDeviceId,
        candidate.providerId,
        names.sourceName,
        names.location,
        false,
        names.pluginEngine?.iconDataUrl,
      );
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
            left: only ? accountLeftPercent(only, t, now, scopedModel) : null,
            usageCard: only ? accountUsageCard(only, { providerName: groupName, label, t, nowMs: now, locale }) : null,
            ...resetSoonOf(only, label),
            icon: (member.kind === 'local' ? providerIcon(member.providerId) : null) ?? providerIcon(groupId), ...openAccounts(groupId, groupName),
          };
        }, member.paused);
        if (node.left != null) read = true;
      }
      return { drawn: items.length > 0, read };
    };
    /**
     * 一个本机来源最后落到哪。没有「电脑」这一列(2026-11-30 用户裁决，取代 11-27 的按层加列：别的电脑本来就是画在来源那一列的，
     * 组里再单独一列电脑是同一样东西的第二种画法)：它是几台电脑合成的组时，每台电脑上的账号直接接在它后面，不在本机的账号
     * 第二行写它在哪台电脑。读不到账号的那台电脑(离线、版本较旧、别人分享来的)在账号那一列占一格，写电脑的名字；
     * 同一台上有几个分享来的账号时各画一格。组里暂停的电脑，它那几条线画虚线。
     */
    const addLanding = (from: string, providerId: string, name: string): Landing => {
      const group = providerGroups[providerId];
      if (!group) return addAccounts(from, providerId, name);
      const members = withLocalProviderGroupAccounts(group, providerId).members;
      const byDevice = new Map<string, ProviderGroupMember[]>();
      for (const member of members) {
        const key = providerGroupPhysicalDeviceKey(member);
        byDevice.set(key, [...(byDevice.get(key) ?? []), member]);
      }
      const local = members.filter((member) => member.kind === 'local');
      const localLanding = (off = false) => (local.length >= 2 ? addConnections(from, providerId, name, local) : addAccounts(from, providerId, name, undefined, off));
      if (byDevice.size < 2) return localLanding();
      let read = false;
      for (const [device, items] of byDevice) {
        const first = items[0]!;
        const off = items.every((member) => member.paused);
        const where = first.kind === 'local' ? t('providerGroup.member.local') : first.label || first.providerName || first.providerId;
        let landed = first.kind === 'local' ? localLanding(off)
          : items.length >= 2 ? addConnections(from, providerId, name, items)
            : first.kind === 'device' && first.agentDeviceId
              ? addRemoteAccounts(from, first.agentDeviceId, first.providerId, name, where, off)
              : { drawn: false, read: false };
        if (!landed.drawn) {
          // 这台电脑上没有账号可画：占一格写电脑的名字。本机只有一个账号时，这一格就写那个账号的数。
          const only = first.kind === 'local' && pools.get(providerId)?.accounts.length === 1 ? pools.get(providerId)!.accounts[0] : undefined;
          const node = leaf(from, `${providerId}\u0000computer\u0000${device}`, () => ({
            name: where,
            left: only ? accountLeftPercent(only, t, now, scopedModel) : null,
            usageCard: only ? accountUsageCard(only, { providerName: name, label: only.identity || where, t, nowMs: now, locale }) : null,
            ...resetSoonOf(only, only?.identity || where),
            icon: <Monitor size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />, ...openAccounts(providerId, name),
          }), off);
          landed = { drawn: true, read: node.left != null };
        }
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
    const isMetered = (candidate: CandidateRef) => !candidate.agentDeviceId && candidate.agentKind !== 'acp'
      && payAsYouGo(candidate.providerId, candidate.agentKind);
    const source = (candidate: CandidateRef) => {
      const key = modelGroupCandidateKey(candidate);
      const id = nodeId('source', key);
      if (!sources.has(key)) {
        const names = namesOf(candidate);
        sources.set(key, { id, kind: 'source', ...named(candidate, names.modelName), candidate, payg: isMetered(candidate), left: leftOf(liveQuota.get(key), now) });
      }
      return id;
    };
    // 引用合并的供应商的那一行(candidate.merged)：在自定义路由的来源那一列占一格，写「模型 · 合并的供应商的名字」，
    // 再接到下面「合并的供应商」里的那一格上——之后分到哪个成员、哪个账号看那一格，这里不再画一遍，数字也是同一个。
    // 那条合并的供应商已经不在(被隐藏、成员都断开)时照它记着的那个真实成员画。
    const owners = new Map(providerRoutes.map((item) => [item.route.id, item]));
    const references = new Map<string, MapNode & { merged: NonNullable<CandidateRef['merged']> }>();
    const referenceTargets = new Map<string, { owner: ProviderRouteView; child?: ModelGroupRoute }>();
    const placed = new Map<string, number>();
    const reference = (candidate: CandidateRef & { merged: NonNullable<CandidateRef['merged']> }) => {
      const key = modelGroupCandidateKey(candidate);
      const id = nodeId('source', key);
      if (!references.has(key)) {
        const owner = owners.get(candidate.merged.id)!;
        const child = owner.children.find((item) => (item.parent?.model ?? item.id) === candidate.merged.model);
        const { merged, ...member } = candidate;
        const activeSourceCount = (child ? child.candidates : owner.route.sources).filter((item) => !item.off).length;
        references.set(key, {
          id, kind: 'source', merged, candidate: member, sameAs: nodeId('route', owner.route.id),
          name: `${child?.name ?? namesOf(member).modelName} · ${owner.route.name}`,
          detail: [t('modelGroups.settings.routeTypeProvider'), t('modelGroups.sourceCount', { count: activeSourceCount })].join(' · '),
          ...(onOpenSourceRoute ? { open: () => onOpenSourceRoute(owner.route.id), openLabel: t('modelGroups.overview.openRoute', { name: owner.route.name }) } : {}),
        });
        referenceTargets.set(id, { owner, ...(child ? { child } : {}) });
        placed.set(id, placed.size);
      }
      return id;
    };
    const routes: MapNode[] = userRoutes.map((route) => {
      const id = nodeId('route', route.id);
      for (const candidate of route.candidates) {
        const merged = candidate.merged && owners.has(candidate.merged.id) ? candidate.merged : null;
        const to = merged ? reference({ ...candidate, merged }) : source(candidate);
        if (!placed.has(to)) placed.set(to, placed.size);
        list.push({ from: id, to, off: candidate.off, unavailable: candidate.off ? undefined : input.availability?.candidate(route, candidate) || undefined });
      }
      return { id, kind: 'route', name: route.name, open: () => onOpenRoute(route.id), openLabel: t('modelGroups.overview.openRoute', { name: route.name }) };
    });
    // 按模型排的来源：余量是这个模型自己的那一份，账号画出来也照旧写着。每一格都能点进它的供应商(别处的也是)。
    for (const node of sources.values()) {
      const candidate = node.candidate!;
      Object.assign(node, openProvider(candidate, namesOf(candidate).sourceLabel));
      if (candidate.agentDeviceId) {
        addRemoteLanding(node.id, candidate);
        continue;
      }
      const name = namesOf(candidate).sourceLabel;
      // 点名了账号的来源只连到那一个账号。
      if (candidate.accountId) addAccounts(node.id, candidate.providerId, name, new Map([[candidate.accountId!, false]]));
      else addLanding(node.id, candidate.providerId, name);
    }
    // 合并整个供应商的路由：右边一个成员一格。同一个供应商在几条这样的路由里时共用一格。
    const members = new Map<string, MapNode>();
    // 成员格 → 路由点名的账号(账号 id → 在用到它的路由里是不是都被关掉了)。
    const memberAccounts = new Map<string, Map<string, boolean>>();
    // 合并路由 id → 把这条路由下某个候选映到主图成员格 id(及本机按账号拆开时的账号格 id)，供模型引用边记录实际支持的成员范围。
    const ownerResolvers = new Map<string, (candidate: CandidateRef) => { memberId: string; accountNodeId?: string }>();
    const providerNodes: MapNode[] = [];
    for (const { route, children } of providerRoutes) {
      const id = nodeId('route', route.id);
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
      ownerResolvers.set(route.id, (candidate: CandidateRef) => {
        const sourceKey = memberKey(candidate);
        const same = sameOnly.has(sourceKey);
        const key = same ? `same\u0000${route.id}\u0000${sourceKey}` : cellKey(candidate);
        const memberId = nodeId('source', `provider\u0000${key}`);
        const accountNodeId = !candidate.agentDeviceId && candidate.accountId && key !== sourceKey
          ? nodeId('account', `${candidate.providerId}\u0000${candidate.accountId}`)
          : undefined;
        return { memberId, ...(accountNodeId ? { accountNodeId } : {}) };
      });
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
        const memberId = nodeId('source', `provider\u0000${key}`);
        if (candidate.accountId && key !== sourceKey) {
          const picked = memberAccounts.get(memberId) ?? new Map<string, boolean>();
          picked.set(candidate.accountId, off.has(sourceKey) && picked.get(candidate.accountId) !== false);
          memberAccounts.set(memberId, picked);
        }
        const cellCandidates = routeCandidates.filter(inCell);
        const metered = cellCandidates.length > 0 && cellCandidates.every(isMetered);
        const existing = members.get(key);
        if (existing) {
          existing.payg = existing.payg === true && metered;
        } else {
          // 余量取这个成员读到的几份里最紧的一份：有的额度只管某个模型。
          const readings = cellCandidates
            .map((item) => leftOf(liveQuota.get(modelGroupCandidateKey(item)), now))
            .filter((value): value is number => value !== null);
          const label = named(whole);
          const used = same ? children.filter((child) => child.candidates.some((item) => memberKey(item) === sourceKey)) : [];
          const memberModels = same
            ? used.flatMap((child) => child.candidates.filter((item) => memberKey(item) === sourceKey)
              .map((item) => ({ id: item.model, displayName: child.name })))
            : scopedModel && whole.agentKind === 'acp'
              ? children.flatMap((child) => child.candidates.filter(inCell)
                .map((item) => ({ id: item.model, displayName: scopedModel.displayName ?? child.name })))
              : [];
          members.set(key, {
            id: memberId, kind: 'source', ...label, candidate: whole, provider: true, payg: metered,
            left: readings.length > 0 ? Math.min(...readings) : null,
            // 第二行写明这条路由只用它的几个模型(在哪台电脑上照旧写在前面)；已按单个模型展开算余量时不再重复写「只用 1 个」。
            ...(same && !scopedModel ? {
              detail: [label.detail, t('modelGroups.sources.sameModelsCount', { count: used.length })].filter(Boolean).join(' · '),
            } : {}),
            ...(memberModels.length > 0 ? { quotaModels: memberModels } : {}),
          });
        }
        list.push({ from: id, to: members.get(key)!.id, off: off.has(sourceKey), unavailable: off.has(sourceKey) ? undefined : input.availability?.source(candidate) || undefined });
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
    for (const node of members.values()) {
      const candidate = node.candidate!;
      Object.assign(node, openProvider(candidate, namesOf(candidate).sourceLabel));
      if (candidate.agentDeviceId) {
        addRemoteLanding(node.id, candidate);
        continue;
      }
      const picked = memberAccounts.get(node.id);
      if (picked) addAccounts(node.id, candidate.providerId, node.name, picked);
      else addLanding(node.id, candidate.providerId, node.name);
    }
    // 不在任何合并路由里的、自己有几个账号的供应商(以及未并入整家路由的共享插件引擎)：放在最左一列，与合并的路由平级；
    // 来源那一列它没有可分的，占一个空位让线直穿。在某条路由里被取消参与的成员也算(与路由列表同一条规则)：
    // 它在那条路由里仍画着(虚线)，这里再单独占一格，两边连到同一组账号。
    for (const item of standalone) {
      if (item.agentDeviceId) {
        const id = nodeId('route', `standalone\u0000${item.agentDeviceId}\u0000${item.providerId}`);
        const shareId = providerShareIdOfAgentDeviceId(item.agentDeviceId);
        const view = shareId ? shareQuota.get(shareId) : undefined;
        let singleLeft: number | null = null;
        let singleCard: UsageCardAccount | null = null;
        let singleMember: QuotaPoolMemberInput | null = null;
        if (shareId && view && view.accounts.length >= 2) {
          const via = nodeId('via', `source\u0000${id}`);
          const shareCandidate: CandidateRef = {
            agentKind: 'acp',
            providerId: item.providerId,
            model: '',
            agentDeviceId: item.agentDeviceId,
          };
          const landed = addShareAccounts(via, shareCandidate, shareId, item.name, item.location);
          if (landed.drawn) {
            members.set(via, { id: via, kind: 'via', name: '' });
            list.push({ from: id, to: via });
          }
        } else if (view && view.accounts.length === 1) {
          const only = view.accounts[0]!;
          singleLeft = shareAccountLeftPercent(only, now, scopedModel);
          singleMember = poolMemberForShare(id, item.providerId, item.name, only, scopedModel ? [scopedModel] : []);
          if (singleLeft != null || only.windows.length > 0) {
            singleCard = shareAccountUsageCard(only, {
              title: item.location ? `${item.name} · ${item.location}` : item.name,
              t,
            });
          }
        }
        providerNodes.push({
          id,
          kind: 'route',
          name: item.name,
          ...(item.location ? { detail: item.location } : {}),
          provider: true,
          icon: providerIcon(item.providerId, item.iconDataUrl),
          ...(singleLeft != null ? { left: singleLeft } : {}),
          ...(singleMember ? { poolMembers: [singleMember] } : {}),
          ...(singleCard ? { usageCard: singleCard } : {}),
          ...openProvider({ providerId: item.providerId, agentDeviceId: item.agentDeviceId }, item.name),
        });
        continue;
      }
      if (item.pickedAccounts) {
        const matched = (pools.get(item.providerId)?.accounts ?? []).filter((account) => item.pickedAccounts!.has(account.id));
        if (matched.length < 2) continue;
      }
      const id = nodeId('route', `standalone\u0000${item.providerId}`);
      const via = nodeId('via', `source\u0000${id}`);
      const landed = item.pickedAccounts
        ? addAccounts(via, item.providerId, item.name, item.pickedAccounts)
        : addLanding(via, item.providerId, item.name);
      if (!landed.drawn) continue;
      providerNodes.push({ id, kind: 'route', name: item.name, provider: true, icon: providerIcon(item.providerId), ...openAccounts(item.providerId, item.name) });
      members.set(via, { id: via, kind: 'via', name: '' });
      list.push({ from: id, to: via });
    }
    // 同一格被几处用到时，到账号的那一段每次都会再接一遍：同一条线只留一条(都暂停才算暂停)。
    const unique = new Map<string, MapEdge>();
    for (const edge of list) {
      const key = `${edge.from}>${edge.to}`;
      const known = unique.get(key);
      unique.set(key, known ? { ...known, off: !!known.off && !!edge.off, unavailable: (known.off || known.unavailable) && (edge.off || edge.unavailable) ? known.unavailable ?? edge.unavailable : undefined } : edge);
    }
    // 每一层都写订阅余额、都有悬停卡片(2026-11-29 用户裁决，规则见 lib/quotaHeadline.ts)。从右往左算：账号是它自己的数；
    // 下面还有格子的(有几个账号的来源、路由)是下面各格的平均，关掉或暂停的那几条线不算；下面没有可读的数时，
    // 用它自己读到的那一份(不在本机的来源、没有账号池的连接：选路时读到的余额)。空位只是让线直穿，算的时候看穿过去。
    const all = new Map<string, MapNode>();
    for (const node of [...routes, ...providerNodes, ...sources.values(), ...references.values(), ...members.values(), ...accounts.values()]) all.set(node.id, node);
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
    const settledMembers = new Map<string, readonly QuotaPoolMemberInput[]>();
    const settledPool = new Map<string, WeightedQuotaPoolResult | null>();
    const poolMembersAt = (id: string): readonly QuotaPoolMemberInput[] => {
      if (settledMembers.has(id)) return settledMembers.get(id)!;
      const node = all.get(id);
      if (!node) return [];
      if (node.poolMembers && node.poolMembers.length > 0 && membersOf(id).length === 0) {
        settledMembers.set(id, node.poolMembers);
        return node.poolMembers;
      }
      const activeChildren = membersOf(id).filter((item) => !item.off);
      if (activeChildren.length > 0) {
        const collected: QuotaPoolMemberInput[] = [];
        for (const { node: child } of activeChildren) {
          const childMembers = poolMembersAt(child.id);
          if (childMembers.length > 0) {
            collected.push(...childMembers);
          } else {
            const childLeft = leftAt(child.id);
            if (childLeft != null) {
              collected.push({
                id: child.id,
                name: child.name,
                family: child.candidate?.providerId ?? null,
                remainingPercent: childLeft,
              });
            }
          }
        }
        settledMembers.set(id, collected);
        return collected;
      }
      if (node.poolMembers && node.poolMembers.length > 0) {
        settledMembers.set(id, node.poolMembers);
        return node.poolMembers;
      }
      if (node.left != null && !node.payg) {
        const fallback: QuotaPoolMemberInput[] = [{
          id: node.id,
          name: node.name,
          family: node.candidate?.providerId ?? null,
          remainingPercent: node.left,
        }];
        settledMembers.set(id, fallback);
        return fallback;
      }
      settledMembers.set(id, []);
      return [];
    };
    const leftAt = (id: string): number | null => {
      if (settled.has(id)) return settled.get(id) ?? null;
      const node = all.get(id);
      const children = membersOf(id).filter((item) => !item.off).flatMap(({ node: child }) => {
        const left = leftAt(child.id);
        return left == null ? [] : [{ child, left }];
      });
      const occurrences = new Map<string, number>();
      for (const { child } of children) {
        for (const key of child.quotaParts?.keys() ?? []) occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
      }
      const parts = new Map<string, number>();
      for (const { child, left } of children) {
        const entries = child.quotaParts ?? new Map([[child.id, left]]);
        for (const [key, value] of entries) parts.set(key, value);
      }
      if (node && occurrences.size) node.quotaParts = parts;

      const flatMembers = poolMembersAt(id);
      if (flatMembers.length > 0) {
        const computed = computeWeightedQuotaPool(flatMembers, now);
        settledPool.set(id, computed);
        if (node) node.poolSummary = computed;
        const value = computed.usableNowPercent ?? node?.left ?? null;
        settled.set(id, value);
        return value;
      }

      const value = node?.left ?? null;
      settled.set(id, value);
      return value;
    };
    // 只有一个账号的本机连接与单账号分享不画账号格：它那一格就写这个账号的数，卡片也是这个账号的。按量计费的本机连接先标出来。
    for (const node of [...sources.values(), ...members.values()]) {
      const candidate = node.candidate;
      if (node.kind !== 'source' || !candidate || (below.get(node.id)?.length ?? 0) > 0) continue;
      if (candidate.agentDeviceId) {
        const shareId = providerShareIdOfAgentDeviceId(candidate.agentDeviceId);
        const view = shareId ? shareQuota.get(shareId) : undefined;
        if (!view || view.accounts.length !== 1) continue;
        const only = view.accounts[0]!;
        const models = node.quotaModels
          ?? (!node.provider
            ? [{ id: candidate.model, displayName: namesOf(candidate).modelName }]
            : scopedModel
              ? [{ id: candidate.model || scopedModel.id, displayName: scopedModel.displayName }]
              : []);
        const left = models.length > 0
          ? tightestRemainingPercent(models.map((model) => shareAccountLeftPercent(only, now, model)))
          : shareAccountLeftPercent(only, now, null);
        if (left != null) node.left = left;
        node.poolMembers = [poolMemberForShare(node.id, candidate.providerId, node.name, only, models)];
        if (left != null || only.windows.length > 0) {
          node.usageCard = shareAccountUsageCard(only, { title: node.detail ? `${node.name} · ${node.detail}` : node.name, t });
        }
        continue;
      }
      const pool = pools.get(candidate.providerId);
      const only = candidate.accountId ? pool?.accounts.find((account) => account.id === candidate.accountId)
        : pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
      if (!only) continue;
      const providerLabel = providerName(candidate.providerId) ?? node.name;
      const model = !node.provider
        ? { id: candidate.model, displayName: namesOf(candidate).modelName }
        : scopedModel
          ? { id: candidate.model || scopedModel.id, displayName: scopedModel.displayName }
          : null;
      node.left = accountLeftPercent(only, t, now, model);
      const quotaKey = verifiedQuotaMember(only, model, now);
      if (quotaKey && node.left != null && !only.paused) node.quotaParts = new Map([[quotaKey, node.left]]);
      node.poolMembers = [poolMemberForAccount(node.id, candidate.providerId, only, only.identity || providerLabel, model)];
      node.usageCard = accountUsageCard(only, { providerName: providerLabel, label: only.identity || providerLabel, t, nowMs: now, locale });
      Object.assign(node, resetSoonOf(only, only.identity || providerLabel, model));
    }
    // 指定了模型的来源(自定义路由里每一行，含本机、远端电脑与分享账号，以及合并路由里按模型算的插件引擎成员)：
    // 账号格在总览里写的是全账号最紧的窗口，这里按它对应的那个(或那几个)模型算，逐个账号列在卡片里——跑 Opus 不被 Fable
    // 拖低，跑 Gemini 不被 Claude 拖低。
    for (const node of [...sources.values(), ...members.values()]) {
      const candidate = node.candidate;
      if (!candidate) continue;
      const hasChildren = (below.get(node.id)?.length ?? 0) > 0;
      const pool = candidate.agentDeviceId
        ? remotePools.get(remoteAccountPoolKey({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId }))
        : pools.get(candidate.providerId);
      const models = node.quotaModels
        ?? (!node.provider && !scopedModel && hasChildren && (candidate.agentDeviceId || !providerGroups[candidate.providerId])
          ? [{ id: candidate.model, displayName: namesOf(candidate).modelName }]
          : hasChildren && !providerGroups[candidate.providerId] && pool?.accounts.some((account) => account.accountKey && account.usage?.codex)
            ? [scopedModel ?? { id: null }]
            : []);
      if (models.length === 0) continue;
      if (candidate.agentDeviceId) {
        const shareId = providerShareIdOfAgentDeviceId(candidate.agentDeviceId);
        if (shareId) {
          const view = shareQuota.get(shareId);
          if (!view || view.accounts.length < 2) continue;
          const rows = view.accounts.slice(0, SHARE_ACCOUNT_CELLS)
            .map((account, index) => {
              const windows = shareWindowsOf(account, models);
              return {
                key: nodeId('account', `${candidate.agentDeviceId}\u0000${candidate.providerId}\u0000#${index}`),
                id: `#${index}`,
                name: t('providerShare.insights.account', { number: index + 1 }),
                windows,
                left: windowsRemainingPercent(windows),
              };
            })
            .filter((row) => row.left != null);
          if (rows.length === 0) continue;
          node.scopedLeft = Object.fromEntries(rows.map((row) => [row.key, row.left!]));
          const shareScopedMembers: QuotaPoolMemberInput[] = rows.map((row) => ({
            id: row.key,
            name: row.name,
            family: candidate.providerId,
            windows: row.windows,
          }));
          const shareScopedPool = computeWeightedQuotaPool(shareScopedMembers, now);
          settledMembers.set(node.id, shareScopedMembers);
          settledPool.set(node.id, shareScopedPool);
          node.poolSummary = shareScopedPool;
          const value = shareScopedPool.usableNowPercent ?? averageRemainingPercent(rows.map((row) => row.left));
          settled.set(node.id, value);
          node.scopedResetSoon = [];
          node.usageCard = {
            title: node.detail ? `${node.name} · ${node.detail}` : node.name,
            ...(rows.length >= 2 && value != null ? { identity: t('quotaCard.remainingPercent', { percent: value }) } : {}),
            windows: rows.map((row) => ({ key: row.id, title: row.name, showRemaining: true, window: { utilization: 100 - row.left! } })),
          };
          continue;
        }
        const remote = (remotePools.get(remoteAccountPoolKey({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId }))?.accounts ?? [])
          .filter((account) => !isUnusedDefaultAccount(account) && (!candidate.accountId || candidate.accountId === account.id))
          .map((account, index) => {
            const name = account.label?.trim() || account.identity || t('providerGroup.member.accountFallback', { index: index + 1 });
            const key = nodeId('account', (account.accountKey ? sameLogin.get(account.accountKey)?.key : undefined)
              ?? `${candidate.agentDeviceId}\u0000${candidate.providerId}\u0000${account.id}`);
            const tightest = tightestModelOf(account, models);
            const left = tightest?.left ?? null;
            const soon = account.paused
              ? null
              : models
                .map((model) => accountResetSoon(account, now, model))
                .filter((item): item is NonNullable<typeof item> => item !== null)
                .sort((a, b) => a.resetsAt - b.resetsAt)[0] ?? null;
            return { account, key, name, left, soon, quotaModel: tightest?.model };
          })
          .filter((row) => row.left != null);
        if (remote.length === 0) continue;
        node.scopedLeft = Object.fromEntries(remote.map((row) => [row.key, row.left!]));
        const rows = remote.filter((row) => !row.account.paused);
        if (rows.length === 0) {
          settled.set(node.id, null);
          continue;
        }
        if (models.length === 1 && rows.some((row) => row.account.usage?.codex && row.account.accountKey)) {
          node.quotaParts = new Map(rows.map((row) => [verifiedQuotaMember(row.account, models[0], now) ?? row.key, row.left!]));
        }
        const scopedMembers = rows.map((row) =>
          poolMemberForAccount(row.key, candidate.providerId, row.account, row.name, row.quotaModel),
        );
        const scopedPool = computeWeightedQuotaPool(scopedMembers, now);
        settledMembers.set(node.id, scopedMembers);
        settledPool.set(node.id, scopedPool);
        node.poolSummary = scopedPool;
        const value = scopedPool.usableNowPercent ?? averageRemainingPercent(node.quotaParts ? [...node.quotaParts.values()] : rows.map((row) => row.left));
        settled.set(node.id, value);
        node.scopedResetSoon = rows.flatMap((row) => (row.soon ? [{ key: row.key, name: row.name, ...row.soon }] : []));
        node.usageCard = {
          title: node.detail ? `${node.name} · ${node.detail}` : node.name,
          ...(rows.length >= 2 && value != null ? { identity: t('quotaCard.remainingPercent', { percent: value }) } : {}),
          windows: rows.map((row) => ({ key: row.account.id, title: row.name, showRemaining: true, window: { utilization: 100 - row.left! } })),
        };
        continue;
      }
      const picked = memberAccounts.get(node.id);
      const every = (pools.get(candidate.providerId)?.accounts ?? [])
        .flatMap((account, index) => {
          if (picked ? !picked.has(account.id) : candidate.accountId && account.id !== candidate.accountId) return [];
          const name = account.label?.trim() || account.identity || t('providerGroup.member.accountFallback', { index: index + 1 });
          const tightest = tightestModelOf(account, models);
          const left = tightest?.left ?? null;
          const soon = account.paused
            ? null
            : models
              .map((model) => accountResetSoon(account, now, model))
              .filter((item): item is NonNullable<typeof item> => item !== null)
              .sort((a, b) => a.resetsAt - b.resetsAt)[0] ?? null;
          return left == null ? [] : [{ account, name, left, soon, quotaModel: tightest?.model }];
        });
      // 和连线用同一组账号：关闭的账号仍可悬停看数，但不计入平均余额和临期提醒。
      node.scopedLeft = Object.fromEntries(every.map((row) => [nodeId('account', `${candidate.providerId}\u0000${row.account.id}`), row.left!]));
      const rows = every.filter((row) => !row.account.paused && picked?.get(row.account.id) !== true);
      if (rows.length === 0 && !picked) continue;
      if (models.length === 1 && rows.some((row) => row.account.usage?.codex && row.account.accountKey)) {
        node.quotaParts = new Map(rows.map((row) => [verifiedQuotaMember(row.account, models[0], now) ?? nodeId('account', `${candidate.providerId}\u0000${row.account.id}`), row.left!]));
      }
      const scopedLocalMembers = rows.map((row) =>
        poolMemberForAccount(
          nodeId('account', `${candidate.providerId}\u0000${row.account.id}`),
          candidate.providerId,
          row.account,
          row.name,
          row.quotaModel,
        ),
      );
      const scopedLocalPool = computeWeightedQuotaPool(scopedLocalMembers, now);
      settledMembers.set(node.id, scopedLocalMembers);
      settledPool.set(node.id, scopedLocalPool);
      node.poolSummary = scopedLocalPool;
      const value = scopedLocalPool.usableNowPercent ?? averageRemainingPercent(node.quotaParts ? [...node.quotaParts.values()] : rows.map((row) => row.left));
      settled.set(node.id, value);
      node.scopedResetSoon = rows.flatMap((row) => (row.soon
        ? [{ key: nodeId('account', `${candidate.providerId}\u0000${row.account.id}`), name: row.name, ...row.soon }]
        : []));
      const scopedMemberById = new Map(scopedLocalPool.members.map((member) => [member.id, member]));
      node.usageCard = {
        title: node.name,
        ...(rows.length >= 2 && value != null ? { identity: t('quotaCard.remainingPercent', { percent: value }) } : {}),
        windows: rows.map((row) => {
          const memberId = nodeId('account', `${candidate.providerId}\u0000${row.account.id}`);
          const poolMember = scopedMemberById.get(memberId);
          const memberRecovery = row.left === 0 && poolMember && poolMember.lockedByShortPercent > 0
            ? memberRecoveryTargetPercent(poolMember, now)
            : null;
          return {
            key: row.account.id,
            title: row.name,
            showRemaining: true,
            window: { utilization: 100 - row.left! },
            ...(memberRecovery != null ? { cycleRemainingPercent: memberRecovery } : {}),
            ...(scopedLocalPool.hasWeightedCapacity && poolMember && poolMember.sharePercent > 0
              ? { sharePercent: poolMember.sharePercent }
              : {}),
          };
        }),
      };
    }
    // 快重置还没用完的账号：账号格(和只有一个账号、不另画账号格的来源)是它自己，别的格子收它下面在用的各格里的那几个，
    // 同一个账号经几条线连过来只算一次。合成的格子的悬停卡片里逐个写出来。
    for (const node of all.values()) if (node.resetSoon) node.resetSoon = node.resetSoon.map((item) => ({ ...item, key: node.id }));
    const soonSettled = new Map<string, ResetSoonAccount[]>();
    const resetSoonAt = (id: string): ResetSoonAccount[] => {
      const known = soonSettled.get(id);
      if (known) return known;
      const current = all.get(id);
      if (current?.scopedResetSoon) {
        soonSettled.set(id, current.scopedResetSoon);
        return current.scopedResetSoon;
      }
      const parts = membersOf(id).filter((item) => !item.off);
      const own = current?.resetSoon ?? [];
      const value = earliestExpiringPerAccount(parts.length > 0 ? parts.flatMap((part) => resetSoonAt(part.node.id)) : own);
      soonSettled.set(id, value);
      return value;
    };
    // 引用合并的供应商的某一模型(如自定义路由里的「Fable 5.2 · Anthropic」)：按这个模型展开出的那一条子路由算——
    // 只算支持这个模型的成员，并按这个模型的配额窗口算，不被不支持这个模型的成员(如 Antigravity)或其它模型拖歪。
    const referenceCards = new Map<string, UsageCardAccount | null>();
    for (const node of references.values()) {
      const target = referenceTargets.get(node.id);
      if (target?.child && target.child.candidates.length > 0) {
        const childModel: PluginQuotaModelRef = {
          id: target.child.candidates[0]?.model ?? node.candidate!.model,
          displayName: target.child.name,
        };
        const sub = buildRelationGraph({
          ...input,
          userRoutes: [],
          providerRoutes: [{ route: target.owner.route, children: [target.child] }],
          standalone: [],
          scopedModel: childModel,
        });
        const scopedOwner = sub.groups.flatMap((group) => group.routes).find((route) => route.id === node.sameAs);
        if (scopedOwner) {
          settled.set(node.id, scopedOwner.left ?? null);
          node.quotaParts = scopedOwner.quotaParts;
          if (scopedOwner.poolMembers) {
            node.poolMembers = scopedOwner.poolMembers;
            settledMembers.set(node.id, scopedOwner.poolMembers);
          }
          if (scopedOwner.poolSummary) {
            node.poolSummary = scopedOwner.poolSummary;
            settledPool.set(node.id, scopedOwner.poolSummary);
          }
          node.scopedResetSoon = scopedOwner.resetSoon ?? [];
          referenceCards.set(node.id, scopedOwner.usageCard ?? null);
          const memberScopedLeft: Record<string, number> = {};
          for (const sourceNode of sub.groups.flatMap((group) => group.sources)) {
            if (!sourceNode.scopedLeft) continue;
            for (const [accountId, value] of Object.entries(sourceNode.scopedLeft)) {
              memberScopedLeft[accountId] = accountId in memberScopedLeft ? Math.min(memberScopedLeft[accountId]!, value) : value;
            }
          }
          const refScopedLeft: Record<string, number> = {};
          for (const account of sub.accounts) {
            if (account.left != null) refScopedLeft[account.id] = account.left;
          }
          Object.assign(refScopedLeft, memberScopedLeft);
          if (Object.keys(refScopedLeft).length > 0) node.scopedLeft = refScopedLeft;
          continue;
        }
      }
      const sameMembers = poolMembersAt(node.sameAs!);
      if (sameMembers.length > 0) {
        node.poolMembers = sameMembers;
        settledMembers.set(node.id, sameMembers);
      }
      settled.set(node.id, leftAt(node.sameAs!));
      if (settledPool.has(node.sameAs!)) {
        const samePool = settledPool.get(node.sameAs!) ?? null;
        node.poolSummary = samePool;
        settledPool.set(node.id, samePool);
      }
    }
    for (const node of all.values()) {
      if (node.kind === 'via') continue;
      const own = node.left ?? null;
      node.left = leftAt(node.id);
      if (!node.poolSummary && settledPool.has(node.id)) node.poolSummary = settledPool.get(node.id) ?? null;
      const soon = resetSoonAt(node.id);
      const aggregated = membersOf(node.id).length > 0;
      if (soon.length > 0) node.resetSoon = soon;
      else delete node.resetSoon;
      if (node.usageCard) {
        // 按模型算的插件引擎来源：卡片在上面已经逐个账号列好，这里只补上快重置的那几个。
        if (aggregated && soon.length > 0) node.usageCard = { ...node.usageCard, expiring: soon };
        continue;
      }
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
      const parentPool = node.poolSummary ?? settledPool.get(node.id) ?? null;
      const parentMemberShareById = new Map(
        (parentPool?.members ?? []).map((member) => [member.id, member.sharePercent]),
      );
      const childSharePercent = (childId: string): number | null => {
        if (!parentPool?.hasWeightedCapacity) return null;
        const direct = parentMemberShareById.get(childId);
        if (direct != null && direct > 0) return direct;
        const leafIds = new Set(poolMembersAt(childId).map((m) => m.id));
        if (leafIds.size === 0) return null;
        let sum = 0;
        for (const leafId of leafIds) sum += parentMemberShareById.get(leafId) ?? 0;
        return sum > 0 ? Math.min(100, Math.round(sum)) : null;
      };
      const childCycleRemaining = (childId: string, childLeft: number): number | null => {
        if (childLeft > 0) return null;
        const childPool = all.get(childId)?.poolSummary ?? settledPool.get(childId) ?? null;
        const target = poolRecoveryTargetPercent(childPool, now);
        return target !== null && target > childLeft + 1 ? target : null;
      };
      node.usageCard = {
        title,
        // 一格下面只有一个成员时，这个数就是它自己，不再写一遍。写「剩余 N%」，不写「平均」(2026-11-30 用户裁决)。
        ...(readable.length >= 2 && node.left != null ? { identity: t('quotaCard.remainingPercent', { percent: node.left }) } : {}),
        windows: readable.map((item) => {
          const itemLeft = leftAt(item.node.id)!;
          const sharePercent = childSharePercent(item.node.id);
          const cycleRemainingPercent = childCycleRemaining(item.node.id, itemLeft);
          return {
            key: item.node.id,
            title: label(item.node),
            showRemaining: true,
            window: { utilization: 100 - itemLeft },
            ...(cycleRemainingPercent != null ? { cycleRemainingPercent } : {}),
            ...(sharePercent != null ? { sharePercent } : {}),
          };
        }),
        details: parts.filter((item) => item.off || leftAt(item.node.id) == null).map(note),
        ...(soon.length > 0 ? { expiring: soon } : {}),
        ...(readable.length === 0 ? { emptyText: t('modelGroups.overview.balance.unreadable') } : {}),
      };
    }
    // 引用那一格的悬停卡片优先用按这个模型算出来的那份(只列支持这个模型的成员)，没有时回退到下面那一格。
    for (const node of references.values()) {
      const card = referenceCards.get(node.id) ?? all.get(node.sameAs!)?.usageCard;
      if (card) node.usageCard = { ...card, title: `${node.name} · ${node.detail}` };
    }
    const backEdges: MapEdge[] = [...references.values()].map((node): MapEdge => {
      const target = referenceTargets.get(node.id);
      const resolveMember = target ? ownerResolvers.get(target.owner.route.id) : undefined;
      if (!target || !resolveMember) return { from: node.id, to: node.sameAs!, back: true };
      const scopedMemberSet = new Set<string>();
      const scopedAccountsByMember = new Map<string, Set<string>>();
      for (const candidate of target.child?.candidates ?? []) {
        const resolved = resolveMember(candidate);
        scopedMemberSet.add(resolved.memberId);
        if (resolved.accountNodeId) {
          const set = scopedAccountsByMember.get(resolved.memberId) ?? new Set<string>();
          set.add(resolved.accountNodeId);
          scopedAccountsByMember.set(resolved.memberId, set);
        }
      }
      const scopedMemberAccounts = Object.fromEntries(
        [...scopedAccountsByMember.entries()].map(([memberId, ids]) => [memberId, [...ids]]),
      );
      return {
        from: node.id,
        to: node.sameAs!,
        back: true,
        scopedMembers: [...scopedMemberSet],
        ...(Object.keys(scopedMemberAccounts).length > 0 ? { scopedMemberAccounts } : {}),
      };
    });
    return {
      // 两种都有时各自写明是哪一种；只有一种时左边仍写「路由」。
      groups: [
        { key: 'model', title: providerNodes.length > 0 ? t('modelGroups.kinds.byModel') : t('modelGroups.routes'), routes,
          // 按路由里排的先后：引用合并的供应商的那几格与普通来源排在一起。
          sources: [...withEngineWhenAmbiguous([...sources.values()]), ...references.values()]
            .sort((a, b) => (placed.get(a.id) ?? 0) - (placed.get(b.id) ?? 0)) },
        { key: 'provider', title: routes.length > 0 ? t('modelGroups.kinds.byProvider') : t('modelGroups.routes'), routes: providerNodes,
          sources: [...members.values()] },
      ].filter((group) => group.routes.length > 0 || group.sources.length > 0),
      accounts: [...accounts.values()],
      // 引用那一格接到合并的供应商那一格的线最后才加：上面按连线算余额、算快重置的账号时不把它当成员。
      edges: [...unique.values(), ...backEdges],
      nowMs: now,
    };
}

const NO_DECISIONS: readonly ModelGroupDecision[] = [];

/**
 * 画这张图要读的全部数据：这份配置里没隐藏的路由、每个来源此刻的额度(与「试一下」同一个只看不选的解析)、本机几个账号的
 * 供应商与插件引擎的账号池、自己另外几台电脑上的账号池、别人分享带过来的不记名额度。各项怎么读、读几次见各自的 hook
 * (providerAccountPools.ts、useLiveSourceQuota)：都只在打开、目标变了或那一处的账号变了时读，不轮询。
 * `decisions`：只为「最近的选择」里出现过、现在已不在路由里的来源取名字；只要数字的调用方不用给。
 */
export function useRelationGraphData(
  config: ModelGroupsConfig,
  decisions: readonly ModelGroupDecision[] = NO_DECISIONS,
  /**
   * 只要数字的调用方(模型选择器、任务右下角)用：`enabled` 为 false 时一处都不读；`refreshKey` 变了重读一遍来源的额度；
   * `onlyProviders` 给了就只读这几个本机供应商的账号池、只把它们当作单独列着的供应商(一个任务只关心它自己用的那一个)。
   * `standalonePickedAccounts` 用于把按某模型展开后只剩 1 个本机多账号供应商的合并路由直接展开为它参与该模型的账号。
   */
  { enabled = true, refreshKey = null, onlyProviders, standalonePickedAccounts, extraStandalone, sharedLive, passiveQuota = false }: {
    enabled?: boolean;
    refreshKey?: unknown;
    onlyProviders?: readonly string[];
    standalonePickedAccounts?: ReadonlyMap<string, ReadonlyMap<string, boolean>>;
    /** 额外并入最左一列的独立来源(如未并入整家路由的共享插件引擎)，由设置页总览传入，不影响单任务/选择器余额。 */
    sharedLive?: LiveSourceQuota;
    extraStandalone?: readonly StandaloneProvider[];
    passiveQuota?: boolean;
  } = {},
) {
  const userRoutes = useMemo(() => config.routes.filter((route) => !route.parent), [config]);
  const providerRoutes = useMemo(() => visibleProviderRoutes(config), [config]);
  // 关系图与「最近的选择」共用一份名字：本机看本机目录，别的电脑或分享来的看那里的目录并写上位置。
  const candidates = useMemo(() => [
    ...config.routes.flatMap((route) => route.candidates),
    ...decisions.flatMap((item) => decisionCandidate(item) ?? []),
  ], [config, decisions]);
  const namesOf = useModelGroupCandidateNames(candidates);
  const probes = useMemo(() => (enabled ? quotaProbes(userRoutes, providerRoutes) : []), [enabled, userRoutes, providerRoutes]);
  const ownLive = useLiveSourceQuota(sharedLive ? [] : probes, refreshKey, passiveQuota);
  const live = sharedLive ?? ownLive;

  // 账号那一列：只读这台电脑上可能有几个账号的供应商(账号池管着的、或已核实两个以上登录的，以及支持账号的插件引擎)。
  const { providers } = useProviders();
  const engines = usePluginEngines();
  const providerGroups = useLocalProviderGroups();
  const localUsable = useMemo(() => providers.filter((provider) => provider.connected && !provider.suspended && !provider.removed
    && !provider.subscriptionPoolAlias), [providers]);
  const localPooled = useMemo(() => localUsable.filter((provider) => !!provider.subscriptionAccountPool
    || (provider.subscriptionAccountKeys?.length ?? 0) >= 2), [localUsable]);
  const providerName = useCallback(
    (id: string) => providers.find((provider) => provider.id === id)?.name
      ?? engines.find((engine) => engine.providerId === id)?.name
      ?? null,
    [providers, engines],
  );
  const payAsYouGo = useCallback<RelationGraphInput['payAsYouGo']>((id, agent) => isPayAsYouGoProvider(providers.find((provider) => provider.id === id), agent === 'cc' ? 'claude-code' : agent), [providers]);
  const pooledEngines = useMemo(() => engines.filter((engine) => engine.accounts && !engine.suspended), [engines]);
  const onlyKey = onlyProviders ? onlyProviders.join('\n') : null;
  const poolIds = useMemo(() => {
    if (!enabled) return [];
    const ids = [...new Set([
      ...localPooled.map((provider) => provider.id),
      ...localUsable.filter((provider) => !isPayAsYouGoProvider(provider) &&
        config.routes.some((route) => route.candidates.some((candidate) =>
          candidate.agentKind === 'codex' && !candidate.agentDeviceId && candidate.providerId === provider.id)) &&
        (isSubscriptionProvider(provider.id) || !!provider.subscriptionAccountKeys?.length)).map((provider) => provider.id),
      ...pooledEngines.map((engine) => engine.providerId),
      ...(standalonePickedAccounts ? [...standalonePickedAccounts.keys()] : []),
      // Task balances do not wake the global quota overview. Read the route's
      // single-account subscriptions through their existing account channel too.
      ...(passiveQuota ? localUsable.filter((provider) => isSubscriptionProvider(provider.id)).map((provider) => provider.id) : []),
    ])];
    if (onlyKey === null) return ids;
    // 路由里用到的本机供应商照样读(它们的账号在路由的那一格后面)，别的只读点名的那几个。
    const wanted = new Set([...onlyKey.split('\n'), ...config.routes.flatMap((route) => route.candidates)
      .filter((candidate) => !candidate.agentDeviceId).map((candidate) => candidate.providerId)]);
    // 它们是组的时候，组里本机的另外几个连接也要读(各画一格、各有各的余额)。
    for (const id of [...wanted]) {
      for (const member of providerGroups[id]?.members ?? []) if (member.kind === 'local') wanted.add(member.providerId);
    }
    return ids.filter((id) => wanted.has(id));
  }, [enabled, localPooled, pooledEngines, standalonePickedAccounts, passiveQuota, localUsable, onlyKey, config, providerGroups]);
  const pools = useProviderAccountPools(poolIds, passiveQuota ? refreshKey : null);
  // 自己的另外几台电脑上的账号(2026-11-30 用户要求；2026-12-04 补齐插件引擎)：路由里用到的、那台电脑上有账号池的供应商(含声明了账号的插件引擎)，以及本机电脑组里的别的电脑。
  // 别人分享来的不读(账号管理通道不对分享开放)。
  const remoteTargets = useMemo((): RemoteAccountPoolTarget[] => {
    const out: RemoteAccountPoolTarget[] = [];
    if (!enabled) return out;
    const only = onlyKey === null ? null : new Set(onlyKey.split('\n'));
    for (const candidate of [...userRoutes, ...providerRoutes.flatMap((item) => item.children)].flatMap((route) => route.candidates)) {
      if (!candidate.agentDeviceId || isProviderShareAgentDeviceId(candidate.agentDeviceId)) continue;
      if (candidate.agentKind === 'acp') {
        const names = namesOf(candidate);
        if (names.known && names.pluginEngine?.accounts) {
          out.push({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId });
        }
        continue;
      }
      // 那台电脑上有账号池的供应商才读：内置的订阅供应商按 id 认，另建的看那里的目录(与额度总览、菜单栏同一个判断)；xAI 无账号池不发池读取。
      const view = namesOf(candidate).provider;
      const isXai = candidate.providerId === 'xai' || view?.auth?.native === 'xai';
      if (!isXai && (isSubscriptionProvider(candidate.providerId) || view?.subscriptionAccountPool || view?.subscriptionPool
        || (view?.subscriptionAccountKeys?.length ?? 0) > 0)) out.push({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId });
    }
    for (const provider of localUsable) {
      // 只关心某几个供应商时，别的供应商组里的电脑不读(路由里用到的组照样读)。
      if (only && !only.has(provider.id) && !config.routes.some((route) => route.candidates.some((candidate) => !candidate.agentDeviceId && candidate.providerId === provider.id))) continue;
      for (const member of providerGroups[provider.id]?.members ?? []) {
        if (member.kind === 'device' && member.agentDeviceId) out.push({ deviceId: member.agentDeviceId, providerId: member.providerId });
      }
    }
    return out;
  }, [enabled, onlyKey, config, userRoutes, providerRoutes, namesOf, localUsable, providerGroups]);
  const remotePools = useRemoteProviderAccountPools(remoteTargets);
  // 别人分享来的来源(含共享插件引擎)：对方开放时带过来的不记名额度，一个账号一份(读不到账号是谁)。
  const shareIds = useMemo(() => (enabled ? [
    ...[...userRoutes, ...providerRoutes.flatMap((item) => item.children)]
      .flatMap((route) => route.candidates)
      .flatMap((candidate) => providerShareIdOfAgentDeviceId(candidate.agentDeviceId) ?? []),
    ...(extraStandalone ?? []).flatMap((item) => providerShareIdOfAgentDeviceId(item.agentDeviceId) ?? []),
  ] : []), [enabled, userRoutes, providerRoutes, extraStandalone]);
  const shareQuota = useShareQuotaAccounts(shareIds);
  // 与路由列表里单个供应商那几行同一个范围(ModelGroupsAutoRoutes.tsx 的 ProviderAllocationRows)：不是任何没隐藏的合并路由里
  // 正在参与的本机成员，加上未并入整家路由的共享插件引擎。账号不足两个的本机成员在图里自然不画。
  const standalone = useMemo((): StandaloneProvider[] => {
    const inRoute = new Set((config.sourceRoutes ?? []).filter((route) => !route.hidden)
      .flatMap((route) => route.sources.filter((source) => isMergedRouteSource(source) && !source.agentDeviceId).map((source) => source.providerId)));
    const only = onlyKey === null ? null : new Set(onlyKey.split('\n'));
    const wanted = (id: string) => !inRoute.has(id) && (!only || only.has(id));
    return [
      // 有几个账号的，或建了组(几台电脑、几个账号连接)的。
      ...localUsable.filter((provider) => wanted(provider.id)
        && (localPooled.includes(provider) || !!providerGroups[provider.id] || !!standalonePickedAccounts?.has(provider.id)))
        .map((provider) => ({
          providerId: provider.id,
          name: provider.name,
          ...(standalonePickedAccounts?.get(provider.id) ? { pickedAccounts: standalonePickedAccounts.get(provider.id) } : {}),
        })),
      ...pooledEngines.filter((engine) => wanted(engine.providerId))
        .map((engine) => ({
          providerId: engine.providerId,
          name: engine.name,
          ...(standalonePickedAccounts?.get(engine.providerId) ? { pickedAccounts: standalonePickedAccounts.get(engine.providerId) } : {}),
        })),
      ...(only === null ? (extraStandalone ?? []) : []),
    ];
  }, [localUsable, localPooled, pooledEngines, providerGroups, standalonePickedAccounts, extraStandalone, config.sourceRoutes, onlyKey]);
  // 组里至少有两处可分(两台电脑或两个连接)，或账号池里有两个以上账号，或存在未并入整家路由的共享插件引擎时，图上才有东西可画。
  const standaloneShown = standalone.some((item) => {
    if (item.agentDeviceId) return true;
    if (item.pickedAccounts) {
      return (pools.get(item.providerId)?.accounts ?? []).filter((account) => item.pickedAccounts!.has(account.id)).length >= 2;
    }
    const group = providerGroups[item.providerId];
    return (group ? withLocalProviderGroupAccounts(group, item.providerId).members.length >= 2 : false)
      || (pools.get(item.providerId)?.accounts.length ?? 0) >= 2;
  });
  return {
    userRoutes, providerRoutes, namesOf, live, providers, engines, providerGroups, providerName, payAsYouGo,
    pools, remotePools, shareQuota, standalone, standaloneShown,
  };
}

/** 一个路由(或单独列着的有几个账号的供应商)的混合余额：给模型选择器左栏和右下角用量指示器用。 */
export interface RouteBalance {
  name: string;
  /** 容量加权后的此刻可用剩余(%)，与关系图上那一格同一个数；读不到时为 null。 */
  left: number | null;
  /** 逐个列出成员的悬停卡片(与关系图那一格的卡片同一份)。 */
  usageCard: UsageCardAccount | null;
  /** 这条路由在用的账号里，快重置了、照现在的速度还用不完的那几个：混合余额的界面只为这件事提醒用户。 */
  resetSoon: readonly ResetSoonAccount[];
  /** 统一容量加权汇总、双层 5h/周水位与未来恢复预测（恢复波次 + 周期节奏）。 */
  pool?: WeightedQuotaPoolResult | null;
}
/**
 * 一份混合余额写出来的内容(数字、成员、提醒)的指纹：内容没变就是同一个。把读到的结果存进状态的调用方用它判断要不要更新——
 * 上游的列表每次渲染都是新的对象时，结果对象也是新的，按对象比较会一直更新下去。
 */
export function routeBalanceSignature(balance: RouteBalance | null | undefined): string {
  if (!balance) return '';
  const card = balance.usageCard;
  const pool = balance.pool;
  return JSON.stringify([
    balance.name, balance.left, balance.resetSoon,
    // 卡片上画出来的每一样都在这里：占比、双层水位、可用 token、每一波恢复，少一样那一样就不会更新。
    pool ? [
      pool.usableNowPercent,
      pool.cycleRemainingPercent,
      pool.lockedByShortPercent,
      pool.shortThrottled,
      pool.hasWeightedCapacity,
      pool.totalRemainingTokens,
      pool.totalFullTokens,
      pool.totalUsableTokens,
      pool.recovery.waves.map((wave) => [wave.atMs, wave.kind, wave.deltaPercent, wave.projectedPercent, wave.deltaTokens]),
      pool.members.map((member) => [
        member.id, member.sharePercent, Math.round(member.usableNowPercent), Math.round(member.cycleRemainingPercent),
        member.mainWindow?.resetsAtMs ?? null, member.shortWindow?.resetsAtMs ?? null,
      ]),
    ] : null,
    card ? [card.title, card.identity, card.emptyText, card.details, card.notices, card.expiring,
      card.windows.map((row) => [
        row.key, row.title, row.window.utilization, row.window.resetsAt, row.detail,
        row.sharePercent ?? null, row.cycleRemainingPercent ?? null,
      ])] : null,
  ]);
}
const NO_ICON = () => null;
const NO_OPEN = () => {};
const EMPTY_CONFIG: ModelGroupsConfig = { routes: [] };

/** 合并整个供应商的路由、自定义路由在这份结果里的键；单独列着的供应商用 standaloneBalanceKey。 */
export const routeBalanceKey = (routeId: string): string => nodeId('route', routeId);
export const standaloneBalanceKey = (providerId: string): string => nodeId('route', `standalone\u0000${providerId}`);

/**
 * 这份配置里每条路由、每个单独列着的多账号供应商的混合余额(键见 routeBalanceKey / standaloneBalanceKey)。
 * 与设置里的关系图同一套读取和计算，所以同一条路由在三处写的是同一个数。`enabled` 为 false 时什么都不读。
 */
export function useRouteBalances(
  config: ModelGroupsConfig | null | undefined,
  { enabled = true, refreshKey = null, onlyProviders, standalonePickedAccounts, scopedModel = null, passiveQuota = false }: {
    enabled?: boolean;
    refreshKey?: unknown;
    onlyProviders?: readonly string[];
    standalonePickedAccounts?: ReadonlyMap<string, ReadonlyMap<string, boolean>>;
    scopedModel?: PluginQuotaModelRef | null;
    passiveQuota?: boolean;
  } = {},
): ReadonlyMap<string, RouteBalance> {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const on = enabled && !!config;
  const data = useRelationGraphData(on ? config : EMPTY_CONFIG, NO_DECISIONS, {
    enabled: on, refreshKey, passiveQuota,
    ...(onlyProviders ? { onlyProviders } : {}),
    ...(standalonePickedAccounts ? { standalonePickedAccounts } : {}),
  });
  const { userRoutes, providerRoutes, standalone, pools, remotePools, shareQuota, providerGroups, providerName, payAsYouGo, namesOf, live } = data;
  return useMemo(() => {
    const out = new Map<string, RouteBalance>();
    if (!on) return out;
    const graph = buildRelationGraph({
      userRoutes, providerRoutes, standalone, pools, remotePools, shareQuota, providerGroups, providerName, payAsYouGo, namesOf,
      providerIcon: NO_ICON, decisions: NO_DECISIONS, liveQuota: live.quota, liveNames: live.names,
      onOpenRoute: NO_OPEN, providerOpener: null, scopedModel, t, locale,
    });
    for (const group of graph.groups) {
      for (const node of group.routes) {
        out.set(node.id, {
          name: node.name,
          left: node.left ?? null,
          usageCard: node.usageCard ?? null,
          resetSoon: node.resetSoon ?? [],
          ...(node.poolSummary ? { pool: node.poolSummary } : {}),
        });
      }
    }
    return out;
  }, [on, userRoutes, providerRoutes, standalone, pools, remotePools, shareQuota, providerGroups, providerName, payAsYouGo, namesOf, live, scopedModel, t, locale]);
}

/**
 * 一个任务此刻选的那一个(一条路由，或一个有几个账号的本机供应商)的混合余额；不是这两种、或读不到时为 null，调用方照旧显示
 * 单个账号的余额。当任务已选定具体模型时(合并供应商下的单个模型、未绑路由的多账号供应商)，只算支持该模型的成员、只取该模型
 * 对应的配额窗口(不把不支持该模型的来源或其它模型的独立限额混进来)；若筛完只剩单个本机账号，返回 null 退回单账号芯片。
 */
export function useSelectionBalance(
  config: ModelGroupsConfig | null | undefined,
  selection: { routeId?: string | null; providerId?: string | null; modelId?: string | null; modelName?: string | null },
  options: { enabled?: boolean; refreshKey?: unknown } = {},
): RouteBalance | null {
  const { routeId = null, providerId = null, modelId = null, modelName = null } = selection;
  const scoped = useMemo(() => {
    const route = routeId ? config?.routes.find((item) => item.id === routeId) : undefined;
    if (config && route) {
      const parentId = route.parent?.id;
      if (parentId) {
        const parentRoute = (config.sourceRoutes ?? []).find((item) => item.id === parentId && !item.hidden);
        if (parentRoute && route.candidates.length > 0) {
          const effectiveModelId = route.candidates[0]?.model || modelId || null;
          const scopedModel: PluginQuotaModelRef | null = effectiveModelId
            ? { id: effectiveModelId, displayName: route.name }
            : (route.name ? { id: route.name, displayName: route.name } : null);
          const title = `${route.name} · ${parentRoute.name}`;
          const distinct = new Set(route.candidates.map((item) => `${item.agentDeviceId ?? ''}\u0000${item.providerId}`));
          const onlyLocal = distinct.size === 1 && !route.candidates[0]!.agentDeviceId ? route.candidates[0]!.providerId : null;
          if (onlyLocal) {
            if (route.candidates.some((item) => !!item.accountId)) {
              const offSources = new Set(parentRoute.sources.filter((item) => item.off).map(memberKey));
              const picked = new Map<string, boolean>();
              for (const item of route.candidates) {
                if (!item.accountId) continue;
                const isOff = item.off === true || offSources.has(memberKey(item));
                picked.set(item.accountId, isOff && picked.get(item.accountId) !== false);
              }
              // 仅 1 个账号提供该模型时退回单账号余量芯片(直接显示 5h · 模型周限等明细)，不画 1 成员混合卡。
              if (picked.size < 2) return null;
              return {
                key: standaloneBalanceKey(onlyLocal),
                onlyProviders: [onlyLocal],
                config: EMPTY_CONFIG,
                standalonePickedAccounts: new Map<string, ReadonlyMap<string, boolean>>([[onlyLocal, picked]]),
                scopedModel,
                title,
                modelTitlePrefix: null as string | null,
              };
            }
            return {
              key: standaloneBalanceKey(onlyLocal),
              onlyProviders: [onlyLocal],
              config: EMPTY_CONFIG,
              standalonePickedAccounts: undefined,
              scopedModel,
              title,
              modelTitlePrefix: null as string | null,
            };
          }
          return {
            key: routeBalanceKey(parentId),
            onlyProviders: [] as string[],
            config: {
              ...config,
              routes: [route],
              sourceRoutes: [parentRoute],
            },
            standalonePickedAccounts: undefined,
            scopedModel,
            title,
            modelTitlePrefix: null as string | null,
          };
        }
      } else {
        // 自定义路由：可能引用了合并供应商的某模型(candidate.merged)，只带上被引用的合并路由及其对应模型展开。
        const mergedIds = new Set(route.candidates.flatMap((item) => (item.merged ? [item.merged.id] : [])));
        const mergedSourceRoutes = (config.sourceRoutes ?? []).filter((item) => !item.hidden && mergedIds.has(item.id));
        const mergedChildren = config.routes.filter((item) => item.parent && mergedIds.has(item.parent.id)
          && route.candidates.some((candidate) => candidate.merged?.id === item.parent!.id
            && (item.parent!.model ?? item.id) === candidate.merged.model));
        return {
          key: routeBalanceKey(route.id),
          onlyProviders: [] as string[],
          config: { ...config, routes: [route, ...mergedChildren], sourceRoutes: mergedSourceRoutes },
          standalonePickedAccounts: undefined,
          scopedModel: null as PluginQuotaModelRef | null,
          title: null as string | null,
          modelTitlePrefix: null as string | null,
        };
      }
    }
    // 没绑路由(或父合并路由已隐藏/退化)的任务：供应商在本机有几个账号(或是个组)时按那个供应商算，并按当前模型筛配额窗口。
    if (!providerId) return null;
    const scopedModel: PluginQuotaModelRef | null = modelId
      ? { id: modelId, ...(modelName ? { displayName: modelName } : {}) }
      : null;
    return {
      key: standaloneBalanceKey(providerId),
      onlyProviders: [providerId],
      config: EMPTY_CONFIG,
      standalonePickedAccounts: undefined,
      scopedModel,
      title: null as string | null,
      modelTitlePrefix: modelName || null,
    };
  }, [config, routeId, providerId, modelId, modelName]);
  const balances = useRouteBalances(scoped?.config, {
    enabled: (options.enabled ?? true) && !!scoped,
    refreshKey: options.refreshKey,
    passiveQuota: true,
    onlyProviders: scoped?.onlyProviders,
    standalonePickedAccounts: scoped?.standalonePickedAccounts,
    scopedModel: scoped?.scopedModel ?? null,
  });
  const found = scoped ? balances.get(scoped.key) ?? null : null;
  return useMemo(() => {
    if (!found || !scoped) return null;
    const title = scoped.title
      ?? (scoped.modelTitlePrefix && found.name !== scoped.modelTitlePrefix
        ? `${scoped.modelTitlePrefix} · ${found.name}`
        : found.name);
    if (title === found.name && (!found.usageCard || found.usageCard.title === title)) return found;
    return {
      ...found,
      name: title,
      usageCard: found.usageCard ? { ...found.usageCard, title } : null,
    };
  }, [found, scoped]);
}
