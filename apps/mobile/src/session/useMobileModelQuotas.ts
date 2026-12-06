import { useCallback, useEffect, useRef, useState } from "react";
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
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from "@/auth/authOwnerGeneration";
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
import {
  useDeviceLink,
  subscribeRemoteSubscriptionAccountsChanged,
} from "@/device-link/DeviceLinkContext";
import type { BalanceAccountUsage } from "@cindy/maker-shared/mixed-balance";
import {
  capacityPlanLabel,
  sanitizeSubscriptionCapacityEstimates,
  type SubscriptionCapacityEstimate,
} from "@cindy/maker-shared/subscription-capacity";
import type { BalancePool } from "./mobileMixedBalance";
import {
  mobileCycleQuota,
  mobileQuotaSource,
  mobileWeeklyQuota,
  quotaCountdown,
  type QuotaSource,
} from "./mobileModelRowPresentation";

type QuotaValue = {
  source: QuotaSource;
  raw: unknown;
  id?: string;
  accountKey?: string;
  accountIdentity?: string | null;
  plan?: string | null;
  capacity?: SubscriptionCapacityEstimate[];
  usage?: BalanceAccountUsage;
  members?: QuotaValue[];
  /** The whole account pool of this provider as read (paused accounts included): mixed balances average over it. */
  pool?: BalancePool;
};
type QuotaValues = Record<string, QuotaValue>;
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
    /** Host-verified login digest; the same login listed twice counts once. Older hosts omit it. */
    accountKey?: string;
    usage?: { claude?: unknown; codex?: { buckets: Record<string, unknown> } };
    capacity?: unknown;
  }[];
};

/**
 * What mixed balances need of one provider's accounts (mobileMixedBalance.ts): a pool read keeps every
 * account; a single-account read (no pool on that computer) counts as a pool of one.
 */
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
  // xAI reports one weekly figure and no per-window usage.
  const weekly = mobileWeeklyQuota(value.source, value.raw, now);
  return weekly ? { accounts: [{ identity, left: weekly.remaining }] } : undefined;
}

/** Compare time-dependent presentation per account/bucket, never per model row. */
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
        // The generic provider quota alone would miss model-specific reset times.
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

/** Compare time-dependent presentation for plugin engine windows (expiry, countdown, and reset-soon). */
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

/** One read per account, never one per model. Responses are fenced by device/account/connection. */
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
  const deviceId = parseScopeDeviceId(scope);
  const { invoke, status, connectionEpoch } = useDeviceLink(deviceId || undefined);
  const quotaKey = (targetDeviceId: string, providerId: string) =>
    targetDeviceId === deviceId
      ? providerId
      : JSON.stringify([targetDeviceId, providerId]);
  const sourceRows = [
    ...(deviceId ? [{ deviceId, providers }] : []),
    ...remoteCatalogs.filter(
      (catalog) =>
        !catalog.offline && !isProviderShareAgentDeviceId(catalog.deviceId),
    ),
  ].flatMap((catalog) =>
    catalog.providers.flatMap((provider) => {
      const source = mobileQuotaSource(provider);
      return source
        ? [
            {
              id: provider.id,
              deviceId: catalog.deviceId,
              key: quotaKey(catalog.deviceId, provider.id),
              source,
              poolKind: provider.subscriptionAccountPool ?? provider.subscriptionPool,
              createdPool: Boolean(provider.subscriptionPool),
              identity: provider.openAiAccount ?? provider.subscriptionAccount,
            },
          ]
        : [];
    }),
  );
  const sources = JSON.stringify([
    ...new Map(sourceRows.map((row) => [row.key, row])).values(),
  ]);
  const binding = JSON.stringify([
    scope,
    taskId,
    visible,
    status,
    connectionEpoch,
    sources,
  ]);
  const [state, setState] = useState<{
    binding: string;
    values: QuotaValues;
  }>();
  const [now, setNow] = useState(Date.now);
  const clockSnapshot = useRef({
    values: {} as QuotaValues,
    pluginValues: {} as Readonly<Record<string, GhostHarnessUsage>>,
    now,
  });
  clockSnapshot.current = {
    values: state?.binding === binding ? state.values : {},
    pluginValues: pluginEngineQuotas,
    now,
  };
  const hasTimedPluginWindow = Object.values(pluginEngineQuotas).some((usage) =>
    (usage.windows ?? []).some(
      (row) => typeof row.resetsAt === "number" && row.resetsAt > now,
    ),
  );
  const needsDisplayClock =
    visible && (sources !== "[]" || hasTimedPluginWindow);
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
  }, [visible, pluginEngineQuotas]);
  useEffect(() => {
    if (!needsDisplayClock) return;
    let clock: ReturnType<typeof setInterval> | undefined;
    const stopClock = () => {
      clearInterval(clock);
      clock = undefined;
    };
    const startClock = () => {
      stopClock();
      if (AppState.currentState !== "active") return;
      clock = setInterval(() => {
        if (AppState.currentState !== "active") return;
        const next = Date.now();
        const previous = clockSnapshot.current;
        if (
          quotaTimeKey(previous.values, previous.now) !==
            quotaTimeKey(previous.values, next) ||
          pluginQuotaTimeKey(previous.pluginValues, previous.now) !==
            pluginQuotaTimeKey(previous.pluginValues, next)
        ) {
          setNow(next);
        }
      }, 1000);
    };
    startClock();
    const app = AppState.addEventListener("change", (value) => {
      if (value === "active") {
        setNow(Date.now());
        startClock();
      } else {
        stopClock();
      }
    });
    return () => {
      stopClock();
      app.remove();
    };
  }, [needsDisplayClock]);
  useEffect(() => {
    if (!visible || status !== "online" || sources === "[]") return;
    let active = true;
    let pending = false;
    let queued = false;
    let epoch = 0;
    const refresh = async () => {
      if (AppState.currentState !== "active") return;
      if (pending) {
        queued = true;
        return;
      }
      pending = true;
      const current = epoch;
      const items = JSON.parse(sources) as {
        id: string;
        key: string;
        deviceId: string;
        source: QuotaSource;
        poolKind?: "openai" | "anthropic";
        createdPool?: boolean;
      }[];
      const values: QuotaValues = {};
      await Promise.all(
        items.map(async ({ id, source, key, deviceId: sourceDeviceId, poolKind, createdPool }) => {
          try {
            const sourceTaskId =
              sourceDeviceId === deviceId ? taskId : undefined;
            // Same candidate rule as Desktop; identity and quota travel together.
            if (
              !isProviderShareAgentDeviceId(sourceDeviceId) &&
              (((poolKind ?? id) === "anthropic" && source === "claude") ||
                ((poolKind ?? id) === "openai" && source === "codex"))
            ) {
              const pool = await invoke<PickerPool>(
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
                // Only an old host's exact missing-channel response permits legacy reads.
                if (String(error).includes("channel 'maker:subscription-accounts' not allowed remotely")) return undefined;
                throw error;
              });
              if (pool && (
                pool?.providerId !== id ||
                (poolKind !== undefined && pool.kind !== poolKind) ||
                typeof pool.configured !== "boolean" ||
                !Array.isArray(pool.accounts)
              ))
                return;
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
                values[key] = {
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
                return;
              }
            }
            if (createdPool) return;
            const channel =
              source === "codex"
                ? "maker:usage:codex-rate-limits"
                : `maker:usage:${source}-subscription`;
            const raw = await invoke<unknown>(sourceDeviceId, channel, [id]);
            // Old hosts may ignore account selection. Only accept their default account response.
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
              return;
            values[key] = { source, raw };
          } catch {
            /* Unknown quota remains absent; other accounts still load. */
          }
        }),
      );
      if (active && current === epoch && AppState.currentState === "active") {
        setState((previous) => ({
          binding,
          // 短暂的 IPC/网络失败不应抹掉同一 binding 下最近一次成功额度。
          values:
            previous?.binding === binding
              ? { ...previous.values, ...values }
              : values,
        }));
        setNow(Date.now());
      }
      pending = false;
      if (queued && active) {
        queued = false;
        void refresh();
      }
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopTimers = () => {
      clearInterval(timer);
      timer = undefined;
    };
    const resume = () => {
      stopTimers();
      if (AppState.currentState !== "active") return;
      void refresh();
      timer = setInterval(() => void refresh(), 30000);
    };
    resume();
    const unsubscribeAccounts = subscribeRemoteSubscriptionAccountsChanged(
      (changedDeviceId) => {
        if (sourceRows.some((row) => row.deviceId === changedDeviceId)) {
          epoch++;
          setState(undefined);
          void refresh();
        }
      },
    );
    const app = AppState.addEventListener("change", (value) => {
      if (value === "active") resume();
      else stopTimers();
    });
    return () => {
      active = false;
      stopTimers();
      app.remove();
      unsubscribeAccounts();
    };
  }, [binding, invoke]);
  const pending: QuotaValues = Object.fromEntries(
    sourceRows.flatMap((row) =>
      !isProviderShareAgentDeviceId(row.deviceId) &&
      ((row.id === "anthropic" && row.source === "claude") ||
        (row.id === "openai" && row.source === "codex"))
        ? [[row.key, { source: row.source, raw: null, accountIdentity: null }]]
        : [],
    ),
  );
  const quotas = Object.fromEntries(
    Object.entries({
      ...pending,
      ...(state?.binding === binding ? state.values : {}),
    }).map(([id, v]) => [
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
  const stored = state?.binding === binding ? state.values : undefined;
  /** Accounts of one provider for mixed balances; null device means the task's own computer. */
  const balancePoolOf = useCallback((targetDeviceId: string | null, providerId: string) =>
    balancePoolOfValue(stored?.[quotaKey(targetDeviceId ?? deviceId, providerId)], now), [stored, deviceId, now]);
  return {
    quotas,
    pluginEngineQuotas,
    now,
    quotaOf: (targetDeviceId: string, providerId: string) =>
      quotas[quotaKey(targetDeviceId, providerId)],
    /** The first read of this set of accounts has returned (or there is nothing to read). */
    poolsReady: sources === "[]" || stored !== undefined,
    balancePoolOf,
  };
}

const EMPTY_PLUGIN_QUOTAS: Readonly<Record<string, GhostHarnessUsage>> = {};

/**
 * Reads account usage for selectable plugin engines that declare `reportsUsage: true`,
 * sharing the 1-minute `pluginUsageReader` cache with the session menu.
 */
function useMobilePluginEngineQuotas(
  scope: string,
  visible: boolean,
  engines: readonly MobilePluginEngine[] | undefined,
): Readonly<Record<string, GhostHarnessUsage>> {
  const deviceId = parseScopeDeviceId(scope);
  const { invoke, status, connectionEpoch } = useDeviceLink(deviceId || undefined);
  usePluginEngineCacheVersion();
  // `maker:model-catalog:read` strips `reportsUsage` from remote engines so account usage is
  // always read directly from the owning computer. Read each same-account computer's direct
  // catalogue once (reusing the shared plugin-engine cache) to learn which engines report usage;
  // shares never expose account usage.
  const unknownRemoteDevices = JSON.stringify(
    [
      ...new Set(
        (engines ?? []).flatMap((engine) =>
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
    ],
  );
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

  const reporting = (engines ?? []).filter((engine) => {
    const targetDeviceId = engine.deviceId || deviceId;
    return (
      !!targetDeviceId
      && pluginEngineReportsUsage(engine)
      && isPluginEngineSelectable(engine)
      && !isProviderShareAgentDeviceId(targetDeviceId)
      && !isSharedTaskPeer(targetDeviceId)
    );
  });
  const targets = JSON.stringify(
    reporting.map((engine) => [
      pluginEngineChoiceKey(engine),
      engine.deviceId || deviceId,
      engine.key,
    ]),
  );
  const binding = JSON.stringify([scope, visible, status, connectionEpoch, targets]);
  const [state, setState] = useState<{
    binding: string;
    values: Record<string, GhostHarnessUsage>;
  }>();

  useEffect(() => {
    if (!visible || status !== "online" || targets === "[]") return;
    const owner = getMobileAuthOwner();
    if (!owner.accountId) return;
    let active = true;
    const items = JSON.parse(targets) as [string, string, string][];
    void Promise.all(
      items.map(async ([choiceKey, targetDeviceId, key]) => {
        const usage = await pluginUsageReader.read(owner, targetDeviceId, key, () =>
          isMobileAuthOwnerCurrent(owner)
            ? invoke<unknown>(targetDeviceId, "maker:get-plugin-engine-usage", [key])
            : undefined,
        ).result;
        return [choiceKey, usage] as const;
      }),
    ).then((entries) => {
      if (!active || !isMobileAuthOwnerCurrent(owner)) return;
      const values: Record<string, GhostHarnessUsage> = {};
      for (const [choiceKey, usage] of entries) {
        if (usage) values[choiceKey] = usage;
      }
      setState({ binding, values });
    });
    return () => {
      active = false;
    };
  }, [binding, invoke]);

  return state?.binding === binding ? state.values : EMPTY_PLUGIN_QUOTAS;
}
