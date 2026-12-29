import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import {
  MODEL_FAVORITES_GET,
  MODEL_FAVORITES_APPLY,
  parseModelFavorites,
  type RemoteModelFavorite,
  type ModelFavoriteMutation,
} from "@cindy/device-link";
import { withTransientRemoteRetry } from "@cindy/maker-shared/device-link-contract";
import { subscribeRemoteFavoritesChanged } from "@/device-link/DeviceLinkContext";
import { useDeviceLinkPeerRecovery } from "@/device-link/deviceLinkStateStore";
import { useDeviceLinkActions } from "@/device-link/useDeviceLinkActions";
import { startFocusedTopicSubscription } from "@/device-link/focusedTopicSubscription";
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from "@/device-link/selfHostedRelayRouting";
import { useUnresponsiveDevices } from "@/device-link/unresponsiveDevicesStore";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from "@/auth/authOwnerGeneration";
import {
  coldStartRelayKey,
  getColdStartRevision,
  getColdStartScope,
  getColdStartValue,
  putColdStartValue,
  subscribeColdStart,
} from "./mobileColdStartCache";
import type { MobileModelFavorite } from "./unifiedMobileModels";

const lastFavorites = new Map<string, RemoteModelFavorite[]>();
const EMPTY_REMOTE_FAVORITES: RemoteModelFavorite[] = [];
export function clearRemoteMobileFavoritesCache(): void {
  lastFavorites.clear();
}
subscribeMobileAuthOwner(clearRemoteMobileFavoritesCache);
subscribeSelfHostedRelayRoute(clearRemoteMobileFavoritesCache);
export function __resetRemoteMobileFavoritesCacheForTest(): void {
  clearRemoteMobileFavoritesCache();
}
const getAuthOwnerGeneration = () => getMobileAuthOwner().generation;
function canUseColdStartFavorites(): boolean {
  const scope = getColdStartScope();
  if (!scope) return false;
  const owner = getMobileAuthOwner();
  if (owner.switching) return false;
  if (!owner.accountKey || scope.accountKey !== owner.accountKey) return false;
  return scope.relayKey === coldStartRelayKey(getActiveSelfHostedRelay());
}

export function mobileFavorite(item: RemoteModelFavorite): MobileModelFavorite {
  return {
    ...item,
    agent: item.agent === "cc" ? "claude-code" : item.agent,
    effort: item.effort ?? "",
    fast: item.fast ?? false,
  };
}
export function mobileFavoriteMutation(
  before: RemoteModelFavorite[],
  after: MobileModelFavorite[],
): ModelFavoriteMutation | null {
  const old = before.map(mobileFavorite);
  const changed = after.filter((item) => {
    const prior = old.find((value) => value.uid === item.uid);
    return (
      !prior ||
      item.providerId !== prior.providerId ||
      item.modelId !== prior.modelId ||
      item.agent !== prior.agent ||
      item.effort !== prior.effort ||
      item.fast !== prior.fast
    );
  });
  const removed = before.filter(
    (item) => !after.some((value) => value.uid === item.uid),
  );
  if (!changed.length && !removed.length) return null;
  if (changed.length + removed.length !== 1)
    throw new Error("Only one favorite may change at a time");
  if (removed.length) return { kind: "remove", expected: removed[0]! };
  const next = changed[0]!;
  const item = {
    providerId: next.providerId,
    modelId: next.modelId,
    agent: next.agent === "claude-code" ? ("cc" as const) : next.agent,
    ...(next.effort ? { effort: next.effort } : {}),
    ...(next.fast === "ultrafast"
      ? { fast: "ultrafast" as const }
      : next.fast
        ? { fast: true as const }
        : {}),
  };
  const expected = before.find((value) => value.uid === next.uid);
  return expected ? { kind: "update", expected, item } : { kind: "add", item };
}
function parseScopeIdentity(scope: string): { accountId: string; deviceId: string } {
  try {
    const parsed = JSON.parse(scope);
    if (!Array.isArray(parsed)) return { accountId: "", deviceId: "" };
    return {
      accountId: typeof parsed[0] === "string" ? parsed[0] : "",
      deviceId: typeof parsed[1] === "string" ? parsed[1] : "",
    };
  } catch {
    return { accountId: "", deviceId: "" };
  }
}

export function useRemoteMobileFavorites(scope: string, visible: boolean) {
  const { accountId, deviceId } = parseScopeIdentity(scope);
  const { invoke, openLink, subscribe, unsubscribe } = useDeviceLinkActions();
  const { connectionEpoch, status, recovering } = useDeviceLinkPeerRecovery(deviceId || undefined);
  const unresponsiveDevices = useUnresponsiveDevices();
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
  useSyncExternalStore(subscribeColdStart, getColdStartRevision, getColdStartRevision);
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const cacheKey = JSON.stringify([accountId, ownerGeneration, relayKey, relayGeneration, deviceId]);
  const unavailable = !!deviceId && (unresponsiveDevices.has(deviceId) || recovering);
  const binding = JSON.stringify([scope, ownerGeneration, relayKey, relayGeneration, connectionEpoch, status, visible]);
  const current = useRef(binding);
  current.current = binding;
  const seq = useRef(0);
  const [state, setState] = useState<{
    binding: string;
    items: RemoteModelFavorite[];
  } | null>(null);
  const [errorState, setErrorState] = useState<{
    binding: string;
    error: unknown;
  } | null>(null);
  const mounted = useRef(true);
  const appliedSeq = useRef(0);
  const writeEpoch = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const valid = () => mounted.current && current.current === binding;
  const refresh = async (options?: { throwOnError?: boolean }) => {
    if (!deviceId || !visible || status !== "online" || unavailable) return;
    const request = ++seq.current;
    const owner = getMobileAuthOwner();
    const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
    try {
      const items = parseModelFavorites(
        await withTransientRemoteRetry(async () => {
          if (openLink) await openLink(deviceId);
          return invoke(deviceId, MODEL_FAVORITES_GET, []);
        }, {
          maxAttempts: 3,
          shouldRetry: () => valid() && seq.current === request,
        }),
      );
      if (
        valid()
        && seq.current === request
        && isMobileAuthOwnerCurrent(owner)
        && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration
      ) {
        appliedSeq.current = request;
        lastFavorites.set(cacheKey, items);
        if (canUseColdStartFavorites()) {
          putColdStartValue("favorites", deviceId, items);
        }
        setState({ binding, items });
        setErrorState(null);
      }
    } catch (error) {
      if (
        valid()
        && seq.current === request
        && isMobileAuthOwnerCurrent(owner)
        && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration
      ) {
        setErrorState({ binding, error });
      }
      if (options?.throwOnError) throw error;
    }
  };
  useEffect(() => {
    if (!deviceId || !visible || status !== "online" || unavailable) return;
    void refresh();
    const off = subscribeRemoteFavoritesChanged((source) => {
      if (source === deviceId) void refresh();
    });
    const stop = startFocusedTopicSubscription({
      deviceId,
      owner: "model-favorites",
      topic: "sessions",
      subscribe,
      unsubscribe,
    });
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh();
    });
    return () => {
      off();
      stop();
      app.remove();
      appliedSeq.current = ++seq.current;
      ++writeEpoch.current;
    };
  }, [binding, deviceId, invoke, subscribe, unsubscribe, unavailable]);
  const cached = deviceId ? lastFavorites.get(cacheKey) : undefined;
  const diskCached = cached === undefined && deviceId && canUseColdStartFavorites()
    ? (getColdStartValue("favorites", deviceId, { allowRetainedDisplay: true }) ?? undefined)
    : undefined;
  const loaded = state?.binding === binding || cached !== undefined;
  const items = state?.binding === binding ? state.items : (cached ?? diskCached ?? EMPTY_REMOTE_FAVORITES);
  const mappedItems = useMemo(() => items.map(mobileFavorite), [items]);
  const error = errorState?.binding === binding ? errorState.error : null;
  return {
    ready: !!deviceId && loaded && status === "online" && !unavailable,
    items: mappedItems,
    error,
    save: async (next: MobileModelFavorite[]) => {
      const mutation = mobileFavoriteMutation(items, next);
      if (!mutation) return;
      if (!deviceId || !valid() || !loaded || status !== "online")
        throw new Error("Favorites not ready");
      const saveSeq = ++seq.current;
      appliedSeq.current = saveSeq;
      const saveEpoch = ++writeEpoch.current;
      const owner = getMobileAuthOwner();
      const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
      try {
        const applied = await invoke(deviceId, MODEL_FAVORITES_APPLY, [mutation]);
        if (
          !valid()
          || !isMobileAuthOwnerCurrent(owner)
          || getSelfHostedRelayRouteGeneration() !== capturedRelayGeneration
        ) throw new Error("Device changed");
        let parsed: RemoteModelFavorite[] | null = null;
        try {
          parsed = parseModelFavorites(applied);
        } catch {
          parsed = null;
        }
        if (writeEpoch.current !== saveEpoch) return;
        if (parsed === null) { await refresh({ throwOnError: true }); return; }
        if (appliedSeq.current === saveSeq) {
          lastFavorites.set(cacheKey, parsed);
          if (canUseColdStartFavorites()) {
            putColdStartValue("favorites", deviceId, parsed);
          }
          setState({ binding, items: parsed });
          setErrorState(null);
        }
        void refresh({ throwOnError: false }).catch(() => undefined);
      } catch (error) {
        if (
          valid()
          && writeEpoch.current === saveEpoch
          && isMobileAuthOwnerCurrent(owner)
          && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration
        ) {
          setErrorState({ binding, error });
          void refresh();
        }
        throw error;
      }
    },
  };
}
