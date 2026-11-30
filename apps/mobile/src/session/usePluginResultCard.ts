import { cardPrLinkKey } from '@cindy/maker-shared';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useIsFocused } from 'expo-router';
import { AppState } from 'react-native';
import type { RemoteResourceBlock } from '@cindy/device-link';
import { parseMailCard } from '@cindy/maker-shared/ghost-card-form';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { getRemoteResource } from '@/device-link/remoteResources';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import {
  PLUGIN_RESOURCE_PR_REFRESH_MS,
  PLUGIN_RESOURCE_SUPERSEDED_ERROR,
  beginPluginResourceRead,
  buildPluginResourceCacheKey,
  hydratePluginResultCardCache,
  invalidatePluginResourceCache,
  isPluginResourceFenceCurrent,
  isPluginResourceReadCurrent,
  isPluginResourceUnavailableError,
  peekPluginResourceCache,
  subscribePluginResourceCache,
  touchPluginResourceCache,
  type PluginResourceCacheMeta,
  type PluginResourceSnapshot,
} from '@/session/pluginResultCardCache';

function isSupersededCardBlocks(blocks: readonly RemoteResourceBlock[] | undefined): boolean {
  return blocks?.some(block => block.primitive === 'plugin-card-actions' &&
    (typeof (block.data as { supersededBy?: unknown } | undefined)?.supersededBy === 'string' ||
      !!parseMailCard((block.data as { mail?: unknown } | undefined)?.mail)?.supersededBy)) ?? false;
}

function hasLivePrStatus(blocks: readonly RemoteResourceBlock[] | undefined): boolean {
  // Live PR state arrives either as a status slot or only on a PR link's `prState` (the title icon).
  // A card the plugin moved is hidden, so nobody sees its status: stop refreshing it.
  return !!blocks?.some(block => {
    if (block.primitive !== 'plugin-card-actions') return false;
    const data = block.data as { prStatus?: unknown; items?: unknown; supersededBy?: unknown } | undefined;
    if (typeof data?.supersededBy === 'string') return false;
    return (Array.isArray(data?.prStatus) && data.prStatus.length > 0) ||
      (Array.isArray(data?.items) && data.items.some(item => !!item && typeof item === 'object' &&
        ('prState' in item || (typeof (item as { url?: unknown }).url === 'string' && cardPrLinkKey((item as { url: string }).url)))));
  });
}

/** Card content and Host-projected actions are scoped to account + device + task.
 * Cached in process memory across list virtualization unmounts and page navigation,
 * refreshing after foreground/reconnect and host invalidation; stale replies cannot
 * replace a recycled row or another account's card. */
export function usePluginResultCard(deviceId: string | undefined, sessionId: string, callId: string, followMailReplacement = false) {
  const resource = useSessionPluginResource(deviceId, sessionId, callId, 'plugin-results', 'card', followMailReplacement);
  // A card the plugin moved to a newer call (or a replaced mail view) is shown only at its new place.
  const hidden = isSupersededCardBlocks(resource.blocks);
  return { ...resource, hidden };
}

export function useSessionPluginResource(deviceId: string | undefined, sessionId: string, callId: string, collectionId: string, kind: string, followMailReplacement = false) {
  const { invoke, connectionEpoch, status, onRemoteResourceChanged, subscribe, unsubscribe } = useDeviceLink(deviceId);
  const { accountGeneration, user } = useAuth();
  const persistUserId = user?.id ?? '';
  const focused = useIsFocused();
  const subscriberId = useId();
  const [attempt, setAttempt] = useState(0);
  const [localError, setLocalError] = useState<{ binding: string; error: boolean }>();
  // Fallback only when a single payload exceeds the cache byte ceiling and is intentionally skipped from cache.
  const [uncached, setUncached] = useState<{ binding: string; clearEpoch: number; deviceEpoch: number; snapshot: PluginResourceSnapshot }>();
  const binding = buildPluginResourceCacheKey(accountGeneration, deviceId, sessionId, callId, collectionId, kind, followMailReplacement);
  const current = useRef(binding); current.current = binding;
  const handledAttemptRef = useRef(0);
  const wasOfflineRef = useRef(false);
  if (status !== 'online') wasOfflineRef.current = true;
  const subscribeCache = useCallback(
    (listener: () => void) => subscribePluginResourceCache(binding, listener),
    [binding],
  );
  const getCacheSnapshot = useCallback(
    () => peekPluginResourceCache(binding),
    [binding],
  );
  const cached = useSyncExternalStore(subscribeCache, getCacheSnapshot, getCacheSnapshot);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  useEffect(() => {
    if (persistUserId && collectionId === 'plugin-results' && kind === 'card' && !followMailReplacement) {
      void hydratePluginResultCardCache(accountGeneration, persistUserId);
    }
  }, [accountGeneration, persistUserId, collectionId, kind, followMailReplacement]);
  useEffect(() => {
    if (!deviceId || !focused || status !== 'online') return;
    touchPluginResourceCache(binding);
    const manualRetry = attempt !== handledAttemptRef.current;
    handledAttemptRef.current = attempt;
    const resumedFromOffline = wasOfflineRef.current;
    wasOfflineRef.current = false;
    let disposed = false;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    const id = JSON.stringify([sessionId, callId]);
    const initialCached = peekPluginResourceCache(binding);
    let pollsPrStatus = initialCached?.pollsPrStatus ?? false;
    let resolvedId = initialCached ? JSON.stringify([sessionId, initialCached.callId]) : id;
    const meta: PluginResourceCacheMeta = {
      binding,
      accountGeneration,
      deviceId,
      sessionId,
      initialCallId: callId,
      collectionId,
      kind,
      followMailReplacement,
      ...(persistUserId ? { persistUserId } : {}),
    };
    const scheduleStatusRefresh = (delayMs = PLUGIN_RESOURCE_PR_REFRESH_MS) => {
      if (statusTimer) clearTimeout(statusTimer);
      statusTimer = pollsPrStatus && !disposed && AppState.currentState === 'active'
        ? setTimeout(() => { statusTimer = undefined; void loadAndSchedule({ force: true }); }, Math.max(0, delayMs))
        : undefined;
    };
    const load = async (force: boolean) => {
      if (AppState.currentState !== 'active') return;
      const expected = ++generation;
      const valid = () => !disposed && current.current === binding && generation === expected && AppState.currentState === 'active';
      const handle = beginPluginResourceRead(meta, {
        force,
        connectionEpoch,
        loader: async (isStillCurrent) => {
          const read = (next: string) => getRemoteResource(invoke, { deviceId, deviceName: deviceId }, { collectionId, kind, id: JSON.stringify([sessionId, next]) }, undefined, collectionId === 'plugin-results' ? ['plugin-card-actions', 'plugin-card-forms', 'plugin-card-rich', 'plugin-card-session-links'] : []);
          let next = callId, resource = await read(next);
          if (followMailReplacement) {
            const identity = (blocks: RemoteResourceBlock[] | undefined) => {
              const data = blocks?.find(block => block.primitive === 'plugin-card-actions')?.data as { pluginId?: unknown; mail?: unknown } | undefined;
              const mail = parseMailCard(data?.mail);
              return mail && typeof data?.pluginId === 'string' && data.pluginId ? { pluginId: data.pluginId, mail } : undefined;
            };
            const first = identity(resource.blocks), visited = new Set([next]);
            let card = first;
            while (card?.mail.supersededBy) {
              if (!valid() || !isStillCurrent()) throw new Error(PLUGIN_RESOURCE_SUPERSEDED_ERROR);
              next = card.mail.supersededBy;
              if (visited.has(next) || visited.size >= 32) throw new Error('NOT_FOUND: Mail replacement unavailable');
              visited.add(next);
              resource = await read(next);
              card = identity(resource.blocks);
              // Host verifies task ownership on every resource read; additionally
              // reject a replacement belonging to another installation or draft.
              if (!card || card.pluginId !== first!.pluginId || card.mail.accountId !== first!.mail.accountId || card.mail.draftId !== first!.mail.draftId)
                throw new Error('NOT_FOUND: Mail replacement unavailable');
            }
          }
          const blocks = resource.blocks ?? [];
          const title = typeof resource.display.title === 'string' ? resource.display.title : resource.display.title.fallback;
          const emptyCardError = kind === 'card' && !blocks.length;
          return {
            callId: next,
            blocks,
            title,
            error: emptyCardError,
            pollsPrStatus: hasLivePrStatus(blocks),
            superseded: isSupersededCardBlocks(blocks),
          };
        },
      });
      try {
        const snapshot = await handle.promise;
        const stillCurrent = isPluginResourceReadCurrent(
          meta.binding,
          meta.deviceId,
          meta.accountGeneration,
          handle.clearEpoch,
          handle.deviceEpoch,
          handle.version,
        );
        if (valid() && stillCurrent) {
          resolvedId = JSON.stringify([sessionId, snapshot.callId]);
          pollsPrStatus = snapshot.pollsPrStatus;
          setLocalError({ binding, error: snapshot.error });
          setUncached(
            peekPluginResourceCache(binding)
              ? undefined
              : { binding, clearEpoch: handle.clearEpoch, deviceEpoch: handle.deviceEpoch, snapshot },
          );
        }
      } catch (error) {
        if (error instanceof Error && error.message === PLUGIN_RESOURCE_SUPERSEDED_ERROR) return;
        const stillCurrent = isPluginResourceReadCurrent(
          meta.binding,
          meta.deviceId,
          meta.accountGeneration,
          handle.clearEpoch,
          handle.deviceEpoch,
          handle.version,
        );
        if (!stillCurrent) return;
        const unavailable = isPluginResourceUnavailableError(error);
        // A card gone for good stops the refresh; a transient failure keeps it going so the next minute retries.
        if (unavailable && valid()) {
          pollsPrStatus = false;
          setUncached(undefined);
        }
        if (valid()) setLocalError({ binding, error: true });
      }
    };
    // A read that a newer one overtook must not touch the refresh timer: the newer read schedules its own.
    const loadAndSchedule = async (options: { force: boolean }) => {
      const before = generation;
      await load(options.force);
      if (generation === before + 1) scheduleStatusRefresh();
    };
    const offPush = onRemoteResourceChanged((source, payload) => {
      if (source !== deviceId || payload.collectionId !== collectionId) return;
      if (payload.resourceRefs?.length && !payload.resourceRefs.some((ref) => ref.kind === kind && (ref.id === id || ref.id === resolvedId))) return;
      invalidatePluginResourceCache(source, payload);
      // Pre-push in-flight reads were already fenced above; force=false lets co-mounted subscribers share one refresh.
      if (!timer) timer = setTimeout(() => { timer = undefined; void loadAndSchedule({ force: false }); }, 200);
    });
    const offTopic = startFocusedTopicSubscription({ deviceId, owner: `${collectionId}:${id}:${subscriberId}`, topic: 'sessions', subscribe, unsubscribe });
    const listener = AppState.addEventListener('change', (next) => {
      generation += 1;
      if (next === 'active') void loadAndSchedule({ force: collectionId !== 'plugin-identities' });
    });
    const ageMs = initialCached ? Math.max(0, Date.now() - initialCached.fetchedAt) : Infinity;
    const cacheFresh =
      !manualRetry &&
      !resumedFromOffline &&
      !followMailReplacement &&
      initialCached !== undefined &&
      !initialCached.stale &&
      !initialCached.error &&
      initialCached.connectionEpoch === connectionEpoch &&
      (collectionId === 'plugin-identities' || initialCached.superseded || ageMs < PLUGIN_RESOURCE_PR_REFRESH_MS);
    if (cacheFresh) {
      if (pollsPrStatus) scheduleStatusRefresh(PLUGIN_RESOURCE_PR_REFRESH_MS - ageMs);
    } else {
      const force = manualRetry || resumedFromOffline || followMailReplacement;
      void loadAndSchedule({ force });
    }
    return () => { disposed = true; generation += 1; offPush(); offTopic(); listener.remove(); if (timer) clearTimeout(timer); if (statusTimer) clearTimeout(statusTimer); };
  }, [subscriberId, focused, binding, accountGeneration, persistUserId, deviceId, sessionId, callId, collectionId, kind, followMailReplacement, attempt, connectionEpoch, status, invoke, onRemoteResourceChanged, subscribe, unsubscribe]);
  const uncachedSnapshot =
    deviceId &&
    uncached?.binding === binding &&
    isPluginResourceFenceCurrent(deviceId, uncached.clearEpoch, uncached.deviceEpoch)
      ? uncached.snapshot
      : undefined;
  const resolved = cached ?? uncachedSnapshot;
  const error =
    !deviceId ||
    status !== 'online' ||
    (localError?.binding === binding ? localError.error : resolved?.error === true);
  return { callId: resolved?.callId, title: resolved?.title, blocks: resolved?.blocks, error, retry };
}
