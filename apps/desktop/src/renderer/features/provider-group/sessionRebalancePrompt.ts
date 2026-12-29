import { createElement, useEffect } from 'react';
import type { TFunction } from 'i18next';
import { toast } from '@/lib/toast';
import { scheduleAfterNextPaint } from '@/lib/afterNextPaint';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { SessionRebalanceChoices, type RebalanceChoice } from './SessionRebalanceChoices';
import {
  applySessionRebalancePreferencePatch,
  prefetchedRebalances as prefetched,
  inFlightRebalances as inFlight,
  rebalanceCacheKey as cacheKey,
} from './sessionRebalanceCache';
export { applySessionRebalancePreferencePatch } from './sessionRebalanceCache';

import { PROVIDER_GROUP_REMOTE_CHANNEL, isSharedTaskPeer } from '@cindy/device-link';

import { formatQuotaResetCountdown } from '@/components/status/usageCardModel';

import {
  parseProviderGroupRebalanceSuggestion,
  type ProviderGroupCommand,
  type ProviderGroupRebalanceSuggestion,
} from '../../../shared/providerGroup';

export const SESSION_REBALANCE_QUERY_TIMEOUT_MS = 5_000;
export const SESSION_REBALANCE_CACHE_MS = 10 * 60_000;
export const SESSION_REBALANCE_REFRESH_MS = 5 * 60_000;
const MAX_PREFETCHED = 200;

type Confirm = (options: ConfirmOptions) => Promise<boolean>;

type RebalanceRequest = Extract<ProviderGroupCommand, { action: 'rebalance-suggestion' | 'rebalance-decision' | 'rebalance-preference' }>;

function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), SESSION_REBALANCE_QUERY_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

async function command(hostDeviceId: string | undefined, request: RebalanceRequest): Promise<unknown> {
  if (hostDeviceId) {
    const deviceLink = window.electronAPI?.deviceLink;
    if (typeof deviceLink?.invoke !== 'function' || isSharedTaskPeer(hostDeviceId)) return null;
    return deviceLink.invoke(hostDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [request]);
  }
  const api = window.electronAPI?.providerGroup;
  if (typeof api?.command !== 'function') return null;
  return api.command(request);
}

export async function prefetchSessionRebalance(sessionId: string, hostDeviceId?: string): Promise<void> {
  const key = cacheKey(sessionId, hostDeviceId);
  if (inFlight.has(key)) return;
  const request = { invalidated: false };
  inFlight.set(key, request);
  try {
    const raw = await withTimeout(command(hostDeviceId, { action: 'rebalance-suggestion', sessionId }), null);
    if (request.invalidated) return;
    prefetched.delete(key);
    prefetched.set(key, { at: Date.now(), suggestion: parseProviderGroupRebalanceSuggestion(raw) });
    if (prefetched.size > MAX_PREFETCHED) prefetched.delete(prefetched.keys().next().value!);
  } finally {
    inFlight.delete(key);
  }
}

export function useSessionRebalancePrefetch(sessionId: string | undefined, hostDeviceId: string | undefined, idle: boolean): void {
  useEffect(() => {
    if (!sessionId || !idle) return;
    const existing = prefetched.get(cacheKey(sessionId, hostDeviceId));
    const cancelInitial = !existing || Date.now() - existing.at >= SESSION_REBALANCE_REFRESH_MS
      ? scheduleAfterNextPaint(() => {
          void prefetchSessionRebalance(sessionId, hostDeviceId);
        })
      : null;
    const timer = setInterval(() => void prefetchSessionRebalance(sessionId, hostDeviceId), SESSION_REBALANCE_REFRESH_MS);
    return () => {
      cancelInitial?.();
      clearInterval(timer);
    };
  }, [sessionId, hostDeviceId, idle]);
}

function takePrefetched(sessionId: string, hostDeviceId: string | undefined): ProviderGroupRebalanceSuggestion {
  const key = cacheKey(sessionId, hostDeviceId);
  const entry = prefetched.get(key);
  prefetched.delete(key);
  return entry && Date.now() - entry.at <= SESSION_REBALANCE_CACHE_MS ? entry.suggestion : null;
}

async function recordDecision(
  sessionId: string,
  memberKey: string,
  remember: boolean,
  hostDeviceId: string | undefined,
  clientId: string,
): Promise<boolean> {
  try {
    const raw = await command(hostDeviceId, { action: 'rebalance-decision', sessionId, memberKey, remember, clientId });
    return !!raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

export function describeSessionRebalance(
  suggestion: Exclude<NonNullable<ProviderGroupRebalanceSuggestion>, { kind: 'plugin-switch' }>,
  t: TFunction,
  nowMs = Date.now(),
): string {
  const left = Math.max(0, Math.round(100 - suggestion.quota.usedPercent));
  const reset = suggestion.quota.resetAtMs === null
    ? null
    : formatQuotaResetCountdown(suggestion.quota.resetAtMs / 1000, nowMs, t);
  const quota = reset
    ? t('providerGroup.rebalance.quotaReset', { left, reset })
    : t('providerGroup.rebalance.quota', { left });
  return t('providerGroup.rebalance.description', { label: suggestion.label, quota });
}

export async function offerSessionRebalance(options: {
  sessionId: string;
  hostDeviceId?: string;
  confirm: Confirm;
  t: TFunction;
}): Promise<((clientId: string) => Promise<void>) | undefined> {
  const { sessionId, hostDeviceId, confirm, t } = options;
  const suggestion = takePrefetched(sessionId, hostDeviceId);
  if (!suggestion || suggestion.kind === 'plugin-switch') return;
  if (suggestion.kind === 'auto') {
    return async (clientId) => { await recordDecision(sessionId, suggestion.memberKey, false, hostDeviceId, clientId); };
  }
  const selection: { value: RebalanceChoice } = { value: 'once' };
  const ok = await confirm({
    title: t('providerGroup.rebalance.title', { label: suggestion.label }),
    description: describeSessionRebalance(suggestion, t),
    content: createElement(SessionRebalanceChoices, { onChange: (value) => { selection.value = value; } }),
    confirmText: t('providerGroup.rebalance.send'),
    cancelText: t('providerGroup.rebalance.cancel'),
    autoFocusConfirm: true,
  });
  if (!ok) return;
  if (selection.value === 'off') {
    const completion = command(hostDeviceId, { action: 'rebalance-preference', sessionId, enabled: false }).then((result) => {
      if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== true) {
        toast.error(t('providerGroup.rebalance.disableFailed'));
      } else {
        applySessionRebalancePreferencePatch(sessionId, { providerGroupRebalanceEnabled: false }, hostDeviceId);
      }
    }, () => { toast.error(t('providerGroup.rebalance.disableFailed')); });
    await withTimeout(completion, undefined);
    return;
  }
  return async (clientId) => { await recordDecision(sessionId, suggestion.memberKey, selection.value === 'auto', hostDeviceId, clientId); };
}

export async function readPluginGroupSwitchOffer(sessionId: string, hostDeviceId?: string) {
  const raw = await withTimeout(command(hostDeviceId, { action: 'rebalance-suggestion', sessionId }), null);
  const suggestion = parseProviderGroupRebalanceSuggestion(raw);
  return suggestion?.kind === 'plugin-switch' ? suggestion : null;
}

export async function acceptPluginGroupSwitchOffer(sessionId: string, memberKey: string, hostDeviceId?: string): Promise<boolean> {
  const raw = await command(hostDeviceId, { action: 'rebalance-decision', sessionId, memberKey, remember: false });
  return !!raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true;
}
