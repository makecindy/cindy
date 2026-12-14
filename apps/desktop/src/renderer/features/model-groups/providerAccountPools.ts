import { useEffect, useMemo, useState } from 'react';

import { useLiveQuotaForeground } from '@/hooks/useLiveQuotaForeground';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { TFunction } from 'i18next';

import { pluginEngineUsageAccount } from '@/components/status/pluginEngineUsageAccount';
import { buildSubscriptionAccountUsageCard, quotaWindowLabel, type UsageCardAccount } from '@/components/status/usageCardModel';
import { formatClaudeSubscriptionPlanLabel, formatCodexPlanLabel } from '@/lib/subscriptionPlanLabel';
import { createLogger } from '@/lib/logger';
import { tightestRemainingPercent } from '@/lib/quotaHeadline';
import {
  accountRemainingPercent,
  accountResetSoon as sharedAccountResetSoon,
  hasResolvedPluginWindowModels,
  labelHasModelScope,
  scopedLabelAppliesToModel,
  windowsRemainingPercent,
  type AccountResetSoon as SharedAccountResetSoon,
  type PluginWindowMatchOptions,
} from '@cindy/maker-shared/mixed-balance';
import type { PluginQuotaModelRef } from '@cindy/maker-shared/plugin-engine-quota';

import type { ProviderShareQuotaAccount } from '../../../shared/providerShareInsights';
import {
  SUBSCRIPTION_ACCOUNTS_CHANGED,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  type SubscriptionAccountView,
  type SubscriptionPoolView,
} from '../../../shared/subscriptionAccounts';

const log = createLogger('providerAccountPools');

export function accountUsageCard(
  account: Pick<SubscriptionAccountView, 'usage' | 'identity' | 'plan' | 'planType' | 'planTier' | 'planDisplayName' | 'paused' | 'status' | 'apiKey'>,
  options: {
    providerName: string;
    label: string;
    t: TFunction;
    nowMs: number;
    locale?: string;
    model?: PluginQuotaModelRef | null;
  },
): UsageCardAccount | null {
  const { providerName, label, t, nowMs, locale, model } = options;
  if (account.apiKey) return null;
  const identity = account.identity || label;
  const base: UsageCardAccount | null = account.usage?.plugin
    ? pluginEngineUsageAccount(account.usage.plugin, {
        title: providerName,
        now: nowMs,
        language: locale ?? 'en',
        t,
        identity,
        planLabel: account.plan ?? null,
        ...(model ? { model } : {}),
      })
    : buildSubscriptionAccountUsageCard(account.usage, t, nowMs, locale);

  const fallbackPlan =
    account.usage?.claude || account.planTier || account.planDisplayName
      ? formatClaudeSubscriptionPlanLabel(account.plan, account.planTier, account.planDisplayName)
      : formatCodexPlanLabel(account.planType ?? account.plan) ?? account.plan ?? null;

  const notices: Array<{ text: string; tone: 'warn' | 'crit' }> = [...(base?.notices ?? [])];
  if (account.paused) {
    notices.push({ text: t('providerGroup.member.status.paused'), tone: 'warn' });
  } else if (account.status && account.status !== 'ready') {
    const key = `subscriptionAccounts.${account.status === 'signed-out' ? 'signedOut' : account.status}`;
    notices.push({ text: t(key), tone: account.status === 'limited' ? 'crit' : 'warn' });
  }

  if (base) {
    return {
      ...base,
      title: base.title || providerName,
      identity: base.identity ?? identity,
      planLabel: base.planLabel ?? fallbackPlan,
      ...(notices.length > 0 ? { notices } : {}),
    };
  }
  return {
    title: providerName,
    identity,
    ...(fallbackPlan ? { planLabel: fallbackPlan } : {}),
    windows: [],
    emptyText: t('quotaCard.noWindows'),
    ...(notices.length > 0 ? { notices } : {}),
  };
}

export function accountLeftPercent(
  account: Pick<SubscriptionAccountView, 'usage'>, _t: TFunction, nowMs: number, model?: PluginQuotaModelRef | null,
  options?: PluginWindowMatchOptions,
): number | null {
  return accountRemainingPercent(account.usage, nowMs, model, options);
}

export type AccountResetSoon = SharedAccountResetSoon;

export function accountResetSoon(
  account: Pick<SubscriptionAccountView, 'usage'>, nowMs: number, model?: PluginQuotaModelRef | null,
  options?: PluginWindowMatchOptions,
): AccountResetSoon | null {
  return sharedAccountResetSoon(account.usage, nowMs, model, undefined, options);
}

type AccountPoolSource = { api: Window['electronAPI']['subscriptionAccounts'] };

const emptyAccountPools: ReadonlyMap<string, SubscriptionPoolView> = new Map();
const localAccountPoolsCache = createOwnerScopedLruCache<string, SubscriptionPoolView>(128);
const sourcedAccountPoolsCache = new WeakMap<AccountPoolSource, Map<string, SubscriptionPoolView>>();

function readCachedAccountPools(
  ids: readonly string[],
  source: AccountPoolSource | undefined,
): ReadonlyMap<string, SubscriptionPoolView> {
  if (ids.length === 0) return emptyAccountPools;
  const out = new Map<string, SubscriptionPoolView>();
  if (source) {
    const scoped = sourcedAccountPoolsCache.get(source);
    if (!scoped) return emptyAccountPools;
    for (const id of ids) {
      const value = scoped.get(id);
      if (value) out.set(id, value);
    }
    return out.size > 0 ? out : emptyAccountPools;
  }
  const owner = getDataOwnerGeneration();
  for (const id of ids) {
    const value = localAccountPoolsCache.get(id, owner);
    if (value) out.set(id, value);
  }
  return out.size > 0 ? out : emptyAccountPools;
}

function writeCachedAccountPool(
  providerId: string,
  value: SubscriptionPoolView | null,
  source: AccountPoolSource | undefined,
  owner: ReturnType<typeof getDataOwnerGeneration>,
): void {
  if (source) {
    let scoped = sourcedAccountPoolsCache.get(source);
    if (!scoped) {
      scoped = new Map<string, SubscriptionPoolView>();
      sourcedAccountPoolsCache.set(source, scoped);
    }
    if (value) scoped.set(providerId, value);
    else scoped.delete(providerId);
    return;
  }
  if (value) localAccountPoolsCache.set(providerId, value, owner);
  else localAccountPoolsCache.delete(providerId, owner);
}

export function useProviderAccountPools(
  providerIds: readonly string[],
  refreshKey: unknown = null,
  active = true,
  source?: AccountPoolSource,
): ReadonlyMap<string, SubscriptionPoolView> {
  const key = [...new Set(providerIds)].sort().join('\n');
  const ids = useMemo(() => (key ? key.split('\n') : []), [key]);
  const [snapshot, setSnapshot] = useState<{ source?: AccountPoolSource; pools: ReadonlyMap<string, SubscriptionPoolView> }>(() => ({
    source,
    pools: readCachedAccountPools(ids, source),
  }));
  const pools = snapshot?.source === source
    ? snapshot.pools
    : readCachedAccountPools(ids, source);
  useEffect(() => {
    const api = source ? source.api : window.electronAPI?.subscriptionAccounts;
    const owner = getDataOwnerGeneration();
    const setPools = (update: (previous: ReadonlyMap<string, SubscriptionPoolView>) => ReadonlyMap<string, SubscriptionPoolView>) => {
      setSnapshot(current => ({ source, pools: update(current?.source === source ? current?.pools ?? emptyAccountPools : readCachedAccountPools(ids, source)) }));
    };
    if (!api || ids.length === 0) {
      setPools(() => emptyAccountPools);
      return;
    }
    if (!active) return undefined;
    let cancelled = false;
    const reading = new Map<string, { again: boolean }>();
    const read = async (providerId: string) => {
      const current = reading.get(providerId);
      if (current) {
        current.again = true;
        return;
      }
      const state = { again: false };
      reading.set(providerId, state);
      try {
        do {
          state.again = false;
          let next: SubscriptionPoolView | null = null;
          try {
            next = await api.command({ action: 'read', providerId });
          } catch (error) {
            log.warn('provider accounts unavailable for the routing map', error);
          }
          if (cancelled || (!source && !isDataOwnerGenerationCurrent(owner))) return;
          const valid = next && Array.isArray(next.accounts) ? next : null;
          writeCachedAccountPool(providerId, valid, source, owner);
          setPools((previous) => {
            const merged = new Map(previous);
            if (valid) merged.set(providerId, valid);
            else merged.delete(providerId);
            return merged;
          });
        } while (state.again && !cancelled);
      } finally {
        reading.delete(providerId);
      }
    };
    setPools((previous) => {
      const merged = new Map([...previous].filter(([id]) => ids.includes(id)));
      for (const [id, value] of readCachedAccountPools(ids, source)) {
        if (!merged.has(id)) merged.set(id, value);
      }
      return merged;
    });
    for (const providerId of ids) void read(providerId);
    const off = api.onChanged((event) => { if (ids.includes(event.providerId)) void read(event.providerId); });
    return () => {
      cancelled = true;
      off();
    };
  }, [ids, refreshKey, active, source]);
  return pools;
}

export interface RemoteAccountPoolTarget { deviceId: string; providerId: string }
export const remoteAccountPoolKey = (target: RemoteAccountPoolTarget): string => `${target.deviceId}\u0000${target.providerId}`;
const REMOTE_POOL_MIN_GAP_MS = 15_000;
const REMOTE_POOL_TARGET_LIMIT = 12;
interface SharedRead<T> { at: number; flight: Promise<T | null>; dirty: boolean; hasValue?: boolean; value?: T | null }
const sharedRemotePoolReads = new Map<string, SharedRead<SubscriptionPoolView>>();
const sharedShareQuotaReads = new Map<string, SharedRead<ShareQuotaView>>();
const SHARE_QUOTA_MIN_GAP_MS = 30_000;
function rememberSharedRead<T>(reads: Map<string, SharedRead<T>>, key: string, read: SharedRead<T>): void {
  for (const [known, value] of reads) if (read.at - value.at > 10 * 60_000) reads.delete(known);
  reads.set(key, read);
}
export function resetSharedQuotaReadsForTest(): void {
  sharedRemotePoolReads.clear();
  sharedShareQuotaReads.clear();
  localAccountPoolsCache.clear();
}

function hydrateRemotePools(list: readonly RemoteAccountPoolTarget[]): ReadonlyMap<string, SubscriptionPoolView> {
  const owner = getDataOwnerGeneration();
  const out = new Map<string, SubscriptionPoolView>();
  for (const target of list) {
    const shared = sharedRemotePoolReads.get(JSON.stringify([owner, target.deviceId, target.providerId]));
    if (shared && !shared.dirty && shared.hasValue && shared.value) {
      out.set(remoteAccountPoolKey(target), shared.value);
    }
  }
  return out;
}

export function useRemoteProviderAccountPools(targets: readonly RemoteAccountPoolTarget[], active = true): ReadonlyMap<string, SubscriptionPoolView> {
  const key = [...new Set(targets.map(remoteAccountPoolKey))].sort().slice(0, REMOTE_POOL_TARGET_LIMIT).join('\n');
  const list = useMemo((): RemoteAccountPoolTarget[] => (key ? key.split('\n').map((item) => {
    const [deviceId, providerId] = item.split('\u0000');
    return { deviceId: deviceId!, providerId: providerId! };
  }) : []), [key]);
  const foreground = useLiveQuotaForeground(active && list.length > 0);
  const [pools, setPools] = useState<ReadonlyMap<string, SubscriptionPoolView>>(() => hydrateRemotePools(list));
  useEffect(() => {
    const wanted = new Set(list.map(remoteAccountPoolKey));
    const hydrated = hydrateRemotePools(list);
    setPools((previous) => {
      const next = new Map([...previous].filter(([id]) => wanted.has(id)));
      let changed = next.size !== previous.size;
      for (const [id, value] of hydrated) {
        if (!next.has(id)) {
          next.set(id, value);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [list]);
  useEffect(() => {
    const link = window.electronAPI?.deviceLink;
    if (!link?.invoke || list.length === 0 || !active || !foreground) return undefined;
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    const state = new Map(list.map((target) => [remoteAccountPoolKey(target), { target, reading: false, again: false, timer: 0, online: null as boolean | null }]));
    const offline = new Set<string>();
    const sharedKey = (target: RemoteAccountPoolTarget) => JSON.stringify([owner, target.deviceId, target.providerId]);
    const read = async (entry: NonNullable<ReturnType<typeof state.get>>, changed = false) => {
      if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
      const key = sharedKey(entry.target);
      if (offline.has(key)) return;
      let shared = sharedRemotePoolReads.get(key);
      if (shared && changed) shared.dirty = true;
      if (entry.reading) { entry.again = true; return; }
      const wait = (shared?.at ?? 0) + REMOTE_POOL_MIN_GAP_MS - Date.now();
      if (shared && wait > 0 && shared.dirty) {
        if (!entry.timer) entry.timer = window.setTimeout(() => { entry.timer = 0; void read(entry); }, wait);
        return;
      }
      if (!shared || wait <= 0) {
        const { deviceId, providerId } = entry.target;
        const previousValue = shared && !shared.dirty && shared.hasValue ? shared.value : undefined;
        const nextShared: SharedRead<SubscriptionPoolView> = {
          at: Date.now(),
          dirty: false,
          ...(previousValue !== undefined ? { hasValue: true, value: previousValue } : {}),
          flight: (link.invoke(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{ action: 'read', providerId }], { background: true }) as Promise<SubscriptionPoolView | null>)
            .then((result) => {
              const valid = result?.providerId === providerId && Array.isArray(result.accounts) ? result : null;
              nextShared.hasValue = true;
              nextShared.value = valid;
              return valid;
            }),
        };
        shared = nextShared;
        rememberSharedRead(sharedRemotePoolReads, key, shared);
      }
      entry.reading = true;
      let next: SubscriptionPoolView | null = null;
      try {
        next = await shared.flight;
        if (!shared.dirty) entry.online = true;
      } catch (error) {
        entry.online = false;
        log.warn('accounts on another computer unavailable for the routing map', error);
      } finally {
        entry.reading = false;
      }
      if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
      if (offline.has(key)) return;
      const id = remoteAccountPoolKey(entry.target);
      if (!shared.dirty) setPools((previous) => {
        const merged = new Map(previous);
        if (next) merged.set(id, next);
        else merged.delete(id);
        return merged;
      });
      if (entry.again) { entry.again = false; void read(entry); }
    };
    for (const entry of state.values()) void read(entry);
    const offPush = link.onRemotePush?.((push, stamp) => {
      if (push.channel !== SUBSCRIPTION_ACCOUNTS_CHANGED) return;
      const providerId = (push.payload as { providerId?: unknown } | null)?.providerId;
      const entry = typeof providerId === 'string' ? state.get(remoteAccountPoolKey({ deviceId: push.deviceId, providerId })) : undefined;
      if (entry && isDeviceLinkRemotePushCurrent(push, stamp)) {
        const shared = sharedRemotePoolReads.get(sharedKey(entry.target));
        if (shared) shared.dirty = true;
        if (!entry.timer) entry.timer = window.setTimeout(() => { entry.timer = 0; void read(entry); }, 0);
      }
    });
    const offPresence = link.onPresenceChanged?.((snapshot) => {
      for (const entry of state.values()) {
        if (entry.target.deviceId !== snapshot.deviceId) continue;
        const was = entry.online;
        const key = sharedKey(entry.target);
        if (!snapshot.online) {
          entry.online = false;
          offline.add(key);
          const shared = sharedRemotePoolReads.get(key);
          if (shared) {
            shared.dirty = true;
            shared.hasValue = false;
            shared.value = null;
          }
          const id = remoteAccountPoolKey(entry.target);
          setPools((previous) => {
            if (!previous.has(id)) return previous;
            const next = new Map(previous);
            next.delete(id);
            return next;
          });
        } else if (was === false || offline.has(key)) {
          offline.delete(key);
          const shared = sharedRemotePoolReads.get(sharedKey(entry.target));
          if (shared) shared.dirty = true;
          if (!entry.timer) entry.timer = window.setTimeout(() => { entry.timer = 0; void read(entry); }, 0);
        }
      }
    });
    return () => {
      cancelled = true;
      for (const entry of state.values()) if (entry.timer) window.clearTimeout(entry.timer);
      offPush?.();
      offPresence?.();
    };
  }, [list, active, foreground]);
  return pools;
}

export interface ShareQuotaView { group: boolean; partial?: boolean; accounts: ProviderShareQuotaAccount[] }
const SHARE_QUOTA_LIMIT = 12;

function hydrateShareQuotas(ids: readonly string[]): ReadonlyMap<string, ShareQuotaView> {
  const owner = getDataOwnerGeneration();
  const out = new Map<string, ShareQuotaView>();
  for (const shareId of ids) {
    const shared = sharedShareQuotaReads.get(JSON.stringify([owner, shareId]));
    if (shared && !shared.dirty && shared.hasValue && shared.value) {
      out.set(shareId, shared.value);
    }
  }
  return out;
}

export function useShareQuotaAccounts(shareIds: readonly string[], active = true): ReadonlyMap<string, ShareQuotaView> {
  const key = [...new Set(shareIds)].sort().slice(0, SHARE_QUOTA_LIMIT).join('\n');
  const ids = useMemo(() => (key ? key.split('\n') : []), [key]);
  const foreground = useLiveQuotaForeground(active && ids.length > 0);
  const [quota, setQuota] = useState<ReadonlyMap<string, ShareQuotaView>>(() => hydrateShareQuotas(ids));
  useEffect(() => {
    const hydrated = hydrateShareQuotas(ids);
    setQuota((previous) => {
      const next = new Map([...previous].filter(([id]) => ids.includes(id)));
      let changed = next.size !== previous.size;
      for (const [id, value] of hydrated) {
        if (!next.has(id)) {
          next.set(id, value);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [ids]);
  useEffect(() => {
    const api = window.electronAPI?.providerShare;
    if (!api?.command || ids.length === 0 || !active || !foreground) return undefined;
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    for (const shareId of ids) {
      const key = JSON.stringify([owner, shareId]);
      let shared = sharedShareQuotaReads.get(key);
      if (!shared || Date.now() - shared.at >= SHARE_QUOTA_MIN_GAP_MS) {
        const previousValue = shared && !shared.dirty && shared.hasValue ? shared.value : undefined;
        const nextShared: SharedRead<ShareQuotaView> = {
          at: Date.now(),
          dirty: false,
          ...(previousValue !== undefined ? { hasValue: true, value: previousValue } : {}),
          flight: api.command({ action: 'insights', shareId, includeUsage: false })
            .then((view): ShareQuotaView | null => {
              const valid = view?.status?.quota === 'ready' && view.quota && Array.isArray(view.quota.accounts)
                ? { group: view.quota.group === true, partial: view.quota.partial === true, accounts: view.quota.accounts } : null;
              nextShared.hasValue = true;
              nextShared.value = valid;
              return valid;
            }),
        };
        shared = nextShared;
        rememberSharedRead(sharedShareQuotaReads, key, shared);
      }
      void shared.flight
        .catch((error: unknown) => {
          log.warn('share quota unavailable for the routing map', error);
          return null;
        })
        .then((next) => {
          if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
          setQuota((previous) => {
            const merged = new Map(previous);
            if (next) merged.set(shareId, next);
            else merged.delete(shareId);
            return merged;
          });
        });
    }
    return () => { cancelled = true; };
  }, [ids, active, foreground]);
  return quota;
}

export function shareAccountQuotaWindows(
  account: ProviderShareQuotaAccount, nowMs: number, models: readonly PluginQuotaModelRef[] = [],
): ProviderShareQuotaAccount['windows'] {
  if (account.state !== 'ready') return [];
  const hasResolvedModelScopes = hasResolvedPluginWindowModels(account.windows);
  return account.windows.filter((window) => Number.isFinite(window.remainingPercent)
    && (window.resetsAt === null || window.resetsAt > nowMs)
    && (!Array.isArray(window.models)
      ? (models.length === 0
        || (window.kind !== 'scoped' && !labelHasModelScope(window.label))
        || models.some((model) => scopedLabelAppliesToModel(window.label, model)))
      : (hasResolvedModelScopes || window.models.length > 0
        ? window.models.length > 0 && (models.length === 0
          || models.some((model) => Boolean(model.id && window.models!.includes(model.id))))
        : labelHasModelScope(window.label)
          && (models.length === 0 || models.some((model) => scopedLabelAppliesToModel(window.label, model))))));
}

export function shareAccountLeftPercent(
  account: ProviderShareQuotaAccount, nowMs: number, model?: PluginQuotaModelRef | null,
): number | null {
  const windows = shareAccountQuotaWindows(account, nowMs, model ? [model] : []);
  return windowsRemainingPercent(model ? windows.map((window) => ({ ...window, groupKey: '' })) : windows);
}

export function shareAccountUsageCard(account: ProviderShareQuotaAccount, options: { title: string; t: TFunction }): UsageCardAccount {
  const { title, t } = options;
  const windows = account.state === 'ready' ? account.windows : [];
  return {
    title,
    windows: windows.map((window, index) => ({
      key: String(index),
      title: window.label || (window.windowMinutes ? quotaWindowLabel(window.windowMinutes, t) : t(`providerShare.insights.${window.kind}`)),
      showRemaining: true,
      window: { utilization: 100 - window.remainingPercent, resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000 },
    })),
    ...(windows.length === 0 ? { emptyText: t(`providerShare.insights.${account.state === 'ready' ? 'unavailable' : account.state}`) } : {}),
  };
}
