import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import type { GhostHarnessUsage } from "@cindy/plugin-protocol";
import type { ProviderView } from "@cindy/model-providers/registry";
import {
  effectivePluginWindowMinutes,
  pickPluginEngineWeeklyQuota,
} from "@cindy/maker-shared/plugin-engine-quota";
import { isCodexBucketStale } from "@cindy/maker-shared/codex-usage-buckets";
import type { MobileCodexRateLimitsResult } from "@cindy/maker-shared/device-link-contract";
import {
  selectableSubscriptionAccount,
  subscriptionQuotaAccounts,
  subscriptionQuotaOverview,
} from "@cindy/maker-shared/subscription-selection";
import { isSharedTaskPeer } from "@cindy/device-link";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from "@/auth/authOwnerGeneration";
import {
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from "@/device-link/selfHostedRelayRouting";
import { isProviderShareAgentDeviceId } from "./providerShareAgentDevice";
import {
  hasCachedPluginEngineCatalogue,
  isPluginEngineSelectable,
  loadPluginEngines,
  normalizePluginEngines,
  pluginEngineChoiceKey,
  pluginEngineReportsUsage,
  pluginUsageReader,
  usePluginEngineCacheVersion,
  type MobilePluginEngine,
} from "./pluginEngines";
import { subscribeRemoteSubscriptionAccountsChanged } from "@/device-link/DeviceLinkContext";
import { useDeviceLinkPeerConnection } from "@/device-link/deviceLinkStateStore";
import { useDeviceLinkActions } from "@/device-link/useDeviceLinkActions";
import type { BalanceAccountUsage } from "@cindy/maker-shared/mixed-balance";
import {
  capacityPlanLabel,
  sanitizeSubscriptionCapacityEstimates,
  type SubscriptionCapacityEstimate,
} from "@cindy/maker-shared/subscription-capacity";
import type { BalancePool } from "./mobileMixedBalance";
import {
  deleteCachedModelQuota,
  getCachedModelQuota,
  getCachedPluginEngineUsage,
  getModelQuotaCacheRevision,
  invalidateModelQuotaCacheForDevice,
  putCachedModelQuota,
  putCachedPluginEngineUsage,
  subscribeModelQuotaCache,
  type CachedQuotaValue,
} from "./mobileModelQuotaCache";
import {
  mobileCycleQuota,
  mobileQuotaSource,
  mobileWeeklyQuota,
  quotaCountdown,
  type QuotaSource,
} from "./mobileModelRowPresentation";

type QuotaValue = CachedQuotaValue;
type QuotaValues = Record<string, QuotaValue>;

const getAuthOwnerGeneration = () => getMobileAuthOwner().generation;
const REOPEN_REVALIDATE_DEBOUNCE_MS = 10_000;
type PickerPool = {
  boundAccountId?: string | null;
  providerId: string;
  configured: boolean;
  kind?: "openai" | "anthropic";
  accounts: {
    id?: string;
    paused: boolean;
    status: string;
    running: number;
    limit: number;
    identity?: string;
    plan?: string;
    planTier?: string;
    planDisplayName?: string;
    planType?: string;
    accountKey?: string;
    usage?: { claude?: unknown; codex?: { buckets: Record<string, unknown> } };
    capacity?: unknown;
  }[];
};

function balancePoolOfValue(value: QuotaValue | undefined, now: number): BalancePool | undefined {
  if (!value) return undefined;
  if (value.pool) return value.pool;
  if (value.raw === null || value.raw === undefined) return undefined;
  const identity = value.accountIdentity?.trim() || undefined;
  if (value.source === "claude")
    return { accounts: [{ identity, usage: { claude: value.raw as NonNullable<BalanceAccountUsage["claude"]> } }] };
  if (value.source === "codex") {
    const data = value.raw as MobileCodexRateLimitsResult;
    if (!data.rateLimits) return undefined;
    const buckets = (data.rateLimitsByLimitId ?? {
      [data.rateLimits.limitId ?? "codex"]: data.rateLimits,
    }) as NonNullable<BalanceAccountUsage["codex"]>["buckets"];
    return { accounts: [{ identity, usage: { codex: { buckets } } }] };
  }
  const weekly = mobileWeeklyQuota(value.source, value.raw, now);
  return weekly ? { accounts: [{ identity, left: weekly.remaining }] } : undefined;
}

function quotaTimeKey(values: QuotaValues, now: number): string {
  const present = (source: QuotaSource, raw: unknown) => {
    const quota = mobileWeeklyQuota(source, raw, now);
    return (
      quota && [
        quota.remaining,
        quota.resetsAt,
        subscriptionQuotaOverview([mobileCycleQuota(quota)], now).reset,
        quota.resetsAt === null
          ? null
          : quotaCountdown(quota.resetsAt, now, undefined, quota.windowMinutes),
      ]
    );
  };
  return JSON.stringify(
    Object.values(values)
      .flatMap((value) => (value.members?.length ? value.members : [value]))
      .map(({ source, raw }) => {
        if (source !== "codex") return present(source, raw);
        const data = raw as MobileCodexRateLimitsResult | null;
        if (!data?.rateLimits) return null;
        return Object.values(
          data.rateLimitsByLimitId ?? { codex: data.rateLimits },
        ).map((bucket) => [
          isCodexBucketStale(bucket, now),
          present("codex", {
            rateLimits: bucket,
            rateLimitsByLimitId: { codex: bucket },
          }),
        ]);
      }),
  );
}

function pluginQuotaTimeKey(
  values: Readonly<Record<string, GhostHarnessUsage>>,
  now: number,
): string {
  return JSON.stringify(
    Object.entries(values).map(([providerId, usage]) => {
      const overview = pickPluginEngineWeeklyQuota(usage, now);
      const primary = overview.primary;
      const primaryResetsAt = primary?.resetsAt ? primary.resetsAt / 1000 : null;
      return [
        providerId,
        primary
          ? subscriptionQuotaOverview(
              [{ remaining: Math.round(primary.remainingPercent), resetsAt: primaryResetsAt }],
              now,
            ).reset
          : null,
        (usage.windows ?? [])
          .filter((row) => !row.resetsAt || row.resetsAt > now)
          .map((row) => [
            row.label,
            Math.round(row.remainingPercent),
            row.resetsAt
              ? quotaCountdown(row.resetsAt / 1000, now, undefined, effectivePluginWindowMinutes(row))
              : null,
          ]),
      ];
    }),
  );
}

function parseScopeDeviceId(scope: string): string {
  try {
    const parsed = JSON.parse(scope);
    return Array.isArray(parsed) && typeof parsed[1] === "string" ? parsed[1] : "";
  } catch {
    return "";
  }
}

const MAX_QUOTA_FETCH_CONCURRENCY = 4;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;

function nextDelayForResetMs(resetMs: number, now: number, windowMinutes?: number | null): number | null {
  if (!Number.isFinite(resetMs) || resetMs <= now) return null;
  let remaining = resetMs - now;
  if (typeof windowMinutes === "number" && Number.isFinite(windowMinutes) && windowMinutes > 0) {
    const capMs = windowMinutes * MINUTE_MS;
    if (remaining > capMs) {
      return remaining - capMs;
    }
  }
  if (remaining <= MINUTE_MS) {
    return ((remaining - 1) % SECOND_MS) + 1;
  }
  if (remaining <= HOUR_MS) {
    const toMinuteBoundary = ((remaining - 1) % MINUTE_MS) + 1;
    return Math.min(toMinuteBoundary, remaining - MINUTE_MS);
  }
  if (remaining <= 24 * HOUR_MS + MINUTE_MS) {
    if (remaining % HOUR_MS === 0) return SECOND_MS;
    const toHourBoundary = remaining % HOUR_MS;
    return Math.min(toHourBoundary, MINUTE_MS);
  }
  const toDayBoundary = ((remaining - 1) % DAY_MS) + 1;
  const to24hWindow = remaining - 24 * HOUR_MS;
  return Math.min(toDayBoundary, to24hWindow, HOUR_MS);
}

function nextQuotaDisplayTickMs(
  values: QuotaValues,
  pluginValues: Readonly<Record<string, GhostHarnessUsage>>,
  now: number,
): number | null {
  let minDelay = Infinity;
  const considerResetSec = (resetsAt: number | null | undefined, windowMinutes?: number | null) => {
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return;
    const delay = nextDelayForResetMs(resetsAt * 1000, now, windowMinutes);
    if (delay !== null && delay < minDelay) minDelay = delay;
  };
  const considerEntry = (source: QuotaSource, raw: unknown) => {
    if (source === "codex") {
      const data = raw as MobileCodexRateLimitsResult | null;
      if (!data?.rateLimits) return;
      for (const bucket of Object.values(data.rateLimitsByLimitId ?? { codex: data.rateLimits })) {
        const quota = mobileWeeklyQuota("codex", {
          rateLimits: bucket,
          rateLimitsByLimitId: { codex: bucket },
        }, now);
        if (quota) {
          considerResetSec(quota.resetsAt, quota.windowMinutes);
          const cycle = mobileCycleQuota(quota);
          considerResetSec(cycle.resetsAt);
        }
      }
      return;
    }
    const quota = mobileWeeklyQuota(source, raw, now);
    if (quota) {
      considerResetSec(quota.resetsAt, quota.windowMinutes);
      const cycle = mobileCycleQuota(quota);
      considerResetSec(cycle.resetsAt);
    }
  };
  for (const value of Object.values(values)) {
    if (value.members?.length) {
      for (const member of value.members) considerEntry(member.source, member.raw);
    } else {
      considerEntry(value.source, value.raw);
    }
  }
  for (const usage of Object.values(pluginValues)) {
    for (const row of usage.windows ?? []) {
      if (typeof row.resetsAt === "number" && row.resetsAt > now) {
        const delay = nextDelayForResetMs(row.resetsAt, now, effectivePluginWindowMinutes(row));
        if (delay !== null && delay < minDelay) minDelay = delay;
      }
    }
  }
  return Number.isFinite(minDelay) ? Math.max(1, minDelay) : null;
}

type QuotaSourceItem = {
  id: string;
  deviceId: string;
  key: string;
  source: QuotaSource;
  poolKind?: "openai" | "anthropic";
  createdPool: boolean;
  identity: ProviderView["openAiAccount"] | ProviderView["subscriptionAccount"] | null;
  spec: string;
};

interface QuotaFetchEngine {
  fence: string;
  active: boolean;
  nextToken: number;
  deviceEpochs: Map<string, number>;
  inFlightByKey: Map<string, { token: number; spec: string }>;
  inFlightTokens: Set<number>;
  completedSpec: Map<string, string>;
  knownSpecByKey: Map<string, string>;
  knownItemByKey: Map<string, QuotaSourceItem>;
  queue: QuotaSourceItem[];
  queuedByKey: Map<string, string>;
  syncSources: (
    items: readonly QuotaSourceItem[],
    specByKey: ReadonlyMap<string, string>,
  ) => void;
}

type PresentedQuotaValue = Partial<NonNullable<ReturnType<typeof mobileWeeklyQuota>>> & {
  source: QuotaSource;
  raw: unknown;
  id?: string;
  accountKey?: string;
  accountIdentity?: string | null;
  plan?: string | null;
  capacity?: SubscriptionCapacityEstimate[];
  usage?: BalanceAccountUsage;
  members?: (QuotaValue & Partial<NonNullable<ReturnType<typeof mobileWeeklyQuota>>>)[];
};

const EMPTY_QUOTAS: Record<string, PresentedQuotaValue> = {};
const EMPTY_QUOTA_OF = (_targetDeviceId: string, _providerId: string): PresentedQuotaValue => EMPTY_QUOTAS[""];
const EMPTY_BALANCE_POOL_OF = (_targetDeviceId: string | null, _providerId: string): BalancePool | undefined => undefined;

export function useMobileModelQuotas(
  scope: string,
  visible: boolean,
  providers: readonly ProviderView[],
  remoteCatalogs: readonly {
    deviceId: string;
    providers: readonly ProviderView[];
    offline?: boolean;
  }[] = [],
  taskId?: string,
  pluginEngines?: readonly MobilePluginEngine[],
) {
  const pluginEngineQuotas = useMobilePluginEngineQuotas(scope, visible, pluginEngines);
  const cacheRevision = useSyncExternalStore(
    subscribeModelQuotaCache,
    getModelQuotaCacheRevision,
    getModelQuotaCacheRevision,
  );
  const ownerGeneration = useSyncExternalStore(
    subscribeMobileAuthOwner,
    getAuthOwnerGeneration,
    getAuthOwnerGeneration,
  );
  const relayGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  const deviceId = useMemo(() => parseScopeDeviceId(scope), [scope]);
  const { invoke } = useDeviceLinkActions();
  const { status, connectionEpoch } = useDeviceLinkPeerConnection(deviceId || undefined);
  const quotaKey = useCallback(
    (targetDeviceId: string, providerId: string) =>
      targetDeviceId === deviceId
        ? providerId
        : JSON.stringify([targetDeviceId, providerId]),
    [deviceId],
  );
  const { sourceRows, sourceSpecByKey, sourcesKey } = useMemo(() => {
    if (!visible) {
      return {
        sourceRows: [] as QuotaSourceItem[],
        sourceSpecByKey: new Map<string, string>() as ReadonlyMap<string, string>,
        sourcesKey: "[]",
      };
    }
    const map = new Map<string, QuotaSourceItem>();
    const catalogs = [
      ...(deviceId ? [{ deviceId, providers }] : []),
      ...remoteCatalogs.filter(
        (catalog) =>
          !catalog.offline && !isProviderShareAgentDeviceId(catalog.deviceId),
      ),
    ];
    for (const catalog of catalogs) {
      for (const provider of catalog.providers) {
        const source = mobileQuotaSource(provider);
        if (!source) continue;
        const key = quotaKey(catalog.deviceId, provider.id);
        const poolKind = provider.subscriptionAccountPool ?? provider.subscriptionPool;
        const createdPool = Boolean(provider.subscriptionPool);
        const identity = provider.openAiAccount ?? provider.subscriptionAccount ?? null;
        map.set(key, {
          id: provider.id,
          deviceId: catalog.deviceId,
          key,
          source,
          poolKind,
          createdPool,
          identity,
          spec: JSON.stringify([catalog.deviceId, provider.id, source, poolKind ?? null, createdPool, identity]),
        });
      }
    }
    const items = [...map.values()];
    const specByKey = new Map<string, string>();
    for (const item of items) specByKey.set(item.key, item.spec);
    return {
      sourceRows: items,
      sourceSpecByKey: specByKey as ReadonlyMap<string, string>,
      sourcesKey: items.length === 0 ? "[]" : items.map((item) => item.spec).join("\u0001"),
    };
  }, [visible, deviceId, providers, remoteCatalogs, quotaKey]);

  const openEpochRef = useRef(0);
  const prevVisibleRef = useRef(visible);
  if (visible && !prevVisibleRef.current) {
    openEpochRef.current += 1;
  }
  prevVisibleRef.current = visible;
  const openEpoch = openEpochRef.current;
  const prevConnectionEpochRef = useRef<{ scope: string; epoch: number } | null>(null);
  const reconnectedOnRender =
    prevConnectionEpochRef.current !== null
    && prevConnectionEpochRef.current.scope === scope
    && prevConnectionEpochRef.current.epoch !== connectionEpoch;
  const pendingReconnectRefreshRef = useRef(false);
  if (reconnectedOnRender) {
    pendingReconnectRefreshRef.current = true;
  }
  prevConnectionEpochRef.current = { scope, epoch: connectionEpoch };
  const displayFence = useMemo(
    () => JSON.stringify([scope, taskId, ownerGeneration, relayGeneration]),
    [scope, taskId, ownerGeneration, relayGeneration],
  );
  const fetchFence = useMemo(
    () => JSON.stringify([scope, taskId, visible, openEpoch, status, connectionEpoch, ownerGeneration, relayGeneration]),
    [scope, taskId, visible, openEpoch, status, connectionEpoch, ownerGeneration, relayGeneration],
  );
  const [state, setState] = useState<{
    fence: string;
    values: QuotaValues;
    specs: Readonly<Record<string, string>>;
    settled: ReadonlySet<string>;
  }>();
  const [now, setNow] = useState(Date.now);

  const { activeValues, activeSettled } = useMemo<{
    activeValues: QuotaValues | undefined;
    activeSettled: ReadonlySet<string> | undefined;
  }>(() => {
    void cacheRevision;
    if (!visible) return { activeValues: undefined, activeSettled: undefined };
    const stateMatches = state?.fence === displayFence;
    let filtered: QuotaValues | undefined;
    const settled = new Set<string>();
    for (const row of sourceRows) {
      if (stateMatches && state.specs[row.key] === row.spec) {
        if (row.key in state.values) {
          if (!filtered) filtered = {};
          filtered[row.key] = state.values[row.key]!;
        }
        if (state.settled.has(row.key)) {
          settled.add(row.key);
        }
        continue;
      }
      const sourceTaskId = row.deviceId === deviceId ? taskId : undefined;
      const cached = getCachedModelQuota(row.deviceId, row.id, sourceTaskId, row.spec);
      if (cached) {
        if (!filtered) filtered = {};
        filtered[row.key] = cached.value;
        settled.add(row.key);
      }
    }
    return { activeValues: filtered, activeSettled: settled };
  }, [visible, state, displayFence, sourceRows, deviceId, taskId, cacheRevision]);

  const clockSnapshot = useRef({
    values: {} as QuotaValues,
    pluginValues: {} as Readonly<Record<string, GhostHarnessUsage>>,
    now,
  });
  clockSnapshot.current = {
    values: activeValues ?? {},
    pluginValues: pluginEngineQuotas,
    now,
  };

  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
  }, [visible, pluginEngineQuotas]);

  const hasDisplayDeadlines = useMemo(() => {
    if (!visible) return false;
    return nextQuotaDisplayTickMs(activeValues ?? {}, pluginEngineQuotas, clockSnapshot.current.now) !== null;
  }, [visible, activeValues, pluginEngineQuotas]);

  useEffect(() => {
    if (!visible || !hasDisplayDeadlines) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopClock = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const scheduleFrom = (referenceNow: number) => {
      stopClock();
      if (AppState.currentState !== "active") return;
      const snapshot = clockSnapshot.current;
      const delayMs = nextQuotaDisplayTickMs(snapshot.values, snapshot.pluginValues, referenceNow);
      if (delayMs === null) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (AppState.currentState !== "active") return;
        const next = Date.now();
        const previous = clockSnapshot.current;
        if (
          quotaTimeKey(previous.values, previous.now) !==
            quotaTimeKey(previous.values, next) ||
          pluginQuotaTimeKey(previous.pluginValues, previous.now) !==
            pluginQuotaTimeKey(previous.pluginValues, next)
        ) {
          previous.now = next;
          setNow(next);
        }
        scheduleFrom(next);
      }, delayMs);
    };
    scheduleFrom(clockSnapshot.current.now);
    const app = AppState.addEventListener("change", (value) => {
      if (value === "active") {
        const current = Date.now();
        clockSnapshot.current.now = current;
        setNow(current);
        scheduleFrom(current);
      } else {
        stopClock();
      }
    });
    return () => {
      stopClock();
      app.remove();
    };
  }, [visible, hasDisplayDeadlines, activeValues, pluginEngineQuotas]);

  const sourceRowsRef = useRef(sourceRows);
  sourceRowsRef.current = sourceRows;
  const sourceSpecByKeyRef = useRef(sourceSpecByKey);
  sourceSpecByKeyRef.current = sourceSpecByKey;
  const invokeRef = useRef(invoke);
  invokeRef.current = invoke;
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  const deviceIdRef = useRef(deviceId);
  deviceIdRef.current = deviceId;

  const engineRef = useRef<QuotaFetchEngine | null>(null);

  useEffect(() => {
    if (!visible || status !== "online") {
      if (engineRef.current) {
        engineRef.current.active = false;
        engineRef.current.queue = [];
        engineRef.current.queuedByKey.clear();
        engineRef.current = null;
      }
      return;
    }
    const owner = getMobileAuthOwner();
    const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
    const forceReconnectRefresh = pendingReconnectRefreshRef.current;
    pendingReconnectRefreshRef.current = false;
    const initialItemsByKey = new Map<string, QuotaSourceItem>();
    for (const row of sourceRowsRef.current) initialItemsByKey.set(row.key, row);
    const engine: QuotaFetchEngine = {
      fence: fetchFence,
      active: true,
      nextToken: 0,
      deviceEpochs: new Map(),
      inFlightByKey: new Map(),
      inFlightTokens: new Set(),
      completedSpec: new Map(),
      knownSpecByKey: new Map(sourceSpecByKeyRef.current),
      knownItemByKey: initialItemsByKey,
      queue: [],
      queuedByKey: new Map(),
      syncSources: () => {},
    };
    engineRef.current = engine;

    const readSingleItem = async (item: QuotaSourceItem): Promise<QuotaValue | undefined> => {
      const { id, source, deviceId: sourceDeviceId, poolKind, createdPool } = item;
      const sourceTaskId = sourceDeviceId === deviceIdRef.current ? taskIdRef.current : undefined;
      if (
        !isProviderShareAgentDeviceId(sourceDeviceId) &&
        (((poolKind ?? id) === "anthropic" && source === "claude") ||
          ((poolKind ?? id) === "openai" && source === "codex"))
      ) {
        const pool = await invokeRef.current<PickerPool>(
          sourceDeviceId,
          "maker:subscription-accounts",
          [
            {
              action: "read",
              providerId: id,
              ...(sourceTaskId ? { taskId: sourceTaskId } : {}),
            },
          ],
        ).catch((error: unknown) => {
          if (String(error).includes("channel 'maker:subscription-accounts' not allowed remotely")) return undefined;
          throw error;
        });
        if (pool && (
          pool?.providerId !== id ||
          (poolKind !== undefined && pool.kind !== poolKind) ||
          typeof pool.configured !== "boolean" ||
          !Array.isArray(pool.accounts)
        ))
          return undefined;
        const account = pool ? selectableSubscriptionAccount(
          pool,
          !!sourceTaskId,
        ) : undefined;
        if (pool && account !== undefined) {
          const accountValue = (member: typeof account): QuotaValue => {
            const buckets = member?.usage?.codex?.buckets;
            const plan = capacityPlanLabel(source, member);
            const capacity = sanitizeSubscriptionCapacityEstimates(member?.capacity);
            return {
              source,
              ...(typeof member?.id === "string" ? { id: member.id } : {}),
              ...(typeof member?.accountKey === "string" && member.accountKey ? { accountKey: member.accountKey } : {}),
              accountIdentity: member?.identity?.trim() || null,
              ...(typeof plan === "string" && plan.trim() ? { plan: plan.trim() } : {}),
              ...(capacity ? { capacity } : {}),
              ...(member?.usage ? { usage: member.usage as BalanceAccountUsage } : {}),
              raw:
                source === "claude"
                  ? (member?.usage?.claude ?? null)
                  : buckets
                    ? {
                        account: { planType: member?.plan ?? null },
                        rateLimits:
                          buckets.codex ??
                          Object.values(buckets)[0] ??
                          {},
                        rateLimitsByLimitId: buckets,
                      }
                    : null,
            };
          };
          const members = subscriptionQuotaAccounts(pool);
          const balancePool: BalancePool = {
            accounts: pool.accounts.map((member) => {
              const plan = capacityPlanLabel(source, member);
              const capacity = sanitizeSubscriptionCapacityEstimates(member.capacity);
              return {
                ...(typeof member.id === "string" ? { id: member.id } : {}),
                paused: member.paused === true,
                status: member.status,
                running: member.running,
                ...(member.identity?.trim() ? { identity: member.identity.trim() } : {}),
                ...(typeof member.accountKey === "string" && member.accountKey ? { accountKey: member.accountKey } : {}),
                ...(typeof plan === "string" && plan.trim() ? { plan: plan.trim() } : {}),
                ...(capacity ? { capacity } : {}),
                ...(member.usage ? { usage: member.usage as BalanceAccountUsage } : {}),
              };
            }),
          };
          return {
            ...(account && (pool.boundAccountId || members.length <= 1)
              ? accountValue(account)
              : {
                  source,
                  raw: null,
                  accountIdentity: null,
                  members: members.map(accountValue),
                }),
            pool: balancePool,
          };
        }
      }
      if (createdPool) return undefined;
      const channel =
        source === "codex"
          ? "maker:usage:codex-rate-limits"
          : `maker:usage:${source}-subscription`;
      const raw = await invokeRef.current<unknown>(sourceDeviceId, channel, [id]);
      const returned =
        raw && typeof raw === "object"
          ? (raw as { providerId?: string }).providerId
          : undefined;
      const builtin =
        source === "codex"
          ? "openai"
          : source === "claude"
            ? "anthropic"
            : "xai";
      if (returned !== id && (returned !== undefined || id !== builtin))
        return undefined;
      return { source, raw };
    };

    let active = true;
    const isCurrentEngine = () =>
      active
      && engine.active
      && engineRef.current === engine
      && isMobileAuthOwnerCurrent(owner)
      && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration;

    const invalidateKeys = (keys: ReadonlySet<string>) => {
      if (keys.size === 0) return;
      for (const key of keys) {
        const known = engine.knownItemByKey.get(key);
        if (known) {
          const sourceTaskId = known.deviceId === deviceIdRef.current ? taskIdRef.current : undefined;
          deleteCachedModelQuota(known.deviceId, known.id, sourceTaskId);
        }
        engine.completedSpec.delete(key);
        engine.inFlightByKey.delete(key);
        engine.queuedByKey.delete(key);
      }
      engine.queue = engine.queue.filter((item) => !keys.has(item.key));
      setState((previous) => {
        if (previous?.fence !== displayFence) return previous;
        let changed = false;
        const nextValues: QuotaValues = {};
        for (const [k, v] of Object.entries(previous.values)) {
          if (keys.has(k)) {
            changed = true;
          } else {
            nextValues[k] = v;
          }
        }
        const nextSpecs: Record<string, string> = {};
        for (const [k, spec] of Object.entries(previous.specs)) {
          if (keys.has(k)) {
            changed = true;
          } else {
            nextSpecs[k] = spec;
          }
        }
        const nextSettled = new Set(previous.settled);
        for (const key of keys) {
          if (nextSettled.delete(key)) changed = true;
        }
        return changed
          ? { fence: displayFence, values: nextValues, specs: nextSpecs, settled: nextSettled }
          : previous;
      });
    };

    const pump = () => {
      if (!isCurrentEngine() || AppState.currentState !== "active") return;
      while (engine.inFlightTokens.size < MAX_QUOTA_FETCH_CONCURRENCY && engine.queue.length > 0) {
        const item = engine.queue.shift()!;
        if (engine.queuedByKey.get(item.key) === item.spec) {
          engine.queuedByKey.delete(item.key);
        }
        if (sourceSpecByKeyRef.current.get(item.key) !== item.spec) continue;
        if (engine.inFlightByKey.get(item.key)?.spec === item.spec) continue;
        const token = ++engine.nextToken;
        const deviceEpoch = engine.deviceEpochs.get(item.deviceId) ?? 0;
        engine.inFlightByKey.set(item.key, { token, spec: item.spec });
        engine.inFlightTokens.add(token);
        void readSingleItem(item)
          .catch(() => undefined)
          .then((result) => {
            engine.inFlightTokens.delete(token);
            const activeEntry = engine.inFlightByKey.get(item.key);
            const ownsInFlight = activeEntry?.token === token;
            if (ownsInFlight) {
              engine.inFlightByKey.delete(item.key);
            }
            const stillCurrent =
              isCurrentEngine() &&
              ownsInFlight &&
              (engine.deviceEpochs.get(item.deviceId) ?? 0) === deviceEpoch &&
              sourceSpecByKeyRef.current.get(item.key) === item.spec &&
              AppState.currentState === "active";
            if (stillCurrent) {
              const completedAt = Date.now();
              const sourceTaskId = item.deviceId === deviceIdRef.current ? taskIdRef.current : undefined;
              engine.completedSpec.set(item.key, item.spec);
              if (result !== undefined) {
                putCachedModelQuota(
                  owner,
                  capturedRelayGeneration,
                  item.deviceId,
                  item.id,
                  sourceTaskId,
                  item.spec,
                  result,
                  completedAt,
                );
              }
              setState((previous) => {
                const prevValues = previous?.fence === displayFence ? previous.values : {};
                const prevSpecs = previous?.fence === displayFence ? previous.specs : {};
                const prevSettled = previous?.fence === displayFence ? previous.settled : undefined;
                const nextSettled = new Set(prevSettled);
                nextSettled.add(item.key);
                const nextSpecs = { ...prevSpecs, [item.key]: item.spec };
                let nextValues: QuotaValues;
                if (result !== undefined) {
                  nextValues = { ...prevValues, [item.key]: result };
                } else if (prevSpecs[item.key] === item.spec) {
                  nextValues = prevValues;
                } else {
                  const cachedFallback = getCachedModelQuota(
                    item.deviceId,
                    item.id,
                    sourceTaskId,
                    item.spec,
                    completedAt,
                  );
                  if (cachedFallback) {
                    nextValues = { ...prevValues, [item.key]: cachedFallback.value };
                  } else {
                    const { [item.key]: _stale, ...rest } = prevValues;
                    nextValues = rest;
                  }
                }
                return { fence: displayFence, values: nextValues, specs: nextSpecs, settled: nextSettled };
              });
              setNow(completedAt);
            }
            if (isCurrentEngine()) {
              pump();
            }
          });
      }
    };

    let timer: ReturnType<typeof setInterval> | undefined;
    const stopTimers = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const refreshAll = (respectQuickReopenDebounce = false) => {
      if (!isCurrentEngine() || AppState.currentState !== "active") return;
      const items = sourceRowsRef.current;
      if (items.length === 0) return;
      engine.completedSpec.clear();
      if (!respectQuickReopenDebounce) {
        enqueue(items, true);
        return;
      }
      const nowMs = Date.now();
      const staleItems: QuotaSourceItem[] = [];
      for (const item of items) {
        const sourceTaskId = item.deviceId === deviceIdRef.current ? taskIdRef.current : undefined;
        const cached = getCachedModelQuota(item.deviceId, item.id, sourceTaskId, item.spec, nowMs);
        if (cached && !cached.fromDisk && nowMs - cached.fetchedAt < REOPEN_REVALIDATE_DEBOUNCE_MS) {
          engine.completedSpec.set(item.key, item.spec);
        } else {
          staleItems.push(item);
        }
      }
      if (staleItems.length > 0) {
        enqueue(staleItems, true);
      } else {
        ensurePollingTimer();
      }
    };
    const ensurePollingTimer = () => {
      if (timer === undefined && AppState.currentState === "active" && sourceRowsRef.current.length > 0) {
        timer = setInterval(() => refreshAll(false), 30000);
      }
    };
    const enqueue = (items: readonly QuotaSourceItem[], force = false, prioritize = false) => {
      if (!isCurrentEngine() || AppState.currentState !== "active") return;
      const toAdd: QuotaSourceItem[] = [];
      for (const item of items) {
        if (sourceSpecByKeyRef.current.get(item.key) !== item.spec) continue;
        if (!force && engine.completedSpec.get(item.key) === item.spec) continue;
        if (engine.inFlightByKey.get(item.key)?.spec === item.spec) continue;
        if (engine.queuedByKey.get(item.key) === item.spec) continue;
        if (engine.queuedByKey.has(item.key)) {
          engine.queue = engine.queue.filter((queued) => queued.key !== item.key);
        }
        engine.queuedByKey.set(item.key, item.spec);
        toAdd.push(item);
      }
      if (toAdd.length > 0) {
        if (prioritize) engine.queue.unshift(...toAdd);
        else engine.queue.push(...toAdd);
      }
      if (items.length > 0) ensurePollingTimer();
      pump();
    };
    engine.syncSources = (items, specByKey) => {
      if (!isCurrentEngine()) return;
      const staleKeys = new Set<string>();
      for (const [key, prevSpec] of engine.knownSpecByKey) {
        if (specByKey.get(key) !== prevSpec) staleKeys.add(key);
      }
      for (const [key, prevSpec] of engine.completedSpec) {
        if (specByKey.get(key) !== prevSpec) staleKeys.add(key);
      }
      for (const [key, entry] of engine.inFlightByKey) {
        if (specByKey.get(key) !== entry.spec) staleKeys.add(key);
      }
      for (const [key, queuedSpec] of engine.queuedByKey) {
        if (specByKey.get(key) !== queuedSpec) staleKeys.add(key);
      }
      if (staleKeys.size > 0) {
        invalidateKeys(staleKeys);
      }
      engine.knownSpecByKey = new Map(specByKey);
      engine.knownItemByKey = new Map(items.map((item) => [item.key, item]));
      if (items.length > 0) {
        const replaced = staleKeys.size > 0 ? items.filter((item) => staleKeys.has(item.key)) : [];
        const rest = staleKeys.size > 0 ? items.filter((item) => !staleKeys.has(item.key)) : items;
        if (replaced.length > 0) enqueue(replaced, false, true);
        if (rest.length > 0) enqueue(rest, false, false);
      } else {
        stopTimers();
      }
    };

    const resume = (respectQuickReopenDebounce = false) => {
      stopTimers();
      if (!isCurrentEngine() || AppState.currentState !== "active") return;
      refreshAll(respectQuickReopenDebounce);
      ensurePollingTimer();
    };
    resume(!forceReconnectRefresh);

    const unsubscribeAccounts = subscribeRemoteSubscriptionAccountsChanged(
      (changedDeviceId) => {
        if (!isCurrentEngine()) return;
        invalidateModelQuotaCacheForDevice(changedDeviceId);
        const affected = sourceRowsRef.current.filter((row) => row.deviceId === changedDeviceId);
        if (affected.length === 0) return;
        engine.deviceEpochs.set(changedDeviceId, (engine.deviceEpochs.get(changedDeviceId) ?? 0) + 1);
        invalidateKeys(new Set(affected.map((row) => row.key)));
        enqueue(affected, true, true);
      },
    );

    const app = AppState.addEventListener("change", (value) => {
      if (value === "active") resume(false);
      else stopTimers();
    });

    return () => {
      active = false;
      engine.active = false;
      engine.queue = [];
      engine.queuedByKey.clear();
      if (engineRef.current === engine) {
        engineRef.current = null;
      }
      stopTimers();
      app.remove();
      unsubscribeAccounts();
    };
  }, [fetchFence, displayFence, visible, status, invoke]);

  useEffect(() => {
    if (!visible || status !== "online") return;
    engineRef.current?.syncSources(sourceRows, sourceSpecByKey);
  }, [visible, status, fetchFence, sourcesKey, sourceRows, sourceSpecByKey]);

  const quotas = useMemo<Record<string, PresentedQuotaValue>>(() => {
    if (!visible) return EMPTY_QUOTAS;
    const pending: QuotaValues = Object.fromEntries(
      sourceRows.flatMap((row) =>
        !isProviderShareAgentDeviceId(row.deviceId) &&
        ((row.id === "anthropic" && row.source === "claude") ||
          (row.id === "openai" && row.source === "codex"))
          ? [[row.key, { source: row.source, raw: null, accountIdentity: null }]]
          : [],
      ),
    );
    const merged: QuotaValues = { ...pending, ...(activeValues ?? {}) };
    if (Object.keys(merged).length === 0) return EMPTY_QUOTAS;
    return Object.fromEntries(
      Object.entries(merged).map(([id, v]) => [
        id,
        {
          ...mobileWeeklyQuota(v.source, v.raw, now),
          source: v.source,
          raw: v.raw,
          accountIdentity: v.accountIdentity,
          members: v.members?.map((member) => ({
            ...member,
            ...mobileWeeklyQuota(member.source, member.raw, now),
          })),
        },
      ]),
    );
  }, [visible, sourceRows, activeValues, now]);

  const quotaOf = useCallback(
    (targetDeviceId: string, providerId: string) =>
      quotas[quotaKey(targetDeviceId, providerId)],
    [quotas, quotaKey],
  );
  const balancePoolOf = useCallback(
    (targetDeviceId: string | null, providerId: string) =>
      balancePoolOfValue(activeValues?.[quotaKey(targetDeviceId ?? deviceId, providerId)], now),
    [activeValues, deviceId, now, quotaKey],
  );
  const poolsReady = useMemo(
    () =>
      !visible
        ? false
        : sourcesKey === "[]" ||
          (activeSettled !== undefined && sourceRows.every((row) => activeSettled.has(row.key))),
    [visible, sourcesKey, activeSettled, sourceRows],
  );

  const visibleResult = useMemo(
    () => ({
      quotas,
      pluginEngineQuotas,
      now,
      quotaOf,
      poolsReady,
      balancePoolOf,
    }),
    [quotas, pluginEngineQuotas, now, quotaOf, poolsReady, balancePoolOf],
  );

  const hiddenResultRef = useRef<{
    quotas: Record<string, PresentedQuotaValue>;
    pluginEngineQuotas: Readonly<Record<string, GhostHarnessUsage>>;
    now: number;
    quotaOf: typeof EMPTY_QUOTA_OF;
    poolsReady: false;
    balancePoolOf: typeof EMPTY_BALANCE_POOL_OF;
  } | null>(null);
  if (!visible) {
    if (!hiddenResultRef.current || hiddenResultRef.current.now !== now) {
      hiddenResultRef.current = {
        quotas: EMPTY_QUOTAS,
        pluginEngineQuotas: EMPTY_PLUGIN_QUOTAS,
        now,
        quotaOf: EMPTY_QUOTA_OF,
        poolsReady: false,
        balancePoolOf: EMPTY_BALANCE_POOL_OF,
      };
    }
    return hiddenResultRef.current;
  }
  return visibleResult;
}

const EMPTY_PLUGIN_QUOTAS: Readonly<Record<string, GhostHarnessUsage>> = {};

function samePluginUsage(a: GhostHarnessUsage | undefined, b: GhostHarnessUsage | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b));
}

function samePluginUsageValues(
  previous: Record<string, GhostHarnessUsage> | undefined,
  next: Record<string, GhostHarnessUsage>,
): boolean {
  if (!previous) return false;
  const keys = Object.keys(next);
  return keys.length === Object.keys(previous).length && keys.every((key) => samePluginUsage(previous[key], next[key]));
}

function useMobilePluginEngineQuotas(
  scope: string,
  visible: boolean,
  engines: readonly MobilePluginEngine[] | undefined,
): Readonly<Record<string, GhostHarnessUsage>> {
  const cacheRevision = useSyncExternalStore(
    subscribeModelQuotaCache,
    getModelQuotaCacheRevision,
    getModelQuotaCacheRevision,
  );
  const ownerGeneration = useSyncExternalStore(
    subscribeMobileAuthOwner,
    getAuthOwnerGeneration,
    getAuthOwnerGeneration,
  );
  const relayGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  const deviceId = useMemo(() => parseScopeDeviceId(scope), [scope]);
  const { invoke } = useDeviceLinkActions();
  const { status, connectionEpoch } = useDeviceLinkPeerConnection(deviceId || undefined);
  const pluginCacheVersion = usePluginEngineCacheVersion();
  const unknownRemoteDevices = useMemo(() => {
    void pluginCacheVersion;
    if (!visible || !engines?.length) return "[]";
    return JSON.stringify([
      ...new Set(
        engines.flatMap((engine) =>
          engine.deviceId
          && engine.reportsUsage !== true
          && isPluginEngineSelectable(engine)
          && !isProviderShareAgentDeviceId(engine.deviceId)
          && !isSharedTaskPeer(engine.deviceId)
          && !hasCachedPluginEngineCatalogue(engine.deviceId)
            ? [engine.deviceId]
            : [],
        ),
      ),
    ]);
  }, [visible, engines, pluginCacheVersion]);
  useEffect(() => {
    if (!visible || status !== "online" || unknownRemoteDevices === "[]") return;
    const owner = getMobileAuthOwner();
    if (!owner.accountId) return;
    const remoteDeviceIds = JSON.parse(unknownRemoteDevices) as string[];
    for (const targetDeviceId of remoteDeviceIds) {
      void loadPluginEngines(targetDeviceId, {
        listPluginEngines: async () =>
          normalizePluginEngines(await invoke<unknown>(targetDeviceId, "maker:list-plugin-engines", [])),
        refreshPluginEngines: async () => undefined,
      });
    }
  }, [visible, status, connectionEpoch, unknownRemoteDevices, invoke]);

  const targets = useMemo(() => {
    void pluginCacheVersion;
    if (!visible || !engines?.length) return "[]";
    const reporting = engines.filter((engine) => {
      const targetDeviceId = engine.deviceId || deviceId;
      return (
        !!targetDeviceId
        && pluginEngineReportsUsage(engine)
        && isPluginEngineSelectable(engine)
        && !isProviderShareAgentDeviceId(targetDeviceId)
        && !isSharedTaskPeer(targetDeviceId)
      );
    });
    if (reporting.length === 0) return "[]";
    return JSON.stringify(
      reporting.map((engine) => [
        pluginEngineChoiceKey(engine),
        engine.deviceId || deviceId,
        engine.key,
      ]),
    );
  }, [visible, engines, deviceId, pluginCacheVersion]);
  const displayBinding = useMemo(
    () => (visible ? JSON.stringify([scope, targets, ownerGeneration, relayGeneration]) : ""),
    [scope, visible, targets, ownerGeneration, relayGeneration],
  );
  const fetchBinding = useMemo(
    () => (visible ? JSON.stringify([scope, visible, status, connectionEpoch, targets, ownerGeneration, relayGeneration]) : ""),
    [scope, visible, status, connectionEpoch, targets, ownerGeneration, relayGeneration],
  );
  const [state, setState] = useState<{
    binding: string;
    values: Record<string, GhostHarnessUsage>;
  }>();

  useEffect(() => {
    if (!visible || status !== "online" || targets === "[]") return;
    const owner = getMobileAuthOwner();
    if (!owner.accountId) return;
    const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
    let active = true;
    let inFlight = 0;
    const items = JSON.parse(targets) as [string, string, string][];
    const loadAll = (force: boolean) => {
      if (!active || inFlight > 0) return;
      inFlight += 1;
      void Promise.all(
        items.map(async ([choiceKey, targetDeviceId, key]) => {
          const usage = await pluginUsageReader.read(
            owner,
            targetDeviceId,
            key,
            () =>
              isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration
                ? invoke<unknown>(targetDeviceId, "maker:get-plugin-engine-usage", [key])
                : undefined,
            force ? { force: true } : undefined,
          ).result;
          return [choiceKey, targetDeviceId, key, usage] as const;
        }),
      ).then(
        (entries) => {
          inFlight -= 1;
          if (!active || !isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== capturedRelayGeneration) return;
          const nowMs = Date.now();
          const values: Record<string, GhostHarnessUsage> = {};
          for (const [choiceKey, targetDeviceId, key, usage] of entries) {
            if (!usage) continue;
            values[choiceKey] = usage;
            putCachedPluginEngineUsage(owner, capturedRelayGeneration, targetDeviceId, key, usage, nowMs);
          }
          setState((previous) =>
            samePluginUsageValues(previous?.binding === displayBinding ? previous.values : undefined, values)
              ? previous
              : { binding: displayBinding, values },
          );
        },
        () => {
          inFlight -= 1;
        },
      );
    };
    loadAll(false);
    let timer: ReturnType<typeof setInterval> | undefined;
    const startTimer = () => {
      if (timer === undefined) {
        timer = setInterval(() => {
          if (AppState.currentState === "active") loadAll(true);
        }, 30000);
      }
    };
    const stopTimer = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    startTimer();
    const app = AppState.addEventListener("change", (value) => {
      if (value !== "active") {
        stopTimer();
        return;
      }
      loadAll(false);
      startTimer();
    });
    return () => {
      active = false;
      stopTimer();
      app.remove();
    };
  }, [fetchBinding, displayBinding, visible, status, targets, invoke]);

  return useMemo(() => {
    void cacheRevision;
    void ownerGeneration;
    void relayGeneration;
    if (!visible || targets === "[]") return EMPTY_PLUGIN_QUOTAS;
    const owner = getMobileAuthOwner();
    const stateValues = state?.binding === displayBinding ? state.values : undefined;
    const items = JSON.parse(targets) as [string, string, string][];
    let merged: Record<string, GhostHarnessUsage> | undefined;
    for (const [choiceKey, targetDeviceId, key] of items) {
      const value =
        stateValues?.[choiceKey]
        ?? (owner.accountId ? pluginUsageReader.peek(owner, targetDeviceId, key) : null)
        ?? getCachedPluginEngineUsage(targetDeviceId, key)?.usage
        ?? null;
      if (value) {
        if (!merged) merged = {};
        merged[choiceKey] = value;
      }
    }
    return merged ?? EMPTY_PLUGIN_QUOTAS;
  }, [visible, targets, state, displayBinding, cacheRevision, ownerGeneration, relayGeneration]);
}
