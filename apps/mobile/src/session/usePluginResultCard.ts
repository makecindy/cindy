import {
  cardPrLinkKey,
  parsePushedPrStatusResult,
  prStatusContentDigest,
  prStatusKey,
  qualifiedCardPrKey,
  type PrStatusResult,
} from '@cindy/maker-shared';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useIsFocused } from 'expo-router';
import { AppState } from 'react-native';
import type { RemoteResourceBlock } from '@cindy/device-link';
import { parseMailCard, PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE } from '@cindy/maker-shared/ghost-card-form';
import { PLUGIN_CARD_PENDING_PRIMITIVE } from '@cindy/maker-shared/ghost-card-action';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { getRemoteResource, listRemoteCollection } from '@/device-link/remoteResources';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import {
  readLatestDevicePrStatus,
  subscribeDevicePrStatusChanges,
  syncPluginCardPrStatuses,
} from '@/session/homeSessionPrStore';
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
import { peekSpawnCallIds, rememberSpawnCallIds } from '@/session/pluginSpawnCardCache';

function isSupersededCardBlocks(blocks: readonly RemoteResourceBlock[] | undefined): boolean {
  return blocks?.some(block => block.primitive === 'plugin-card-actions' &&
    (typeof (block.data as { supersededBy?: unknown } | undefined)?.supersededBy === 'string' ||
      !!parseMailCard((block.data as { mail?: unknown } | undefined)?.mail)?.supersededBy)) ?? false;
}

function hasLivePrStatus(blocks: readonly RemoteResourceBlock[] | undefined): boolean {
  return !!blocks?.some(block => {
    if (block.primitive !== 'plugin-card-actions') return false;
    const data = block.data as { prStatus?: unknown; items?: unknown; supersededBy?: unknown } | undefined;
    if (typeof data?.supersededBy === 'string') return false;
    return (Array.isArray(data?.prStatus) && data.prStatus.length > 0) ||
      (Array.isArray(data?.items) && data.items.some(item => !!item && typeof item === 'object' &&
        ('prState' in item || (typeof (item as { url?: unknown }).url === 'string' && cardPrLinkKey((item as { url: string }).url)))));
  });
}

function cardNeedsReloadForPrStatus(
  blocks: readonly RemoteResourceBlock[] | undefined,
  incoming: PrStatusResult,
  options?: { ignoreObservedAt?: boolean },
): boolean {
  if (!blocks || blocks.length === 0) return false;
  const targetKey = prStatusKey(incoming);
  const incomingState = incoming.ok ? incoming.status : null;
  const incomingDigest = prStatusContentDigest(incoming);
  for (const block of blocks) {
    if (block.primitive !== 'plugin-card-actions' || !block.data || typeof block.data !== 'object') continue;
    const data = block.data as { prStatus?: unknown; items?: unknown; supersededBy?: unknown };
    if (typeof data.supersededBy === 'string') continue;
    let staleForTarget = false;
    if (Array.isArray(data.prStatus)) {
      for (const slot of data.prStatus) {
        if (!slot || typeof slot !== 'object') continue;
        const record = slot as { key?: unknown; status?: unknown };
        if (typeof record.key !== 'string') continue;
        if (qualifiedCardPrKey(record.key) !== targetKey) continue;
        if (!record.status) {
          if (incoming.ok) return true;
          continue;
        }
        const current = parsePushedPrStatusResult(record.status);
        if (!current) return true;
        if (
          !options?.ignoreObservedAt
          && current.ok
          && incoming.ok
          && typeof current.observedAt === 'number'
          && typeof incoming.observedAt === 'number'
          && incoming.observedAt < current.observedAt
        ) {
          staleForTarget = true;
          continue;
        }
        if (prStatusContentDigest(current) !== incomingDigest) return true;
      }
    }
    if (!staleForTarget && Array.isArray(data.items)) {
      for (const item of data.items) {
        if (!item || typeof item !== 'object') continue;
        const record = item as { url?: unknown; prState?: unknown };
        if (typeof record.url !== 'string') continue;
        if (qualifiedCardPrKey(cardPrLinkKey(record.url) ?? null) !== targetKey) continue;
        const currentState = typeof record.prState === 'string' ? record.prState : null;
        if (currentState !== incomingState) return true;
      }
    }
  }
  return false;
}

function collectOutdatedTrackedPrStatuses(
  scope: string,
  deviceId: string,
  blocks: readonly RemoteResourceBlock[] | undefined,
): PrStatusResult[] {
  if (!blocks || blocks.length === 0) return [];
  const checked = new Set<string>();
  const outdated: PrStatusResult[] = [];
  const checkKey = (key: string | null): void => {
    if (!key || checked.has(key)) return;
    checked.add(key);
    const tracked = readLatestDevicePrStatus(scope, deviceId, key);
    if (tracked !== undefined && cardNeedsReloadForPrStatus(blocks, tracked)) {
      outdated.push(tracked);
    }
  };
  for (const block of blocks) {
    if (block.primitive !== 'plugin-card-actions' || !block.data || typeof block.data !== 'object') continue;
    const data = block.data as { prStatus?: unknown; items?: unknown; supersededBy?: unknown };
    if (typeof data.supersededBy === 'string') continue;
    if (Array.isArray(data.prStatus)) {
      for (const slot of data.prStatus) {
        if (!slot || typeof slot !== 'object') continue;
        const key = (slot as { key?: unknown }).key;
        if (typeof key === 'string') checkKey(qualifiedCardPrKey(key));
      }
    }
    if (Array.isArray(data.items)) {
      for (const item of data.items) {
        if (!item || typeof item !== 'object') continue;
        const url = (item as { url?: unknown }).url;
        if (typeof url === 'string') checkKey(qualifiedCardPrKey(cardPrLinkKey(url) ?? null));
      }
    }
  }
  return outdated;
}

const spawnReads = new Map<string, { promise: Promise<string[]>; consumers: Set<() => boolean>; stale: boolean }>();
const MAX_SPAWN_CARDS = 5000;

export function usePluginSpawnCards(deviceId: string | undefined, sessionId: string, rootCallId: string, enabled = true) {
  const { invoke, onRemoteResourceChanged, subscribe, unsubscribe } = useDeviceLinkActions();
  const { status, connectionEpoch } = useDeviceLinkPeerConnection(deviceId);
  const { accountGeneration } = useAuth();
  const focused = useIsFocused();
  const owner = useId();
  const binding = JSON.stringify([accountGeneration, deviceId, sessionId, rootCallId]);
  const scope = JSON.stringify([binding, connectionEpoch, status, focused, enabled]);
  const current = useRef(scope); current.current = scope;
  const [snapshot, setSnapshot] = useState<{ binding: string; ids: string[] }>();
  const [failure, setFailure] = useState<{ binding: string; error: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  useEffect(() => {
    if (!enabled || !deviceId || !focused || status !== 'online' || rootCallId.includes('::sp')) return;
    let disposed = false, reading = false, dirty = false, generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const valid = () => !disposed && current.current === scope && AppState.currentState === 'active';
    const load = async () => {
      if (!valid() || reading) return;
      reading = true; dirty = false;
      const expected = generation;
      let pending = spawnReads.get(scope);
      try {
        if (pending && (pending.stale || ![...pending.consumers].some(isCurrent => isCurrent()))) pending = undefined;
        if (!pending) {
          const consumers = new Set([valid]);
          const promise = Promise.resolve().then(async () => {
            const ids = new Set<string>(), cursors = new Set<string>();
            let cursor: string | undefined;
            for (let page = 0; page < 25; page += 1) {
              if (![...consumers].some(isCurrent => isCurrent())) throw new Error(PLUGIN_RESOURCE_SUPERSEDED_ERROR);
              const result = await listRemoteCollection(invoke, { deviceId, deviceName: deviceId },
                'plugin-results', undefined, JSON.stringify([sessionId, rootCallId]), cursor);
              for (const item of result.items.slice(0, 200)) {
                if (item.ref.collectionId !== 'plugin-results' || item.ref.kind !== 'card') continue;
                let ref: unknown;
                try { ref = JSON.parse(item.ref.id); } catch { continue; }
                if (Array.isArray(ref) && ref.length === 2 && ref[0] === sessionId &&
                    typeof ref[1] === 'string' && ref[1].startsWith(rootCallId + '::sp') && ref[1].length <= 128)
                  ids.add(ref[1]);
              }
              if (!result.nextCursor || ids.size >= MAX_SPAWN_CARDS) break;
              if (cursors.has(result.nextCursor)) throw new Error('Repeated card cursor');
              cursor = result.nextCursor; cursors.add(cursor);
            }
            return [...ids].sort();
          });
          pending = { promise, consumers, stale: false };
          spawnReads.set(scope, pending);
          void promise.finally(() => { if (spawnReads.get(scope) === pending) spawnReads.delete(scope); }).catch(() => undefined);
        }
        pending.consumers.add(valid);
        const ids = await pending.promise;
        if (valid() && expected === generation) {
          setSnapshot({ binding, ids });
          rememberSpawnCallIds(binding, connectionEpoch, ids);
          setFailure({ binding, error: false });
        }
      } catch {
        if (valid() && expected === generation) setFailure({ binding, error: true });
      } finally {
        pending?.consumers.delete(valid);
        reading = false;
        if (valid() && dirty) schedule(false);
      }
    };
    const schedule = (invalidate = true) => {
      if (!valid()) return;
      if (invalidate) {
        const pending = spawnReads.get(scope);
        if (pending) pending.stale = true;
      }
      if (reading) { dirty = true; return; }
      if (!timer) timer = setTimeout(() => { timer = undefined; void load(); }, 200);
    };
    const off = onRemoteResourceChanged((source, payload) => {
      if (source !== deviceId || payload.collectionId !== 'plugin-results') return;
      if (payload.resourceRefs?.length && !payload.resourceRefs.some(ref => {
        if (ref.kind !== 'card') return false;
        try {
          const ids: unknown = JSON.parse(ref.id);
          return Array.isArray(ids) && ids.length === 2 && ids[0] === sessionId && typeof ids[1] === 'string' &&
            (ids[1] === rootCallId || ids[1].startsWith(rootCallId + '::sp'));
        } catch { return false; }
      })) return;
      schedule();
    });
    const stop = startFocusedTopicSubscription({ deviceId, owner: `plugin-spawns:${owner}`, topic: 'sessions', subscribe, unsubscribe });
    const app = AppState.addEventListener('change', next => { generation += 1; if (next === 'active') schedule(); });
    void load();
    return () => { disposed = true; generation += 1; off(); stop(); app.remove(); if (timer) clearTimeout(timer); };
  }, [binding, scope, enabled, deviceId, sessionId, rootCallId, focused, status, invoke, onRemoteResourceChanged, subscribe, unsubscribe, owner, attempt]);
  const settledIds = snapshot?.binding === binding ? snapshot.ids : enabled ? peekSpawnCallIds(binding, connectionEpoch) : undefined;
  return {
    callIds: settledIds ?? [],
    error: enabled && failure?.binding === binding && failure.error,
    retry,
  };
}

export function usePluginResultCard(deviceId: string | undefined, sessionId: string, callId: string, followMailReplacement = false, includeSpawnCards = false) {
  const resource = useSessionPluginResource(deviceId, sessionId, callId, 'plugin-results', 'card', followMailReplacement);
  const spawned = usePluginSpawnCards(deviceId, sessionId, callId, includeSpawnCards && !followMailReplacement);
  const retry = useCallback(() => { resource.retry(); spawned.retry(); }, [resource.retry, spawned.retry]);
  const hidden = isSupersededCardBlocks(resource.blocks);
  return { ...resource, hidden, spawnCallIds: spawned.callIds, error: resource.error || spawned.error, retry };
}

export function useSessionPluginResource(deviceId: string | undefined, sessionId: string, callId: string, collectionId: string, kind: string, followMailReplacement = false) {
  const { invoke, onRemoteResourceChanged, subscribe, unsubscribe } = useDeviceLinkActions();
  const { connectionEpoch, status } = useDeviceLinkPeerConnection(deviceId);
  const { accountGeneration, user } = useAuth();
  const persistUserId = user?.id ?? '';
  const focused = useIsFocused();
  const subscriberId = useId();
  const [attempt, setAttempt] = useState(0);
  const [localError, setLocalError] = useState<{ binding: string; error: boolean }>();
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
    let missed = AppState.currentState !== 'active';
    const id = JSON.stringify([sessionId, callId]);
    const initialCached = peekPluginResourceCache(binding);
    let pollsPrStatus = initialCached?.pollsPrStatus ?? false;
    let currentBlocks: readonly RemoteResourceBlock[] | undefined = initialCached?.blocks;
    let resolvedId = initialCached ? JSON.stringify([sessionId, initialCached.callId]) : id;
    let activeInFlightPushes: Map<string, PrStatusResult> | undefined;
    const lastStatusReloadDigest = new Map<string, string>();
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
    const scheduleReloadForPrStatuses = (statuses: readonly PrStatusResult[]) => {
      let shouldReload = false;
      for (const nextStatus of statuses) {
        const prKey = prStatusKey(nextStatus);
        const digest = prStatusContentDigest(nextStatus);
        if (lastStatusReloadDigest.get(prKey) === digest) continue;
        lastStatusReloadDigest.set(prKey, digest);
        shouldReload = true;
      }
      if (!shouldReload) return;
      invalidatePluginResourceCache(deviceId, {
        collectionId,
        resourceRefs: [
          { collectionId, kind, id: resolvedId },
          ...(resolvedId !== id ? [{ collectionId, kind, id }] : []),
        ],
      });
      if (!timer) timer = setTimeout(() => { timer = undefined; void loadAndSchedule({ force: true }); }, 200);
    };
    const scheduleStatusRefresh = (delayMs = PLUGIN_RESOURCE_PR_REFRESH_MS) => {
      if (statusTimer) clearTimeout(statusTimer);
      statusTimer = pollsPrStatus && !disposed && AppState.currentState === 'active'
        ? setTimeout(() => { statusTimer = undefined; void loadAndSchedule({ force: true }); }, Math.max(0, delayMs))
        : undefined;
    };
    const load = async (force: boolean) => {
      if (AppState.currentState !== 'active') { missed = true; return; }
      const expected = ++generation;
      const inFlightPushes = new Map<string, PrStatusResult>();
      activeInFlightPushes = inFlightPushes;
      const valid = () => !disposed && current.current === binding && generation === expected && AppState.currentState === 'active';
      const handle = beginPluginResourceRead(meta, {
        force,
        connectionEpoch,
        isActive: valid,
        loader: async (isStillCurrent) => {
          const read = (next: string) => getRemoteResource(invoke, { deviceId, deviceName: deviceId }, { collectionId, kind, id: JSON.stringify([sessionId, next]) }, undefined, collectionId === 'plugin-results' ? ['plugin-card-actions', 'plugin-card-forms', 'plugin-card-rich', 'plugin-card-session-links', PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE, 'plugin-card-structured', PLUGIN_CARD_PENDING_PRIMITIVE] : []);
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
        if (activeInFlightPushes === inFlightPushes) activeInFlightPushes = undefined;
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
          currentBlocks = snapshot.blocks;
          setLocalError({ binding, error: snapshot.error });
          setUncached(
            peekPluginResourceCache(binding)
              ? undefined
              : { binding, clearEpoch: handle.clearEpoch, deviceEpoch: handle.deviceEpoch, snapshot },
          );
          if (collectionId === 'plugin-results' && kind === 'card') {
            const skipPrKeys = inFlightPushes.size > 0 ? new Set(inFlightPushes.keys()) : undefined;
            syncPluginCardPrStatuses(String(accountGeneration), deviceId, sessionId, snapshot.blocks, skipPrKeys);
            if (!snapshot.superseded) {
              const outdated: PrStatusResult[] = [];
              const seenOutdated = new Set<string>();
              for (const [prKey, pushed] of inFlightPushes) {
                if (cardNeedsReloadForPrStatus(snapshot.blocks, pushed, { ignoreObservedAt: true })) {
                  seenOutdated.add(prKey);
                  outdated.push(pushed);
                }
              }
              for (const tracked of collectOutdatedTrackedPrStatuses(String(accountGeneration), deviceId, snapshot.blocks)) {
                const prKey = prStatusKey(tracked);
                if (seenOutdated.has(prKey)) continue;
                seenOutdated.add(prKey);
                outdated.push(tracked);
              }
              if (outdated.length > 0) scheduleReloadForPrStatuses(outdated);
            }
          }
        }
      } catch (error) {
        if (activeInFlightPushes === inFlightPushes) activeInFlightPushes = undefined;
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
        if (unavailable && valid()) {
          pollsPrStatus = false;
          setUncached(undefined);
        }
        if (valid()) setLocalError({ binding, error: true });
      }
    };
    const loadAndSchedule = async (options: { force: boolean }) => {
      const before = generation;
      await load(options.force);
      if (generation === before + 1) scheduleStatusRefresh();
    };
    const offPush = onRemoteResourceChanged((source, payload) => {
      if (source !== deviceId || payload.collectionId !== collectionId) return;
      if (payload.resourceRefs?.length && !payload.resourceRefs.some((ref) => ref.kind === kind && (ref.id === id || ref.id === resolvedId))) return;
      invalidatePluginResourceCache(source, payload);
      if (AppState.currentState !== 'active') missed = true;
      if (!timer) timer = setTimeout(() => { timer = undefined; void loadAndSchedule({ force: false }); }, 200);
    });
    const offPrStatus = collectionId === 'plugin-results' && kind === 'card'
      ? subscribeDevicePrStatusChanges(String(accountGeneration), deviceId, (nextStatus) => {
          if (disposed) return;
          activeInFlightPushes?.set(prStatusKey(nextStatus), nextStatus);
          if (!cardNeedsReloadForPrStatus(currentBlocks, nextStatus, { ignoreObservedAt: true })) return;
          scheduleReloadForPrStatuses([nextStatus]);
        })
      : () => undefined;
    const offTopic = startFocusedTopicSubscription({ deviceId, owner: `${collectionId}:${id}:${subscriberId}`, topic: 'sessions', subscribe, unsubscribe });
    const listener = AppState.addEventListener('change', (next) => {
      if (next === 'active' && !missed) return;
      generation += 1;
      if (next !== 'active') {
        if (next !== 'inactive' || activeInFlightPushes) missed = true;
        return;
      }
      if (missed) void loadAndSchedule({ force: collectionId !== 'plugin-identities' });
      missed = false;
    });
    const ageMs = initialCached ? Math.max(0, Date.now() - initialCached.fetchedAt) : Infinity;
    const outdatedOnMount =
      collectionId === 'plugin-results' &&
      kind === 'card' &&
      initialCached !== undefined &&
      !initialCached.superseded
        ? collectOutdatedTrackedPrStatuses(String(accountGeneration), deviceId, initialCached.blocks)
        : [];
    const prStatusOutdated = outdatedOnMount.length > 0;
    const cacheFresh =
      !manualRetry &&
      !resumedFromOffline &&
      !followMailReplacement &&
      !prStatusOutdated &&
      initialCached !== undefined &&
      !initialCached.stale &&
      !initialCached.error &&
      initialCached.connectionEpoch === connectionEpoch &&
      (collectionId === 'plugin-identities' || initialCached.superseded || ageMs < PLUGIN_RESOURCE_PR_REFRESH_MS);
    if (cacheFresh) {
      if (pollsPrStatus) scheduleStatusRefresh(PLUGIN_RESOURCE_PR_REFRESH_MS - ageMs);
    } else {
      if (prStatusOutdated) {
        for (const nextStatus of outdatedOnMount) {
          lastStatusReloadDigest.set(prStatusKey(nextStatus), prStatusContentDigest(nextStatus));
        }
        invalidatePluginResourceCache(deviceId, {
          collectionId,
          resourceRefs: [
            { collectionId, kind, id: resolvedId },
            ...(resolvedId !== id ? [{ collectionId, kind, id }] : []),
          ],
        });
      }
      const force = manualRetry || resumedFromOffline || followMailReplacement || prStatusOutdated;
      void loadAndSchedule({ force });
    }
    return () => { disposed = true; generation += 1; offPush(); offPrStatus(); offTopic(); listener.remove(); if (timer) clearTimeout(timer); if (statusTimer) clearTimeout(statusTimer); };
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
  const offline = !deviceId || status !== 'online';
  return { callId: resolved?.callId, title: resolved?.title, blocks: resolved?.blocks, error, offline, retry };
}
