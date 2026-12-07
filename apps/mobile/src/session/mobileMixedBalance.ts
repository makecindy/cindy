/**
 * 手机上的混合余额(2026-12-01 用户要求：模型选择器与余量显示的调整手机也都支持；规则见
 * docs/product-rules/model-groups.md §3.5「别处的余额也写混合的」)。选的是一条路由，或被控电脑上一个有几个账号的供应商时，
 * 选择器的来源页、分组标题和任务菜单的用量写的是它一共剩多少——成员各自那个数的平均，与 Desktop 同一套算法
 * (`@cindy/maker-shared/mixed-balance`：账号取没过期的窗口里最紧的那个，几个成员取平均)。哪个账号快用完由路由去换，
 * 不再为它单独提醒；只在有额度快重置了、照现在的速度还用不完时提醒。
 *
 * 手机上「本机」是任务所在的那台被控电脑：路由、账号池都是它的。这里只有计算，数据由调用方给：
 *   - 路由与成员：`model-groups:get` 带回来的那一份(sourceRouteProviders.ts)；
 *   - 账号：被控电脑和自己另外几台电脑的账号池(useMobileModelQuotas 已经在读的那一份)；
 *   - 读不到账号的成员(别人分享来的、插件引擎、此刻连不上的电脑)：被控电脑选路时读到的那一份(useMixedBalanceSnapshot)。
 * 与 Desktop 的差别(读不到的数据)：被控电脑上建的「电脑组」手机读不到成员，按它自己的账号池算；别人分享带来的不记名额度
 * 手机不读，写选路时读到的那一份。
 */
import {
  accountRemainingPercent,
  accountResetSoon,
  averageRemainingPercent,
  earliestExpiringPerAccount,
  type BalanceAccountUsage,
  type ExpiringQuota,
} from '@cindy/maker-shared/mixed-balance';
import {
  computeWeightedQuotaPool,
  quotaUsageBucketKey,
  type QuotaPoolMemberInput,
  type WeightedQuotaPoolResult,
} from '@cindy/maker-shared/quota-pool-math';
import type { SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';
import { nextCodexBucketStaleAtMs } from '@cindy/maker-shared/codex-usage-buckets';
import type { PluginQuotaModelRef } from '@cindy/maker-shared/plugin-engine-quota';
import {
  MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX,
  type HostExpandedRoute,
  type HostModelGroupsPayload,
  type HostSourceRoute,
  type HostSourceRouteMember,
  type HostUserRouteCandidate,
} from './sourceRouteProviders';

/** 账号池里的一个账号：只留算余额要看的。`left` 给了就直接用(只读得到一个周余量的来源，如 xAI)。 */
export interface BalancePoolAccount {
  id?: string;
  paused?: boolean;
  status?: string;
  running?: number;
  identity?: string;
  /** 被控电脑核实过的账号指纹：同一个登录在几处出现时只算一次「尽情用」和加权汇总。 */
  accountKey?: string;
  /** 套餐档位（如 Pro / Max 5x / Plus），供容量加权 fallback。 */
  plan?: string | null;
  /** 本地实测容量估计（来自 `maker:subscription-accounts`）。 */
  capacity?: readonly SubscriptionCapacityEstimate[] | null;
  usage?: BalanceAccountUsage;
  left?: number | null;
}
export interface BalancePool {
  accounts: readonly BalancePoolAccount[];
}

/** 混合余额里的一个成员：一个供应商(在哪台电脑上)、一个账号，或路由里的一个来源。 */
export interface MixedBalanceMember {
  key: string;
  name: string;
  /** 这个成员还剩多少(%)；读不到为 null。 */
  left: number | null;
  /** 没在用：路由里关掉的来源、暂停的账号。不算进平均。 */
  off: boolean;
}

export interface MobileMixedBalance {
  name: string;
  /** 成员按真实容量加权后的立即可用剩余(%)；一个都读不到时为 null(调用方照旧按单个账号显示)。 */
  left: number | null;
  members: MixedBalanceMember[];
  /** 在用的账号里快重置了、照现在的速度还用不完的那几份：混合余额的界面只为这件事提醒用户。 */
  expiring: ExpiringQuota[];
  /** 统一容量加权、双层 5h/周期余量与恢复预报明细。 */
  pool?: WeightedQuotaPoolResult | null;
}

export interface MixedBalanceInput {
  payload: HostModelGroupsPayload | null | undefined;
  /** 被控电脑上此刻列着的供应商 id(连着、没停用的)：从里面找不在任何合并路由里、自己有几个账号的。 */
  localProviderIds: readonly string[];
  /** 可选：某本机供应商只统计路由点名的这几个账号(账号 id → 在路由里是不是被关掉了)。 */
  localPickedAccounts?: ReadonlyMap<string, ReadonlyMap<string, boolean>>;
  /** 可选：按当前具体模型筛各账号的配额窗口(如 Fable 5.2 只看 5h + 7d + Fable 周限，不混入其它模型的独立限额)。 */
  model?: PluginQuotaModelRef | null;
  /** 一个供应商的账号：`deviceId` 为 null 是被控电脑自己，否则是自己的另一台电脑。读不到时为 undefined。 */
  poolOf(deviceId: string | null, providerId: string): BalancePool | undefined;
  /** 被控电脑选路时读到的这个来源的余额(%)；`accountId` 给了只看那个账号。读不到为 null。 */
  routeLeftOf(deviceId: string | null, providerId: string, accountId?: string, modelId?: string): number | null;
  expandedRouteId?: string;
  /** 一个来源是不是别人分享来的(账号读不到，也不算「尽情用」：不是用户自己的)。 */
  isShare(deviceId: string): boolean;
  /** 成员怎么称呼：供应商的名字，不在被控电脑上时带上它在哪。 */
  memberName(deviceId: string | null, providerId: string): string;
  /** 用户路由里一个来源怎么称呼：「模型 · 供应商」。 */
  candidateName(candidate: HostUserRouteCandidate): string;
  /** 没有名字的账号怎么称呼：「账号 N」。 */
  accountName(index: number): string;
  nowMs: number;
}

/** 合并的供应商在选择器里的那一格、被控电脑上一个供应商，各自对应这份结果里的哪个键。 */
export const mixedBalanceKeyOfProvider = (providerId: string): string => providerId;
export const mixedBalanceKeyOfSourceRoute = (routeId: string): string => `${MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX}${routeId}`;
export const mixedBalanceKeyOfUserRoute = (routeId: string): string => `route:${routeId}`;

/** 还没登录过的默认槽位不算一个账号(与被控电脑的判断相同)。 */
const isUnusedDefault = (account: BalancePoolAccount): boolean =>
  account.id === 'default' && account.status === 'signed-out' && (account.running ?? 0) === 0 && !account.identity;

interface Cell {
  left: number | null;
  expiring: ExpiringQuota[];
  /** 这一格下面逐个账号(单独列着的多账号供应商拿它当成员)。 */
  accounts: MixedBalanceMember[];
  /** 供 `computeWeightedQuotaPool` 扁平去重与容量加权的底层成员列表。 */
  poolMembers: QuotaPoolMemberInput[];
}

function sameSource(source: HostSourceRouteMember, candidate: HostExpandedRoute['candidates'][number]): boolean {
  return (candidate.agentDeviceId ?? null) === (source.agentDeviceId ?? null)
    && candidate.providerId === source.providerId
    && (!source.accountId || candidate.accountId === source.accountId);
}

/** 只保留某条展开路由(单个模型)实际支持的合并来源成员。 */
function filterSourcesForExpanded(
  sources: readonly HostSourceRouteMember[],
  expanded: HostExpandedRoute,
): HostSourceRouteMember[] {
  return sources.filter((source) => expanded.candidates.some((candidate) => sameSource(source, candidate)));
}

/** 这一轮里每个路由、每个多账号供应商的混合余额；键见 mixedBalanceKeyOf*。读不到数的不在结果里。 */
export function buildMobileMixedBalances(input: MixedBalanceInput, onRefreshAt?: (atMs: number) => void): Map<string, MobileMixedBalance> {
  const { payload, nowMs, model: defaultModel = null } = input;
  const out = new Map<string, MobileMixedBalance>();
  const leftOfAccount = (account: BalancePoolAccount, model: PluginQuotaModelRef | null): number | null =>
    (account.left !== undefined ? account.left : accountRemainingPercent(account.usage, nowMs, model));

  /**
   * 一个供应商(在某台电脑上)这一格：它下面在用的账号的平均；账号读不到时用选路时读到的那一份。
   * `picked`：路由点名了它的哪几个账号(账号 id → 在路由里是不是被关掉了)，只算点名的、没关掉的。
   */
  const providerCell = (
    deviceId: string | null,
    providerId: string,
    picked?: ReadonlyMap<string, boolean>,
    model: PluginQuotaModelRef | null = defaultModel,
  ): Cell => {
    const fallback = (): number | null => {
      const modelId = model?.id ?? undefined;
      if (!picked) return input.routeLeftOf(deviceId, providerId, undefined, modelId);
      const values = [...picked].filter(([, off]) => !off).map(([id]) => input.routeLeftOf(deviceId, providerId, id, modelId));
      // 每个账号的试算读数已取最紧窗口；合并不同账号时与账号池路径一样取平均。
      return averageRemainingPercent(values);
    };
    const fallbackMembers = (): QuotaPoolMemberInput[] => {
      const modelId = model?.id ?? undefined;
      if (!picked) {
        const val = input.routeLeftOf(deviceId, providerId, undefined, modelId);
        const key = `${deviceId ?? ''}\u0000${providerId}${modelId ? `\u0000${modelId}` : ''}`;
        return [{
          id: key,
          dedupeKey: key,
          name: input.memberName(deviceId, providerId),
          family: providerId,
          remainingPercent: val,
          model,
        }];
      }
      return [...picked].map(([id, isOff]) => {
        const key = `${deviceId ?? ''}\u0000${providerId}\u0000${id}${modelId ? `\u0000${modelId}` : ''}`;
        return {
          id: key,
          dedupeKey: key,
          name: input.memberName(deviceId, providerId),
          family: providerId,
          remainingPercent: input.routeLeftOf(deviceId, providerId, id, modelId),
          off: isOff,
          model,
        };
      });
    };
    if (deviceId && input.isShare(deviceId)) {
      const fb = fallback();
      return {
        left: fb,
        expiring: [],
        accounts: [],
        poolMembers: fallbackMembers(),
      };
    }
    const pool = input.poolOf(deviceId, providerId);
    const listed = (pool?.accounts ?? [])
      .map((account, index) => ({ account, index }))
      .filter(({ account }) => (picked ? !!account.id && picked.has(account.id) : !(deviceId && isUnusedDefault(account))));
    // 被控电脑上只有一个账号的连接：这一格就写这个账号的数(暂停了也写：没有别的账号可换)。
    const single = !picked && !deviceId && listed.length === 1;
    const rows = listed.map(({ account, index }) => {
      const name = account.identity?.trim() || input.accountName(index + 1);
      const off = !single && (!!account.paused || picked?.get(account.id ?? '') === true);
      const key = account.accountKey ?? `${deviceId ?? ''}\u0000${providerId}\u0000${account.id ?? index}`;
      const soon = off ? null : accountResetSoon(account.usage, nowMs, model, onRefreshAt);
      const bucketKey = quotaUsageBucketKey(account.usage, model, nowMs);
      const memberInput: QuotaPoolMemberInput = {
        id: `${deviceId ?? ''}\u0000${providerId}\u0000${account.id ?? index}`,
        dedupeKey: bucketKey ? JSON.stringify([key, bucketKey]) : key,
        name,
        family: providerId,
        plan: account.plan ?? null,
        usage: account.usage ?? null,
        remainingPercent: account.left !== undefined ? account.left : undefined,
        capacity: account.capacity ?? null,
        model,
        off,
      };
      return { key, name, off, left: leftOfAccount(account, model), soon, memberInput };
    });
    const rowMembers = rows.map((row) => row.memberInput);
    const weighted = computeWeightedQuotaPool(rowMembers, nowMs);
    const useFallback = weighted.usableNowPercent === null;
    return {
      left: useFallback ? fallback() : weighted.usableNowPercent,
      expiring: rows.flatMap((row) => (row.soon ? [{ key: row.key, poolKey: row.memberInput.dedupeKey ?? row.key, name: row.name, ...row.soon }] : [])),
      accounts: rows.map(({ key, name, off, left }) => ({ key, name, off, left })),
      poolMembers: useFallback ? fallbackMembers() : rowMembers,
    };
  };

  const computeMembers = (
    sources: readonly HostSourceRouteMember[],
    model: PluginQuotaModelRef | null,
    expanded?: HostExpandedRoute,
    children: readonly HostExpandedRoute[] = [],
  ): { members: MixedBalanceMember[]; expiring: ExpiringQuota[]; poolMembers: QuotaPoolMemberInput[] } => {
    const cells = new Map<string, { deviceId: string | null; providerId: string; sources: HostSourceRoute['sources']; picked: Map<string, boolean> }>();
    for (const source of sources) {
      const deviceId = source.agentDeviceId ?? null;
      // 只并同名模型的来源(别家的插件引擎)在这条路由里单独算一格。
      const key = `${source.sameModelsOnly ? 'same\u0000' : ''}${deviceId ?? ''}\u0000${source.providerId}`;
      const cell = cells.get(key) ?? { deviceId, providerId: source.providerId, sources: [], picked: new Map<string, boolean>() };
      cell.sources.push(source);
      if (source.accountId && !deviceId) cell.picked.set(source.accountId, source.off === true && cell.picked.get(source.accountId) !== false);
      cells.set(key, cell);
    }
    const expiring: ExpiringQuota[] = [];
    const poolMembers: QuotaPoolMemberInput[] = [];
    const members = [...cells].map(([key, cell]): MixedBalanceMember => {
      const off = cell.sources.every((source) => source.off === true);
      const inCell = (candidate: HostExpandedRoute['candidates'][number]) => !candidate.off
        && (candidate.agentDeviceId ?? null) === cell.deviceId && candidate.providerId === cell.providerId
        && (cell.picked.size === 0 || (candidate.accountId && cell.picked.has(candidate.accountId)));
      const readModel = (ref: PluginQuotaModelRef | null) => providerCell(
        cell.deviceId, cell.providerId, cell.picked.size > 0 ? cell.picked : undefined, ref,
      );
      const name = input.memberName(cell.deviceId, cell.providerId);
      if (cell.sources[0]?.sameModelsOnly) {
        // 只读这条路由向插件借用的模型。没读到时保留未知，不能借用其它路由采到的供应商总读数。
        const models = new Map<string, PluginQuotaModelRef>();
        for (const child of expanded ? [expanded] : children) {
          for (const candidate of child.candidates.filter((item) => !item.off && cell.sources.some((source) => !source.off && sameSource(source, item)))) {
            models.set(candidate.model, { id: candidate.model, displayName: child.name });
          }
        }
        let left: number | null = null;
        let tightestMembers: QuotaPoolMemberInput[] = [];
        for (const ref of models.values()) {
          const read = readModel(ref);
          if (read.left !== null && (left === null || read.left < left)) {
            left = read.left;
            tightestMembers = read.poolMembers;
          }
          if (!off) expiring.push(...read.expiring);
        }
        if (!off) {
          if (tightestMembers.length > 0) poolMembers.push(...tightestMembers);
          else if (left !== null) poolMembers.push({ id: key, dedupeKey: key, name, family: cell.providerId, remainingPercent: left });
        }
        return { key, name, left, off };
      }
      const member = expanded?.candidates.find(inCell);
      const read = readModel(member ? { id: member.model, displayName: expanded?.name } : model);
      if (!off) {
        expiring.push(...read.expiring);
        poolMembers.push(...read.poolMembers);
      }
      return { key, name, left: read.left, off };
    });
    return { members, expiring, poolMembers };
  };
  const settle = (
    key: string,
    name: string,
    members: MixedBalanceMember[],
    expiring: readonly ExpiringQuota[],
    poolMembers: readonly QuotaPoolMemberInput[],
  ): MobileMixedBalance | null => {
    const weighted = computeWeightedQuotaPool(poolMembers, nowMs);
    const left = weighted.usableNowPercent ?? averageRemainingPercent(members.filter((member) => !member.off).map((member) => member.left));
    if (left === null) return null;
    const balance: MobileMixedBalance = {
      name,
      left,
      members,
      expiring: earliestExpiringPerAccount(expiring),
      pool: weighted.usableNowPercent !== null ? weighted : null,
    };
    out.set(key, balance);
    return balance;
  };

  // 合并整个供应商的路由：一个成员(供应商，在哪台电脑上)一格；被控电脑上按账号拆开的几个来源仍是同一格。
  const sourceRoutes = (payload?.sourceRoutes ?? []).filter((route) => !route.hidden);
  const sourceRouteById = new Map(sourceRoutes.map((route) => [route.id, route]));
  const bySourceRoute = new Map<string, { balance: MobileMixedBalance; poolMembers: QuotaPoolMemberInput[] }>();
  for (const route of sourceRoutes) {
    const children = (payload?.expandedRoutes ?? []).filter((item) => item.parent.id === route.id);
    const expanded = children.find((item) => item.id === input.expandedRouteId);
    const { members, expiring, poolMembers } = computeMembers(route.sources, defaultModel, expanded, children.filter((item) => !item.hidden));
    const balance = settle(mixedBalanceKeyOfSourceRoute(route.id), route.name, members, expiring, poolMembers);
    if (balance) bySourceRoute.set(route.id, { balance, poolMembers });
  }

  // 用户自己按模型排的路由：一个来源一格。引用合并的供应商的那一行按该模型对应的展开路由算(只算支持该模型的成员与配额窗口)。
  for (const route of payload?.userRoutes ?? []) {
    const expiring: ExpiringQuota[] = [];
    const routePoolMembers: QuotaPoolMemberInput[] = [];
    const members = route.candidates.map((candidate, index): MixedBalanceMember => {
      const off = candidate.off === true;
      const key = `${index}\u0000${candidate.providerId}\u0000${candidate.model}`;
      if (candidate.mergedRouteId) {
        const owner = sourceRouteById.get(candidate.mergedRouteId);
        const expanded = owner
          ? expandedForCandidate(payload?.expandedRoutes ?? [], candidate)
          : undefined;
        if (owner && expanded && expanded.candidates.length > 0) {
          const filtered = filterSourcesForExpanded(owner.sources, expanded);
          const scopedModel: PluginQuotaModelRef = {
            id: expanded.candidates[0]?.model ?? candidate.model,
            displayName: expanded.name,
          };
          const { members: scopedMembers, expiring: scopedExpiring, poolMembers: scopedPoolMembers } = computeMembers(
            filtered.length > 0 ? filtered : owner.sources,
            scopedModel,
            expanded,
          );
          const scopedWeighted = computeWeightedQuotaPool(scopedPoolMembers, nowMs);
          const left = scopedWeighted.usableNowPercent ?? averageRemainingPercent(scopedMembers.filter((member) => !member.off).map((member) => member.left));
          if (!off) {
            expiring.push(...scopedExpiring);
            routePoolMembers.push(...scopedPoolMembers);
          }
          return { key, name: `${input.candidateName(candidate)} · ${owner.name}`, left, off };
        }
        const merged = bySourceRoute.get(candidate.mergedRouteId);
        if (merged) {
          if (!off) {
            expiring.push(...merged.balance.expiring);
            routePoolMembers.push(...merged.poolMembers);
          }
          return { key, name: `${input.candidateName(candidate)} · ${merged.balance.name}`, left: merged.balance.left, off };
        }
      }
      const deviceId = candidate.agentDeviceId ?? null;
      const candidateModel: PluginQuotaModelRef = { id: candidate.model };
      const read = providerCell(
        deviceId,
        candidate.providerId,
        candidate.accountId && !deviceId ? new Map([[candidate.accountId, false]]) : undefined,
        candidateModel,
      );
      if (!off) {
        expiring.push(...read.expiring);
        routePoolMembers.push(...read.poolMembers);
      }
      return { key, name: input.candidateName(candidate), left: read.left, off };
    });
    settle(mixedBalanceKeyOfUserRoute(route.id), route.name, members, expiring, routePoolMembers);
  }

  // 被控电脑上自己有几个账号的供应商：成员是它的账号。并进了合并路由的也算(2026-11-30 起成员照常单独列出，它那一项
  // 写的数要和路由里它那一格是同一个算法，不能一处写最紧的窗口、一处写周限)。
  for (const providerId of input.localProviderIds) {
    const picked = input.localPickedAccounts?.get(providerId);
    const accounts = input.poolOf(null, providerId)?.accounts ?? [];
    const matchedCount = picked
      ? accounts.filter((account) => !!account.id && picked.has(account.id)).length
      : accounts.length;
    if (matchedCount < 2) continue;
    const read = providerCell(null, providerId, picked, defaultModel);
    settle(mixedBalanceKeyOfProvider(providerId), input.memberName(null, providerId), read.accounts, read.expiring, read.poolMembers);
  }
  return out;
}

/** 与余额计算看同一批账号；取下一次提醒变化、窗口过期或 Codex 重新选桶的时刻。 */
export function buildMobileMixedBalanceSnapshot(input: MixedBalanceInput) {
  const { nowMs } = input;
  let nextResetAtMs: number | null = null;
  const consider = (at: number) => {
    if (Number.isFinite(at) && at > nowMs && (nextResetAtMs === null || at < nextResetAtMs)) nextResetAtMs = at;
  };
  const seen = new Set<BalanceAccountUsage>();
  const balances = buildMobileMixedBalances({
    ...input,
    poolOf: (deviceId, providerId) => {
      const pool = input.poolOf(deviceId, providerId);
      for (const { usage } of pool?.accounts ?? []) {
        if (!usage || seen.has(usage)) continue;
        seen.add(usage);
        const { claude, codex, plugin } = usage;
        for (const window of [claude?.fiveHour, claude?.sevenDay, ...(Array.isArray(claude?.scoped) ? claude.scoped : [])]) {
          if (typeof window?.resetsAt === 'number') consider(window.resetsAt * 1000);
        }
        for (const bucket of Object.values(codex?.buckets ?? {})) {
          for (const window of [bucket?.primary, bucket?.secondary]) {
            if (typeof window?.resetsAt === 'number') consider(window.resetsAt * 1000);
          }
        }
        const staleAt = nextCodexBucketStaleAtMs(codex?.buckets, nowMs);
        if (staleAt !== null) consider(staleAt + 1); // 桶在宽限结束后的第一毫秒移出匹配。
        for (const window of Array.isArray(plugin?.windows) ? plugin.windows : []) {
          if (typeof window?.resetsAt === 'number') consider(window.resetsAt);
        }
      }
      return pool;
    },
  }, consider);
  return { balances, nextResetAtMs };
}

/**
 * 读不到账号、要靠被控电脑选路时的读数来写余额的成员，分别在哪几条路由里：只为这些路由向被控电脑问一次(useMixedBalanceSnapshot)，
 * 账号都读得到的路由不问。自定义路由引用的合并模型按模型逐条试算，总览只补读还没有样本的成员。
 */
export function routeQuotaProbes(
  payload: HostModelGroupsPayload | null | undefined,
  readable: (deviceId: string | null, providerId: string) => boolean,
): string[] {
  const probes = new Set<string>();
  const userRoutes = payload?.userRoutes ?? [];
  for (const route of (payload?.sourceRoutes ?? []).filter((item) => !item.hidden)) {
    const unreadable = route.sources.filter((source) => !source.off && !readable(source.agentDeviceId ?? null, source.providerId));
    const children = (payload?.expandedRoutes ?? []).filter((child) => !child.hidden && child.parent.id === route.id);
    // 普通成员用一个可读样本；只借同名模型的成员必须覆盖每个实际参与的模型。
    const needsOf = (child: HostExpandedRoute) => unreadable.flatMap((source) =>
      child.candidates.filter((member) => !member.off && sameSource(source, member)).map((member) =>
        routeQuotaReadingKey(source.agentDeviceId ?? null, source.providerId, source.accountId, source.sameModelsOnly ? member.model : undefined),
      ));
    const referenced = new Set(userRoutes.flatMap((userRoute) => userRoute.candidates.flatMap((candidate) => {
      if (candidate.off || candidate.mergedRouteId !== route.id) return [];
      const child = expandedForCandidate(children, candidate);
      return child ? [child] : [];
    })));
    const needsByChild = new Map(children.map((child) => [child, needsOf(child)]));
    const wanted = new Set([...needsByChild.values()].flat());
    for (const child of [...referenced, ...children]) {
      const hit = needsByChild.get(child) ?? [];
      if (hit.length === 0 || (!referenced.has(child) && !hit.some((key) => wanted.has(key)))) continue;
      probes.add(child.id);
      for (const key of hit) wanted.delete(key);
    }
  }
  for (const route of userRoutes) {
    if (route.candidates.some((candidate) => !candidate.off && !candidate.mergedRouteId
      && !readable(candidate.agentDeviceId ?? null, candidate.providerId))) probes.add(route.id);
  }
  return [...probes];
}

function expandedForCandidate(routes: readonly HostExpandedRoute[], candidate: HostUserRouteCandidate): HostExpandedRoute | undefined {
  return routes.find((route) => !route.hidden && route.parent.id === candidate.mergedRouteId
    && (candidate.mergedModel
      ? (route.parent.model ?? route.id) === candidate.mergedModel
      : route.candidates.some((member) => member.model === candidate.model)));
}

/** 要读账号池的一处：`deviceId` 为 null 是被控电脑自己。 */
export interface BalancePoolTarget { deviceId: string | null; providerId: string }
/** 一个任务的混合余额看哪一份：结果里的键、只带上它自己的那份路由配置、要读哪几处的账号、按哪个模型筛窗口。 */
export interface SessionMixedBalanceScope {
  key: string;
  payload: HostModelGroupsPayload | null;
  localProviderIds: string[];
  localPickedAccounts?: ReadonlyMap<string, ReadonlyMap<string, boolean>>;
  targets: BalancePoolTarget[];
  model?: PluginQuotaModelRef | null;
  expandedRouteId?: string;
  title?: string | null;
}

/**
 * 这个任务该看哪一份：绑着合并供应商下某个模型的只看支持该模型的成员并按该模型配额窗口算(筛完仅剩单个账号时返回 null
 * 退回单账号显示)；绑着自定义路由的带上它引用的合并供应商及对应模型展开；没绑的看它的供应商并按当前模型筛窗口。
 */
export function sessionMixedBalanceScope(
  session: {
    modelGroupBinding?: { selection: { id: string }; parentId?: string; isSourceRoute?: true } | null;
    providerId?: string | null;
    model?: string | null;
    agentDeviceId?: string | null;
    agentKind?: string | null;
  },
  payload: HostModelGroupsPayload | null,
): SessionMixedBalanceScope | null {
  const standaloneScope = (): SessionMixedBalanceScope | null => {
    const providerId = session.providerId;
    if (!providerId || session.agentDeviceId || session.agentKind === 'acp') return null;
    return {
      key: mixedBalanceKeyOfProvider(providerId),
      payload: null,
      localProviderIds: [providerId],
      targets: [{ deviceId: null, providerId }],
      ...(session.model ? { model: { id: session.model } } : {}),
    };
  };
  const binding = session.modelGroupBinding;
  if (!binding) return standaloneScope();
  if (!payload) return null;
  const sourceRouteId = binding.parentId ?? (binding.isSourceRoute ? binding.selection.id : null);
  if (sourceRouteId) {
    const sourceRoute = payload.sourceRoutes.find((route) => route.id === sourceRouteId && !route.hidden);
    if (!sourceRoute) return standaloneScope();
    const expanded = payload.expandedRoutes.find((route) => !route.hidden && route.parent.id === sourceRouteId
      && (binding.parentId ? route.id === binding.selection.id : route.candidates.some((candidate) =>
        candidate.model === session.model && candidate.providerId === session.providerId
          && (candidate.agentDeviceId ?? null) === (session.agentDeviceId ?? null))));
    if (expanded && expanded.candidates.length > 0) {
      const effectiveModelId = expanded.candidates[0]?.model || session.model || null;
      const scopedModel: PluginQuotaModelRef = effectiveModelId
        ? { id: effectiveModelId, displayName: expanded.name }
        : { id: expanded.name, displayName: expanded.name };
      const title = `${expanded.name} · ${sourceRoute.name}`;
      const distinct = new Set(expanded.candidates.map((item) => `${item.agentDeviceId ?? ''}\u0000${item.providerId}`));
      const onlyLocal = distinct.size === 1 && !expanded.candidates[0]!.agentDeviceId ? expanded.candidates[0]!.providerId : null;
      if (onlyLocal) {
        if (expanded.candidates.some((item) => !!item.accountId)) {
          const offKeys = new Set(sourceRoute.sources.filter((item) => item.off)
            .map((item) => `${item.agentDeviceId ?? ''}\u0000${item.providerId}\u0000${item.accountId ?? ''}`));
          const picked = new Map<string, boolean>();
          for (const item of expanded.candidates) {
            if (!item.accountId) continue;
            const isOff = item.off === true || offKeys.has(`${item.agentDeviceId ?? ''}\u0000${item.providerId}\u0000${item.accountId}`);
            picked.set(item.accountId, isOff && picked.get(item.accountId) !== false);
          }
          // 仅 1 个账号提供该模型时退回单账号显示。
          if (picked.size < 2) return null;
          return {
            key: mixedBalanceKeyOfProvider(onlyLocal),
            payload: null,
            localProviderIds: [onlyLocal],
            localPickedAccounts: new Map<string, ReadonlyMap<string, boolean>>([[onlyLocal, picked]]),
            targets: [{ deviceId: null, providerId: onlyLocal }],
            model: scopedModel,
            title,
          };
        }
        return {
          key: mixedBalanceKeyOfProvider(onlyLocal),
          payload: null,
          localProviderIds: [onlyLocal],
          targets: [{ deviceId: null, providerId: onlyLocal }],
          model: scopedModel,
          title,
        };
      }
      const filtered = filterSourcesForExpanded(sourceRoute.sources, expanded);
      const scopedRoute: HostSourceRoute = {
        ...sourceRoute,
        sources: filtered.length > 0 ? filtered : sourceRoute.sources,
      };
      return {
        key: mixedBalanceKeyOfSourceRoute(sourceRoute.id),
        payload: {
          groups: [],
          sourceRoutes: [scopedRoute],
          expandedRoutes: [expanded],
        },
        localProviderIds: [],
        targets: scopedRoute.sources.map((source) => ({ deviceId: source.agentDeviceId ?? null, providerId: source.providerId })),
        model: scopedModel,
        expandedRouteId: expanded.id,
        title,
      };
    }
    return {
      key: mixedBalanceKeyOfSourceRoute(sourceRoute.id),
      payload: {
        groups: [],
        sourceRoutes: [sourceRoute],
        expandedRoutes: payload.expandedRoutes.filter((route) => route.parent.id === sourceRoute.id),
      },
      localProviderIds: [],
      targets: sourceRoute.sources.map((source) => ({ deviceId: source.agentDeviceId ?? null, providerId: source.providerId })),
      ...(session.model ? { model: { id: session.model } } : {}),
    };
  }
  const userRoute = payload.userRoutes?.find((route) => route.id === binding.selection.id);
  if (!userRoute) return null;
  // 自己排的路由里引用了合并的供应商的那几行，连同被引用的那几条及对应展开模型一起带上。
  const sourceRouteIds = new Set(userRoute.candidates.flatMap((candidate) => candidate.mergedRouteId ?? []));
  const sourceRoutes = payload.sourceRoutes.filter((route) => !route.hidden && sourceRouteIds.has(route.id));
  const referencedExpanded = [...new Set(userRoute.candidates.flatMap((candidate) => {
    if (!candidate.mergedRouteId || !sourceRouteIds.has(candidate.mergedRouteId)) return [];
    const route = expandedForCandidate(payload.expandedRoutes, candidate);
    return route ? [route] : [];
  }))];
  const expandedRoutes = referencedExpanded.length > 0
    ? referencedExpanded
    : payload.expandedRoutes.filter((route) => sourceRouteIds.has(route.parent.id));
  const mergedTargets = sourceRoutes.flatMap((route) => {
    const matched = referencedExpanded.filter((item) => item.parent.id === route.id);
    if (matched.length === 0) return route.sources;
    return route.sources.filter((source) => matched.some((item) => filterSourcesForExpanded([source], item).length > 0));
  });
  return {
    key: mixedBalanceKeyOfUserRoute(binding.selection.id),
    payload: {
      groups: [],
      sourceRoutes,
      expandedRoutes,
      userRoutes: [userRoute],
    },
    localProviderIds: [],
    targets: [
      ...mergedTargets,
      ...userRoute.candidates.filter((candidate) => !candidate.mergedRouteId && candidate.agentKind !== 'acp'),
    ].map((source) => ({ deviceId: source.agentDeviceId ?? null, providerId: source.providerId })),
  };
}

const record = (value: unknown): Record<string, unknown> | null =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim().slice(0, 256) : '');
export const routeQuotaReadingKey = (deviceId: string | null, providerId: string, accountId?: string, modelId?: string) =>
  `${deviceId ?? ''}\u0000${providerId}\u0000${accountId ?? ''}${modelId ? `\u0000${modelId}` : ''}`;

// 同一来源同一重置时刻只保留最紧读数；不同重置时刻分别保留，避免短窗口到期时丢掉仍有效的读数。
export type RouteQuotaSamples = Map<string, Map<number | null, number>>;

export function parseRouteQuotaReadings(raw: unknown, nowMs: number, into: RouteQuotaSamples = new Map()): RouteQuotaSamples {
  const trace = record(raw)?.trace;
  if (!Array.isArray(trace)) return into;
  for (const item of trace.slice(0, 64)) {
    const entry = record(item);
    const providerId = text(entry?.providerId);
    const quota = record(entry?.quota);
    const used = quota?.usedPercent;
    if (!providerId || typeof used !== 'number' || !Number.isFinite(used)) continue;
    const reset = quota?.resetAtMs;
    const resetAtMs = typeof reset === 'number' && Number.isFinite(reset) ? reset : null;
    if (resetAtMs !== null && resetAtMs <= nowMs) continue;
    const left = Math.max(0, Math.min(100, Math.round(100 - used)));
    const deviceId = text(entry?.agentDeviceId) || null;
    const accountId = text(entry?.accountId) || undefined;
    const modelId = text(entry?.model) || undefined;
    const keys = [routeQuotaReadingKey(deviceId, providerId, accountId), routeQuotaReadingKey(deviceId, providerId)];
    if (modelId) keys.push(routeQuotaReadingKey(deviceId, providerId, accountId, modelId), routeQuotaReadingKey(deviceId, providerId, undefined, modelId));
    for (const key of new Set(keys)) {
      const samples = into.get(key) ?? new Map<number | null, number>();
      samples.set(resetAtMs, Math.min(samples.get(resetAtMs) ?? 100, left));
      into.set(key, samples);
    }
  }
  return into;
}

/** 读取当前还有效的模型/账号读数，并找下一次需要就地重算的时刻。 */
export function currentRouteQuotaReadings(samples: RouteQuotaSamples, nowMs: number): {
  readings: ReadonlyMap<string, number>;
  nextResetAtMs: number | null;
} {
  const readings = new Map<string, number>();
  let nextResetAtMs: number | null = null;
  for (const [key, windows] of samples) {
    for (const [resetAtMs, left] of windows) {
      if (resetAtMs !== null) {
        if (resetAtMs <= nowMs) continue;
        nextResetAtMs = nextResetAtMs === null ? resetAtMs : Math.min(nextResetAtMs, resetAtMs);
      }
      readings.set(key, Math.min(readings.get(key) ?? 100, left));
    }
  }
  return { readings, nextResetAtMs };
}
