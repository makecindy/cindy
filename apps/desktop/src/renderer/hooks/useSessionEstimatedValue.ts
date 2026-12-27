import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useChatDisplaySnapshot } from '@/components/chat/ChatDisplaySnapshotContext';
import { isStreamingContentOnlyUpdate } from '@/components/chat/streamingMessageProjection';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { estimatedSessionValueFor } from '@/lib/makerTransport';
import { legacyEstimateMoney, turnEstimateAmounts } from '../../shared/turnEstimateAmounts';
import { mediaValueEstimates } from '../../shared/mediaValueEstimates';
import {
  addCompatibleRegionalMoney,
  sumMoneyByCurrency,
  type RegionalMoney,
} from '../../shared/regionalMoney';
import {
  hasSubscriptionEstimateSource,
  normalizeTurnEstimateMoney,
  type TurnEstimateMoney,
} from '../../shared/turnEstimateAmounts';

interface EstimatedValueStoreSnapshot {
  messages: ChatMessage[];
  historyLoaded: boolean;
  hasMoreMessages: boolean;
}

interface EstimatedValueStoreSyncResult {
  costs: Map<string, RegionalMoney[]>;
  storeClientIds: string[];
}

interface EstimatedValueTurnCostPayload {
  clientId: string;
  turnMoney?: unknown;
  turnCostUsd?: number;
  turnCostIsEstimate?: boolean;
  turnUsageDetails?: unknown;
  mediaValueEstimates?: unknown;
}

type EstimateEntry = { clientId: string; money: RegionalMoney; additionalEstimates?: RegionalMoney[] };

function estimateFromChatMessage(message: ChatMessage): EstimateEntry | null {
  if (message.role === 'user') {
    return message.mediaValueEstimates
      ? resolveEstimatedValueTurnCostEntry({ clientId: message.clientId, mediaValueEstimates: message.mediaValueEstimates })
      : null;
  }
  return message.role === 'assistant' ? resolveEstimatedValueTurnCostEntry(message) : null;
}

function areMoneyEqual(a: TurnEstimateMoney, b: TurnEstimateMoney): boolean {
  if (
    a.amount !== b.amount ||
    a.currency !== b.currency ||
    a.approximate !== b.approximate ||
    a.kind !== b.kind ||
    a.subscriptionSourceConfirmed !== b.subscriptionSourceConfirmed
  ) {
    return false;
  }
  const aReasons = a.estimateReasons ?? [];
  const bReasons = b.estimateReasons ?? [];
  return aReasons.length === bReasons.length &&
    aReasons.every((reason, index) => reason === bReasons[index]);
}

function areCostMapsEqual(
  a: ReadonlyMap<string, RegionalMoney[]>,
  b: ReadonlyMap<string, RegionalMoney[]>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    const other = b.get(key);
    if (!other || value.length !== other.length || !value.every((money, index) => areMoneyEqual(money, other[index]))) return false;
  }
  return true;
}

function isAuthoritativeEmptyTranscript(snapshot: EstimatedValueStoreSnapshot): boolean {
  return snapshot.historyLoaded && snapshot.messages.length === 0 && !snapshot.hasMoreMessages;
}

function hasVisibleClientId(snapshot: EstimatedValueStoreSnapshot, clientId: string): boolean {
  return snapshot.messages.some((message) => message.clientId === clientId);
}

export function shouldApplyEstimatedValueEntry(
  snapshot: EstimatedValueStoreSnapshot,
  clientId: string,
  transcriptCleared: boolean,
): boolean {
  if (!transcriptCleared) return true;
  return hasVisibleClientId(snapshot, clientId);
}

export function syncEstimatedValueCostsFromStoreSnapshot(
  currentCosts: ReadonlyMap<string, RegionalMoney[]>,
  previousStoreClientIds: readonly string[],
  snapshot: EstimatedValueStoreSnapshot,
  removedClientIds?: ReadonlySet<string>,
): EstimatedValueStoreSyncResult | null {
  if (snapshot.messages.length === 0 && !snapshot.historyLoaded) return null;

  const next = new Map(currentCosts);
  if (isAuthoritativeEmptyTranscript(snapshot)) {
    return { costs: new Map(), storeClientIds: [] };
  }

  const loaded = new Set<string>();
  for (const message of snapshot.messages) {
    if (message.clientId) loaded.add(message.clientId);
  }
  const storeClientIds = [...loaded];
  const oldestRetained = previousStoreClientIds.findIndex((clientId) => loaded.has(clientId));
  if (oldestRetained >= 0) {
    for (const [index, clientId] of previousStoreClientIds.entries()) {
      if (index > oldestRetained && !loaded.has(clientId)) next.delete(clientId);
    }
  }
  for (const clientId of removedClientIds ?? []) next.delete(clientId);
  for (const message of snapshot.messages) {
    if (!message.clientId || removedClientIds?.has(message.clientId)) continue;
    const entry = estimateFromChatMessage(message);
    if (entry) {
      next.set(entry.clientId, [entry.money, ...(entry.additionalEstimates ?? [])]);
    } else {
      next.delete(message.clientId);
    }
  }
  if (areCostMapsEqual(currentCosts, next)) {
    return { costs: new Map(currentCosts), storeClientIds };
  }
  return { costs: next, storeClientIds };
}

export function resolveEstimatedValueTurnCostEntry(
  payload: EstimatedValueTurnCostPayload,
): EstimateEntry | null {
  if (!payload.clientId) return null;
  if (payload.mediaValueEstimates !== undefined) {
    const [media, ...moreMedia] = mediaValueEstimates(payload.mediaValueEstimates);
    return media ? { clientId: payload.clientId, money: media, ...(moreMedia.length > 0 && { additionalEstimates: moreMedia }) } : null;
  }
  const [money, ...additionalEstimates] = turnEstimateAmounts({ ...payload, turnCost: payload.turnMoney });
  return money ? { clientId: payload.clientId, money, ...(additionalEstimates.length > 0 && { additionalEstimates }) } : null;
}

function sumCosts(costs: Map<string, RegionalMoney[]>): RegionalMoney[] {
  const estimates = [...costs.values()].flat().filter(money => money.amount > 0);
  const otherEstimateCurrencies = new Set(estimates
    .filter(money => !hasSubscriptionEstimateSource(money))
    .map(money => money.currency));
  return sumMoneyByCurrency(estimates).map(total => {
    if (otherEstimateCurrencies.has(total.currency)) {
      return { ...total, estimateReasons: total.estimateReasons?.filter(reason => reason !== 'subscription-value') };
    }
    return total.estimateReasons?.includes('legacy-usd')
      ? { ...total, subscriptionSourceConfirmed: true }
      : total;
  });
}

const NOOP_UNSUBSCRIBE = () => {};

const sessionEstimatedValueCache = createOwnerScopedLruCache<string, RegionalMoney[]>(64);

export function useSessionEstimatedAmounts(
  sessionId: string | undefined,
  enabled: boolean,
): RegionalMoney[] {
  const displaySnapshot = useChatDisplaySnapshot(sessionId);
  const displaySnapshotRef = useRef(displaySnapshot);
  const shouldListenForDirectTurnCost = !displaySnapshot || displaySnapshot.chatRealtime;
  const costsRef = useRef<Map<string, RegionalMoney[]>>(new Map());
  const storeClientIdsRef = useRef<string[]>([]);
  const transcriptClearedRef = useRef(false);
  const removedClientIdsRef = useRef(new Set<string>());
  const ownerForCache = getDataOwnerGeneration();
  const [valueMoney, setValueMoney] = useState<RegionalMoney[]>(() => (
    enabled && sessionId ? (sessionEstimatedValueCache.get(sessionId, ownerForCache) ?? []) : []
  ));
  const subscribeSnapshot = useCallback(
    (cb: () => void) =>
      !enabled || !sessionId || displaySnapshot
        ? NOOP_UNSUBSCRIBE
        : makerChatStore.subscribe(sessionId, cb),
    [displaySnapshot, enabled, sessionId],
  );
  const stableStoreSnapshotRef = useRef<{
    sessionId: string;
    snapshot: EstimatedValueStoreSnapshot;
  } | null>(null);
  const getSnapshot = useCallback<() => EstimatedValueStoreSnapshot | null>(() => {
    if (!enabled || !sessionId) return null;
    if (displaySnapshot) return displaySnapshot;
    const live = makerChatStore.getSnapshot(sessionId);
    const cached = stableStoreSnapshotRef.current;
    if (
      cached &&
      cached.sessionId === sessionId &&
      cached.snapshot.historyLoaded === live.historyLoaded &&
      cached.snapshot.hasMoreMessages === live.hasMoreMessages &&
      isStreamingContentOnlyUpdate(cached.snapshot.messages, live.messages)
    ) {
      return cached.snapshot;
    }
    stableStoreSnapshotRef.current = { sessionId, snapshot: live };
    return live;
  }, [displaySnapshot, enabled, sessionId]);
  const storeSnapshot = useSyncExternalStore(subscribeSnapshot, getSnapshot, getSnapshot);

  useEffect(() => {
    displaySnapshotRef.current = displaySnapshot;
  }, [displaySnapshot]);

  useEffect(() => {
    costsRef.current = new Map();
    storeClientIdsRef.current = [];
    transcriptClearedRef.current = false;
    removedClientIdsRef.current.clear();
    const cached = enabled && sessionId ? sessionEstimatedValueCache.get(sessionId) : undefined;
    setValueMoney(cached ?? []);
  }, [enabled, sessionId]);

  useEffect(() => {
    if (!enabled || !sessionId) return undefined;
    return makerChatStore.subscribeToMessageRemovals(sessionId, (clientIds) => {
      let changed = false;
      for (const clientId of clientIds) {
        removedClientIdsRef.current.add(clientId);
        if (displaySnapshotRef.current?.chatRealtime === false) continue;
        if (costsRef.current.delete(clientId)) changed = true;
      }
      if (changed) setValueMoney(sumCosts(costsRef.current));
    });
  }, [enabled, sessionId]);

  useEffect(() => {
    if (!enabled || !sessionId || !storeSnapshot) return;
    if (isAuthoritativeEmptyTranscript(storeSnapshot)) {
      transcriptClearedRef.current = true;
      sessionEstimatedValueCache.delete(sessionId);
      setValueMoney((previous) => (previous.length > 0 ? [] : previous));
    }
    const result = syncEstimatedValueCostsFromStoreSnapshot(
      costsRef.current,
      storeClientIdsRef.current,
      storeSnapshot,
      removedClientIdsRef.current,
    );
    if (!result) return;
    storeClientIdsRef.current = result.storeClientIds;
    if (areCostMapsEqual(costsRef.current, result.costs)) return;
    costsRef.current = result.costs;
    const summed = sumCosts(result.costs);
    if (summed.length > 0 || transcriptClearedRef.current) {
      sessionEstimatedValueCache.set(sessionId, summed);
    }
    setValueMoney(summed);
  }, [enabled, sessionId, storeSnapshot]);

  useEffect(() => {
    if (!enabled || !sessionId) return undefined;
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    const applyCosts = (next: Map<string, RegionalMoney[]>): void => {
      if (cancelled || !isDataOwnerGenerationCurrent(owner) || areCostMapsEqual(costsRef.current, next)) return;
      costsRef.current = next;
      const summed = sumCosts(next);
      sessionEstimatedValueCache.set(sessionId, summed, owner);
      setValueMoney(summed);
    };
    const canMerge = (clientId: string): boolean => {
      if (cancelled || !clientId || removedClientIdsRef.current.has(clientId)) return false;
      const snapshot = displaySnapshotRef.current ?? makerChatStore.getSnapshot(sessionId);
      return shouldApplyEstimatedValueEntry(snapshot, clientId, transcriptClearedRef.current);
    };
    let updatedDuringRead: Set<string> | null = new Set();

    if (!shouldListenForDirectTurnCost) {
      return () => {
        cancelled = true;
      };
    }

    const unsubscribeTurnCost = window.electronAPI.onUsageMessageTurnCost?.(
      (payload, ownerStamp) => {
        if (!isDataOwnerPushCurrent(ownerStamp)) return;
        if (payload.sessionId !== sessionId) return;
        if (!canMerge(payload.clientId)) return;
        const entry = resolveEstimatedValueTurnCostEntry(payload);
        if (!entry && payload.turnCostIsEstimate === undefined && !payload.turnMoney) return;
        updatedDuringRead?.add(payload.clientId);
        const next = new Map(costsRef.current);
        if (entry) next.set(entry.clientId, [entry.money, ...(entry.additionalEstimates ?? [])]);
        else next.delete(payload.clientId);
        applyCosts(next);
      },
    );
    void estimatedSessionValueFor(sessionId)
      .then((snapshot) => {
        if (cancelled) return;
        const next = new Map(costsRef.current);
        for (const entry of snapshot.entries) {
          if (updatedDuringRead?.has(entry.clientId) || !canMerge(entry.clientId)) continue;
          const normalized =
            normalizeTurnEstimateMoney(entry.money) ??
            (typeof entry.costUsd === 'number'
              ? legacyEstimateMoney(entry.costUsd)
              : null);
          if (!normalized) continue;
          const amounts = entry.additionalEstimates?.length
            ? [normalized, ...entry.additionalEstimates.map(normalizeTurnEstimateMoney)
                .filter((value): value is RegionalMoney => value?.kind === 'value-estimate' && value.amount > 0)]
            : turnEstimateAmounts({ turnCost: normalized, turnCostIsEstimate: true, turnUsageDetails: entry.turnUsageDetails });
          if (amounts.length) next.set(entry.clientId, amounts);
        }
        applyCosts(next);
      })
      .catch(() => {
      })
      .finally(() => { updatedDuringRead = null; });

    return () => {
      cancelled = true;
      unsubscribeTurnCost?.();
    };
  }, [enabled, sessionId, shouldListenForDirectTurnCost]);

  return valueMoney;
}

export function useSessionEstimatedValue(sessionId: string | undefined, enabled: boolean): RegionalMoney | null {
  return addCompatibleRegionalMoney(useSessionEstimatedAmounts(sessionId, enabled));
}
