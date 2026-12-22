import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  accountRemainingPercent,
  accountResetSoon,
  averageRemainingPercent,
  earliestExpiringPerAccount,
  type BalanceAccountUsage,
  type ExpiringQuota,
  type PluginWindowMatchOptions,
} from '@cindy/maker-shared/mixed-balance';
import {
  computeWeightedQuotaPool,
  quotaUsageBucketKey,
  type QuotaPoolMemberInput,
  type WeightedQuotaPoolResult,
} from '@cindy/maker-shared/quota-pool-math';
import type { SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';
import { nextCodexBucketStaleAtMs } from '@cindy/maker-shared/codex-usage-buckets';
import { parsePluginQuotaWindowLabel, type PluginQuotaModelRef } from '@cindy/maker-shared/plugin-engine-quota';
import { sharedQuotaMembers, type SharedQuotaAccounts } from './mobileSharedQuota';
import { modelBrand } from '@cindy/model-providers/model-brand';
import {
  MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX,
  type HostExpandedRoute,
  type HostModelGroupsPayload,
  type HostSourceRoute,
  type HostSourceRouteMember,
  type HostUserRouteCandidate,
} from './sourceRouteProviders';

export interface BalancePoolAccount {
  id?: string;
  paused?: boolean;
  status?: string;
  running?: number;
  identity?: string;
  accountKey?: string;
  plan?: string | null;
  capacity?: readonly SubscriptionCapacityEstimate[] | null;
  usage?: BalanceAccountUsage;
  left?: number | null;
}
export interface BalancePool {
  accounts: readonly BalancePoolAccount[];
}

export interface MixedBalanceMember {
  key: string;
  name: string;
  left: number | null;
  off: boolean;
}

export interface MobileMixedBalance {
  name: string;
  left: number | null;
  members: MixedBalanceMember[];
  expiring: ExpiringQuota[];
  pool?: WeightedQuotaPoolResult | null;
}

export interface MixedBalanceInput {
  payload: HostModelGroupsPayload | null | undefined;
  localProviderIds: readonly string[];
  localPickedAccounts?: ReadonlyMap<string, ReadonlyMap<string, boolean>>;
  model?: PluginQuotaModelRef | null;
  poolOf(deviceId: string | null, providerId: string): BalancePool | undefined;
  sharedQuotaAccounts?: SharedQuotaAccounts;
  routeLeftOf(deviceId: string | null, providerId: string, accountId?: string, modelId?: string): number | null;
  expandedRouteId?: string;
  isShare(deviceId: string): boolean;
  memberName(deviceId: string | null, providerId: string): string;
  candidateName(candidate: HostUserRouteCandidate): string;
  accountName(index: number): string;
  nowMs: number;
}

export const mixedBalanceKeyOfProvider = (providerId: string): string => providerId;
export const mixedBalanceKeyOfSourceRoute = (routeId: string): string => `${MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX}${routeId}`;
export const mixedBalanceKeyOfUserRoute = (routeId: string): string => `route:${routeId}`;

const isUnusedDefault = (account: BalancePoolAccount): boolean =>
  account.id === 'default' && account.status === 'signed-out' && (account.running ?? 0) === 0 && !account.identity;

interface Cell {
  left: number | null;
  expiring: ExpiringQuota[];
  accounts: MixedBalanceMember[];
  poolMembers: QuotaPoolMemberInput[];
}

function sameSource(source: HostSourceRouteMember, candidate: HostExpandedRoute['candidates'][number]): boolean {
  return (candidate.agentDeviceId ?? null) === (source.agentDeviceId ?? null)
    && candidate.providerId === source.providerId
    && (!source.accountId || candidate.accountId === source.accountId);
}

function filterSourcesForExpanded(
  sources: readonly HostSourceRouteMember[],
  expanded: HostExpandedRoute,
): HostSourceRouteMember[] {
  return sources.filter((source) => expanded.candidates.some((candidate) => sameSource(source, candidate)));
}

function isGoogleGeminiModel(model: { id?: string | null; displayName?: string | null }): boolean {
  const id = model.id?.trim() ?? '';
  if (id) {
    const brand = modelBrand({ id });
    if (brand) return brand.key === 'google';
    if (/^gemini(?:-|$)/i.test(id)) return true;
  }
  return /\bgemini\b/i.test(model.displayName ?? '');
}

function geminiModelsFromWindows(
  windows: readonly { label?: string | null; models?: readonly string[] }[] | null | undefined,
): PluginQuotaModelRef[] {
  const seen = new Set<string>();
  const models: PluginQuotaModelRef[] = [];
  for (const window of windows ?? []) {
    if (!Array.isArray(window.models)) continue;
    const geminiGroup = /\bgemini\b/i.test(parsePluginQuotaWindowLabel(window.label ?? '').groupName ?? '');
    for (const rawId of window.models) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      if (!geminiGroup && !isGoogleGeminiModel({ id })) continue;
      seen.add(id);
      models.push({ id, displayName: id });
    }
  }
  return models.length > 0 ? models : [{ id: 'gemini', displayName: 'Gemini' }];
}

function isGeminiSourceRoute(route: HostSourceRoute): boolean {
  if (route.id === 'auto:antigravity') return true;
  const merged = route.sources.filter((source) => !source.off && !source.sameModelsOnly);
  return merged.length > 0
    && merged.some((source) => isAntigravityProviderId(source.providerId))
    && merged.every((source) => isAntigravityProviderId(source.providerId) || source.providerId === 'google');
}

export function buildMobileMixedBalances(input: MixedBalanceInput, onRefreshAt?: (atMs: number) => void): Map<string, MobileMixedBalance> {
  const { payload, nowMs, model: defaultModel = null } = input;
  const out = new Map<string, MobileMixedBalance>();
  const leftOfAccount = (
    account: BalancePoolAccount,
    model: PluginQuotaModelRef | null,
    matchOptions?: PluginWindowMatchOptions,
  ): number | null =>
    (account.left !== undefined ? account.left : accountRemainingPercent(account.usage, nowMs, model, matchOptions));

  const providerCell = (
    deviceId: string | null,
    providerId: string,
    picked?: ReadonlyMap<string, boolean>,
    model: PluginQuotaModelRef | null = defaultModel,
    geminiFallback = false,
  ): Cell => {
    const knownMultiPool = isAntigravityProviderId(providerId);
    const matchOptions: PluginWindowMatchOptions | undefined = knownMultiPool
      ? { strictModelMatch: true, knownMultiPool: true }
      : undefined;
    const resolveAccountModel = (account: BalancePoolAccount): { model: PluginQuotaModelRef | null; left: number | null } => {
      const directLeft = leftOfAccount(account, model, matchOptions);
      if (directLeft !== null || !geminiFallback) return { model, left: directLeft };
      let tightest: { model: PluginQuotaModelRef; left: number } | null = null;
      for (const fallbackModel of geminiModelsFromWindows(account.usage?.plugin?.windows)) {
        const left = leftOfAccount(account, fallbackModel, matchOptions);
        if (left !== null && (!tightest || left < tightest.left)) tightest = { model: fallbackModel, left };
      }
      return tightest ? { model: tightest.model, left: tightest.left } : { model, left: null };
    };
    const fallback = (): number | null => {
      const modelId = model?.id ?? undefined;
      if (!picked) return input.routeLeftOf(deviceId, providerId, undefined, modelId);
      const values = [...picked].filter(([, off]) => !off).map(([id]) => input.routeLeftOf(deviceId, providerId, id, modelId));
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
      const accounts = input.sharedQuotaAccounts?.get(deviceId);
      if (accounts) {
        const poolMembers = sharedQuotaMembers(
          accounts, deviceId, providerId, input.memberName(deviceId, providerId), model, nowMs, onRefreshAt,
        );
        return { left: computeWeightedQuotaPool(poolMembers, nowMs).usableNowPercent, expiring: [], accounts: [], poolMembers };
      }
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
    const single = !picked && !deviceId && listed.length === 1;
    const rows = listed.map(({ account, index }) => {
      const name = account.identity?.trim() || input.accountName(index + 1);
      const off = !single && (!!account.paused || picked?.get(account.id ?? '') === true);
      const key = account.accountKey ?? `${deviceId ?? ''}\u0000${providerId}\u0000${account.id ?? index}`;
      const resolved = resolveAccountModel(account);
      const soon = off ? null : accountResetSoon(account.usage, nowMs, resolved.model, onRefreshAt, matchOptions);
      const bucketKey = quotaUsageBucketKey(account.usage, resolved.model, nowMs, matchOptions);
      const memberInput: QuotaPoolMemberInput = {
        id: `${deviceId ?? ''}\u0000${providerId}\u0000${account.id ?? index}`,
        dedupeKey: bucketKey ? JSON.stringify([key, bucketKey]) : key,
        name,
        family: providerId,
        plan: account.plan ?? null,
        usage: account.usage ?? null,
        remainingPercent: account.left !== undefined ? account.left : undefined,
        capacity: account.capacity ?? null,
        model: resolved.model,
        off,
      };
      return { key, name, off, left: resolved.left, soon, memberInput };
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
    geminiProvider = false,
  ): { members: MixedBalanceMember[]; expiring: ExpiringQuota[]; poolMembers: QuotaPoolMemberInput[] } => {
    const cells = new Map<string, { deviceId: string | null; providerId: string; sources: HostSourceRoute['sources']; picked: Map<string, boolean> }>();
    for (const source of sources) {
      const deviceId = source.agentDeviceId ?? null;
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
      const readModel = (ref: PluginQuotaModelRef | null, geminiFallback = false) => providerCell(
        cell.deviceId, cell.providerId, cell.picked.size > 0 ? cell.picked : undefined, ref, geminiFallback,
      );
      const name = input.memberName(cell.deviceId, cell.providerId);
      if (cell.sources[0]?.sameModelsOnly) {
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
      if (!expanded && !model && geminiProvider && isAntigravityProviderId(cell.providerId)) {
        const models = new Map<string, PluginQuotaModelRef>();
        for (const child of children) {
          for (const candidate of child.candidates.filter((item) => inCell(item) && isGoogleGeminiModel({ id: item.model, displayName: child.name }))) {
            models.set(candidate.model, { id: candidate.model, displayName: child.name });
          }
        }
        if (models.size === 0) models.set('gemini', { id: 'gemini', displayName: 'Gemini' });
        let left: number | null = null;
        let tightestMembers: QuotaPoolMemberInput[] = [];
        for (const ref of models.values()) {
          const read = readModel(ref, true);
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

  const sourceRoutes = (payload?.sourceRoutes ?? []).filter((route) => !route.hidden);
  const sourceRouteById = new Map(sourceRoutes.map((route) => [route.id, route]));
  const bySourceRoute = new Map<string, { balance: MobileMixedBalance; poolMembers: QuotaPoolMemberInput[] }>();
  for (const route of sourceRoutes) {
    const children = (payload?.expandedRoutes ?? []).filter((item) => item.parent.id === route.id);
    const expanded = children.find((item) => item.id === input.expandedRouteId);
    const { members, expiring, poolMembers } = computeMembers(
      route.sources, defaultModel, expanded, children.filter((item) => !item.hidden), isGeminiSourceRoute(route),
    );
    const balance = settle(mixedBalanceKeyOfSourceRoute(route.id), route.name, members, expiring, poolMembers);
    if (balance) bySourceRoute.set(route.id, { balance, poolMembers });
  }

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

  for (const providerId of input.localProviderIds) {
    const picked = input.localPickedAccounts?.get(providerId);
    const accounts = input.poolOf(null, providerId)?.accounts ?? [];
    const matchedCount = picked
      ? accounts.filter((account) => !!account.id && picked.has(account.id)).length
      : accounts.length;
    if (matchedCount < 2) continue;
    const geminiStandalone = !defaultModel && isAntigravityProviderId(providerId)
      ? providerCell(null, providerId, picked, { id: 'gemini', displayName: 'Gemini' }, true)
      : null;
    const read = geminiStandalone ?? providerCell(null, providerId, picked, defaultModel);
    settle(mixedBalanceKeyOfProvider(providerId), input.memberName(null, providerId), read.accounts, read.expiring, read.poolMembers);
  }
  return out;
}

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
        if (staleAt !== null) consider(staleAt + 1);
        for (const window of Array.isArray(plugin?.windows) ? plugin.windows : []) {
          if (typeof window?.resetsAt === 'number') consider(window.resetsAt);
        }
      }
      return pool;
    },
  }, consider);
  return { balances, nextResetAtMs };
}

export function routeQuotaProbes(
  payload: HostModelGroupsPayload | null | undefined,
  readable: (deviceId: string | null, providerId: string) => boolean,
  expandedRouteId?: string,
): string[] {
  const probes = new Set<string>();
  const userRoutes = payload?.userRoutes ?? [];
  for (const route of (payload?.sourceRoutes ?? []).filter((item) => !item.hidden)) {
    const geminiRoute = isGeminiSourceRoute(route);
    const unreadable = route.sources.filter((source) => !source.off && !readable(source.agentDeviceId ?? null, source.providerId));
    const rawChildren = (payload?.expandedRoutes ?? []).filter((child) => !child.hidden && child.parent.id === route.id);
    const children = geminiRoute
      ? [
          ...rawChildren.filter((child) => child.candidates.some((member) => isGoogleGeminiModel({ id: member.model, displayName: child.name }))),
          ...rawChildren.filter((child) => !child.candidates.some((member) => isGoogleGeminiModel({ id: member.model, displayName: child.name }))),
        ]
      : rawChildren;
    const referenced = new Set(userRoutes.flatMap((userRoute) => userRoute.candidates.flatMap((candidate) => {
      if (candidate.off || candidate.mergedRouteId !== route.id) return [];
      const child = expandedForCandidate(children, candidate);
      return child ? [child] : [];
    })));
    const needsOf = (child: HostExpandedRoute) => unreadable.flatMap((source) => {
      const geminiScoped = geminiRoute && !source.sameModelsOnly && isAntigravityProviderId(source.providerId);
      return child.candidates
        .filter((member) => !member.off && sameSource(source, member)
          && (!geminiScoped || child.id === expandedRouteId || referenced.has(child)
            || isGoogleGeminiModel({ id: member.model, displayName: child.name })))
        .map((member) =>
          routeQuotaReadingKey(
            source.agentDeviceId ?? null,
            source.providerId,
            source.accountId,
            source.sameModelsOnly || geminiScoped ? member.model : undefined,
          ),
        );
    });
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

export interface BalancePoolTarget { deviceId: string | null; providerId: string }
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
