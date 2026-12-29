import { subscribeColdStart } from '@/session/mobileColdStartCache';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import type { ProviderPickerModel } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';

import { connectionRecoverySyncRetryDelayMs, formatRemoteError, isAutoRecoveringRemoteError } from './remoteStatus';
import { useDeviceLinkPeerRecovery } from './deviceLinkStateStore';
import {
  fetchDeviceProviders,
  needsRetainedProviderModel,
  taskProviderCatalog,
  readRetainedProviderModel,
  retainedProviderModelKey,
  fetchDeviceProvidersFresh,
  getCachedDeviceProviders,
  getDeviceFetchEpoch,
  getDeviceProvidersGen,
  markDeviceFetchEpoch,
  isDeviceProvidersUnsupportedError,
  isDeviceProvidersVisibilityNotReadyError,
  isRemoteProviderAutoRefreshEligibleDevice,
  requestRemoteProviderModelsAutoRefresh,
  subscribeDeviceProviders,
  subscribeDeviceProvidersGen,
  subscribeDeviceProvidersError,
  type DeviceProvidersPayload,
  type RetainedProviderCatalog,
} from './deviceProvidersCache';
import type { MobileMakerTransport } from './mobileMakerTransport';
import { useMobileMakerTransport } from './useMobileMakerTransport';

const MAX_PROVIDER_RECOVERY_ATTEMPTS = 8;

export { evictDeviceProviders } from './deviceProvidersCache';

export interface UseDeviceProvidersResult {
  providers: ProviderView[];
  mobileBoundByok?: DeviceProvidersPayload['mobileBoundByok'];
  retainedCatalog?: RetainedProviderCatalog;
  pendingCatalog?: RetainedProviderCatalog;
  modelVisibilityOverrides?: Record<string, boolean>;
  loading: boolean;
  error: string | null;
  unsupported: boolean;
  ready: boolean;
}

const EMPTY_PAYLOAD: DeviceProvidersPayload = { providers: [] };
const MAX_RETAINED_MODEL_RETRIES = 2;

function canRecoverProviderRead(error: unknown): boolean {
  return isAutoRecoveringRemoteError(error)
    || isDeviceProvidersVisibilityNotReadyError(error);
}

export function useDeviceProviders(
  rawDeviceId?: string,
  pickerOpen = false,
  retainedModel?: ProviderPickerModel,
  pendingModel?: ProviderPickerModel,
  enabled = true,
): UseDeviceProvidersResult {
  const deviceId = enabled ? rawDeviceId : undefined;
  const displayDeviceId = deviceId ?? rawDeviceId;
  const maker = useMobileMakerTransport(deviceId ?? '');
  const { connectionEpoch, status, recovering } = useDeviceLinkPeerRecovery(deviceId);
  const canRereadOnEviction = useRef(true);
  canRereadOnEviction.current = status === 'online' && !recovering;
  const [payloadState, setPayloadState] = useState<{
    deviceId: string | undefined;
    payload: DeviceProvidersPayload;
  }>(() => ({
    deviceId: displayDeviceId,
    payload: displayDeviceId ? getCachedDeviceProviders(displayDeviceId, { allowRetainedDisplay: true }) ?? EMPTY_PAYLOAD : EMPTY_PAYLOAD,
  }));
  const setPayload = (next: DeviceProvidersPayload) => setPayloadState({ deviceId, payload: next });
  const payload = payloadState.deviceId === displayDeviceId
    ? payloadState.payload
    : (displayDeviceId ? getCachedDeviceProviders(displayDeviceId, { allowRetainedDisplay: true }) ?? EMPTY_PAYLOAD : EMPTY_PAYLOAD);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorDeviceId, setErrorDeviceId] = useState<string | null>(null);
  const [staleDeviceId, setStaleDeviceId] = useState<string | null>(null);
  const [freshInvalidatedDeviceId, setFreshInvalidatedDeviceId] = useState<string | null>(null);
  const [catalogGeneration, setCatalogGeneration] = useState(() => deviceId ? getDeviceProvidersGen(deviceId) : 0);
  const [readyFor, setReadyFor] = useState<string | null>(() => {
    if (!deviceId) return null;
    if (!getCachedDeviceProviders(deviceId)) return null;
    const cachedAtEpoch = getDeviceFetchEpoch(deviceId);
    if (cachedAtEpoch !== undefined && cachedAtEpoch !== connectionEpoch) return null;
    return deviceId;
  });
  const [readyGen, setReadyGen] = useState<number>(() =>
    deviceId ? getDeviceProvidersGen(deviceId) : 0,
  );

  useEffect(() => {
    setCatalogGeneration(deviceId ? getDeviceProvidersGen(deviceId) : 0);
    if (!deviceId) {
      if (!rawDeviceId) {
        setPayload(EMPTY_PAYLOAD);
        setReadyFor(null);
      } else {
        const retained = getCachedDeviceProviders(rawDeviceId, { allowRetainedDisplay: true });
        setPayloadState({ deviceId: rawDeviceId, payload: retained ?? EMPTY_PAYLOAD });
      }
      setError(null);
      setStaleDeviceId(null);
      setFreshInvalidatedDeviceId(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const stopDisk = subscribeColdStart(() => {
      if (!cancelled && !getCachedDeviceProviders(deviceId)) {
        setPayload(getCachedDeviceProviders(deviceId, { allowRetainedDisplay: true }) ?? EMPTY_PAYLOAD);
      }
    });
    const unsubscribeError = subscribeDeviceProvidersError(deviceId, (error) => {
      if (cancelled) return;
      if (!canRecoverProviderRead(error) || isDeviceProvidersVisibilityNotReadyError(error)) {
        setPayload(EMPTY_PAYLOAD);
      }
      setReadyFor(null);
      setLoading(false);
      setStaleDeviceId(null);
      setFreshInvalidatedDeviceId(null);
      setError(formatRemoteError(error));
      setErrorDeviceId(deviceId);
    });
    const unsubscribe = subscribeDeviceProviders(deviceId, (next) => {
      if (cancelled) return;
      setPayload(next);
      setError(null);
      setStaleDeviceId(null);
      setFreshInvalidatedDeviceId(null);
      setLoading(false);
      setReadyFor(deviceId);
      setReadyGen(getDeviceProvidersGen(deviceId));
      markDeviceFetchEpoch(deviceId, connectionEpoch);
    });
    const unsubscribeGen = subscribeDeviceProvidersGen(deviceId, (reason) => {
      if (cancelled) return;
      setCatalogGeneration(getDeviceProvidersGen(deviceId));
      setReadyFor(null);
      if (reason === 'fresh-invalidate') {
        setStaleDeviceId(null);
        setFreshInvalidatedDeviceId(deviceId);
        setLoading(false);
        return;
      }
      setFreshInvalidatedDeviceId(null);
      if (reason === 'stale') {
        setStaleDeviceId(deviceId);
        setLoading(false);
        setError(null);
        return;
      }
      if (reason === 'clear') {
        setStaleDeviceId(null);
        setPayload(EMPTY_PAYLOAD);
        setError(null);
        setLoading(false);
        return;
      }
      setStaleDeviceId(null);
      setPayload(EMPTY_PAYLOAD);
      setError(null);
      setLoading(canRereadOnEviction.current);
      if (!canRereadOnEviction.current) return;
      const refreshGen = getDeviceProvidersGen(deviceId);
      const isCurrentRefresh = () => !cancelled && getDeviceProvidersGen(deviceId) === refreshGen;
      void fetchDeviceProviders(deviceId, () => maker.listProviders())
        .catch(() => undefined)
        .finally(() => {
          if (isCurrentRefresh()) setLoading(false);
        });
    });
    const cached = getCachedDeviceProviders(deviceId);
    const prevEpoch = getDeviceFetchEpoch(deviceId);
    const reconnected = prevEpoch !== undefined && prevEpoch !== connectionEpoch;
    if (cached && !reconnected) {
      setPayload(cached);
      setError(null);
      setStaleDeviceId(null);
      setFreshInvalidatedDeviceId(null);
      setLoading(false);
      setReadyFor(deviceId);
      setReadyGen(getDeviceProvidersGen(deviceId));
      markDeviceFetchEpoch(deviceId, connectionEpoch);
      return () => {
        cancelled = true;
        unsubscribe();
        unsubscribeGen();
        unsubscribeError();
        stopDisk();
      };
    }
    if (cached && reconnected) {
      setPayload(cached);
      setStaleDeviceId(null);
      setLoading(false);
      setReadyFor(null);
      const requestGen = getDeviceProvidersGen(deviceId);
      fetchDeviceProvidersFresh(deviceId, () => maker.listProviders())
        .catch(() => undefined)
        .finally(() => {
          if (!cancelled && getDeviceProvidersGen(deviceId) === requestGen) setLoading(false);
        });
      return () => {
        cancelled = true;
        unsubscribe();
        unsubscribeGen();
        unsubscribeError();
        stopDisk();
      };
    }
    const retained = getCachedDeviceProviders(deviceId, { allowRetainedDisplay: true });
    setPayload(retained ?? EMPTY_PAYLOAD);
    setLoading(true);
    setError(null);
    setStaleDeviceId(null);
    setReadyFor(null);
    const requestGen = getDeviceProvidersGen(deviceId);
    fetchDeviceProviders(deviceId, () => maker.listProviders())
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled && getDeviceProvidersGen(deviceId) === requestGen) setLoading(false);
      });
    return () => {
      cancelled = true;
      unsubscribe();
      unsubscribeGen();
      unsubscribeError();
      stopDisk();
    };
  }, [connectionEpoch, deviceId, maker, rawDeviceId]);

  const needsRecovery = errorDeviceId === deviceId && error !== null && canRecoverProviderRead(error);
  useEffect(() => {
    if (!deviceId || !needsRecovery || status !== 'online' || recovering) return;
    let cancelled = false;
    let inFlight = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = getDeviceProvidersGen(deviceId);
    const current = () => !cancelled && generation === getDeviceProvidersGen(deviceId);
    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (!current() || inFlight || AppState.currentState !== 'active') return;
      timer = setTimeout(() => { void retry(); }, delay);
    };
    const retry = async () => {
      if (!current() || inFlight || AppState.currentState !== 'active') return;
      inFlight = true;
      const request = fetchDeviceProvidersFresh(deviceId, () => maker.listProviders());
      generation = getDeviceProvidersGen(deviceId);
      try {
        await request;
      } catch (failure) {
        inFlight = false;
        if (canRecoverProviderRead(failure) && attempt < MAX_PROVIDER_RECOVERY_ATTEMPTS) {
          schedule(connectionRecoverySyncRetryDelayMs(attempt++));
        }
      } finally {
        inFlight = false;
      }
    };
    const subscription = AppState.addEventListener('change', (next) => {
      clearTimeout(timer);
      if (next === 'active') { attempt = 0; schedule(0); }
    });
    schedule(pickerOpen ? 0 : connectionRecoverySyncRetryDelayMs(attempt++));
    return () => {
      cancelled = true;
      clearTimeout(timer);
      subscription.remove();
    };
  }, [catalogGeneration, connectionEpoch, deviceId, needsRecovery, maker, pickerOpen, recovering, status]);

  useEffect(() => {
    if (!deviceId || staleDeviceId !== deviceId || !pickerOpen || status !== 'online' || recovering) return;
    let cancelled = false;
    const requestGen = getDeviceProvidersGen(deviceId);
    setLoading(true);
    void fetchDeviceProviders(deviceId, () => maker.listProviders())
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled && getDeviceProvidersGen(deviceId) === requestGen) setLoading(false);
      });
    return () => {
      cancelled = true;
      if (getDeviceProvidersGen(deviceId) === requestGen) setLoading(false);
    };
  }, [catalogGeneration, deviceId, maker, pickerOpen, recovering, staleDeviceId, status]);

  useEffect(() => {
    if (
      !isRemoteProviderAutoRefreshEligibleDevice(deviceId) ||
      !pickerOpen ||
      status !== 'online' ||
      recovering ||
      !maker.requestProviderModelsAutoRefresh
    ) {
      return;
    }
    void requestRemoteProviderModelsAutoRefresh(
      deviceId,
      connectionEpoch,
      () => maker.requestProviderModelsAutoRefresh!(),
    );
  }, [connectionEpoch, deviceId, maker, pickerOpen, recovering, status]);

  const epochMatches = deviceId !== undefined && (() => {
    const epoch = getDeviceFetchEpoch(deviceId);
    return epoch === undefined || epoch === connectionEpoch;
  })();
  const liveCachedReady = deviceId !== undefined
    && epochMatches
    && getCachedDeviceProviders(deviceId) !== undefined
    && !(errorDeviceId === deviceId && error !== null)
    && staleDeviceId !== deviceId
    && freshInvalidatedDeviceId !== deviceId;
  const ready = deviceId !== undefined && (
    (readyFor === deviceId && readyGen === getDeviceProvidersGen(deviceId) && epochMatches)
    || liveCachedReady
  );
  const retained = useRetainedProviderModel(deviceId, maker, ready ? payload : undefined, retainedModel, pickerOpen);
  const pending = useRetainedProviderModel(deviceId, maker, ready ? payload : undefined, pendingModel, pickerOpen);
  const display = useMemo(() => taskProviderCatalog(payload, retained.catalog, pending.catalog),
    [payload, retained.catalog, pending.catalog]);
  return {
    providers: display.providers,
    mobileBoundByok: ready && getDeviceFetchEpoch(deviceId) === connectionEpoch && status === 'online' && !recovering
      ? display.mobileBoundByok : undefined,
    modelVisibilityOverrides: display.modelVisibilityOverrides,
    retainedCatalog: retained.catalog,
    pendingCatalog: pending.catalog,
    loading: loading || retained.loading || pending.loading,
    error: (errorDeviceId === deviceId ? error : null) ?? retained.error ?? pending.error,
    unsupported: errorDeviceId === deviceId && isDeviceProvidersUnsupportedError(error),
    ready: ready && !retained.loading && !retained.error && !pending.loading && !pending.error,
  };
}

export function useRetainedProviderModel(
  deviceId: string | undefined, maker: MobileMakerTransport, base: DeviceProvidersPayload | undefined,
  route: ProviderPickerModel | undefined, pickerOpen = false,
  projectProviders?: (providers: readonly ProviderView[]) => ProviderView[],
) {
  const { status, recovering } = useDeviceLinkPeerRecovery(deviceId);
  const peerReady = !!deviceId && status === 'online' && !recovering;
  const agent = route?.agent;
  const modelId = route?.modelId;
  const providerId = route?.providerId;
  const needed = useMemo(() => !!base && !!agent && !!modelId && providerId !== undefined
    && needsRetainedProviderModel(base, { agent, modelId, providerId }, projectProviders), [base, agent, modelId, providerId, projectProviders]);
  const [result, setResult] = useState<RetainedProviderCatalog | {
    base: DeviceProvidersPayload; key: string; error: string; failedPickerOpen: boolean;
  }>();
  const key = route ? retainedProviderModelKey(route) : '';
  const current = needed && result?.base === base && result?.key === key ? result : undefined;
  const catalog = current && 'payload' in current ? current : undefined;
  const failure = current && 'error' in current ? current : undefined;
  const settled = !!catalog || (failure?.failedPickerOpen === pickerOpen && !canRecoverProviderRead(failure.error));
  useEffect(() => {
    if (!needed || !base || !agent || !modelId || providerId === undefined || !peerReady || settled) return;
    let cancelled = false;
    let retries = 0;
    let retryDelay: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const applyReply = (reply: DeviceProvidersPayload) => {
      if (cancelled) return;
      const kept = reply.providers.filter(p => p.suspended && base.deferredProviderIds?.includes(p.id)
        && (providerId === null || p.id === providerId)).flatMap(p => {
          const model = p.models[agent]?.find(m => m.id === modelId);
          return model ? [{ ...p, models: { [agent]: [model] } }] : [];
        });
      const visibility: Record<string, boolean> = {};
      for (const id of base.deferredProviderIds ?? []) {
        if (providerId !== null && id !== providerId) continue;
        const key = `${agent}:${id}:${modelId}`;
        const visible = reply.modelVisibilityOverrides?.[key];
        if (visible !== undefined) visibility[key] = visible;
      }
      setResult({ base, key, payload: { providers: kept, modelVisibilityOverrides: visibility } });
    };
    const scheduleRetry = (state = AppState.currentState) => {
      clearTimeout(timer);
      if (state === 'active' && retryDelay !== undefined) timer = setTimeout(read, retryDelay);
    };
    const read = () => {
      retryDelay = undefined;
      void readRetainedProviderModel(base, key, () => maker.listProviders({ agent, modelId, providerId }))
        .then(applyReply).catch(reason => {
          if (cancelled) return;
          if (canRecoverProviderRead(reason) && retries < MAX_RETAINED_MODEL_RETRIES) {
            retryDelay = connectionRecoverySyncRetryDelayMs(retries++);
            scheduleRetry();
            return;
          }
          setResult({ base, key, error: formatRemoteError(reason), failedPickerOpen: pickerOpen });
        });
    };
    const subscription = AppState.addEventListener('change', scheduleRetry);
    if (AppState.currentState === 'active') read();
    else retryDelay = 0;
    return () => {
      cancelled = true;
      clearTimeout(timer);
      subscription.remove();
    };
  }, [agent, base, key, maker, modelId, needed, peerReady, pickerOpen, providerId, settled]);
  return { catalog, loading: needed && !current, error: failure?.error ?? null };
}
