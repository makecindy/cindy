import { isMiniMaxPlanProvider } from '../../shared/minimaxPlanUsage';
import { isVercelGatewayProvider } from '../../shared/vercelGatewayUsage';
import { localDeviceControl, useLocalControlEpoch } from '../features/device-link/localDeviceControl';
import { isDeviceLinkRemotePushCurrent } from '../lib/remoteDataOwnerPushFence';
import { createOwnerScopedLruCache } from '../lib/ownerScopedCache';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '../contexts/dataOwnerGeneration';
import { isCopilotUsageProvider } from '../../shared/copilotUsage';
import { isCommandCodeProviderView } from '../../shared/commandCodeUsage';
import { isKimiCodingProviderView } from '../../shared/kimiCodingUsage';
import { isStepFunPlanProvider } from '../../shared/stepFunPlanUsage';
import { isOpenCodeGoProviderView } from '../../shared/opencodeGoUsage';
import { isSub2apiUsageRoute } from '../../shared/sub2apiUsage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { PROVIDER_GROUP_CHANGED_CHANNEL, isSharedTaskPeer } from '@cindy/device-link';

import {
  PROVIDER_ACCOUNT_USAGE_AGENTS,
  parseKimiAccountUsageResult,
  parseOpenCodeGoAccountUsageResult,
  type ProviderAccountUsageResult,
} from '../../shared/providerAccountUsage';
import {
  hasDeepSeekOfficialRouteView,
  isBailianPersonalProviderView,
  isQianfanPersonalProviderView,
  isBailianCodingProviderView,
  isMimoTokenPlanProviderView,
  isZhipuCodingPlanProviderView,
} from '../lib/providerAccountUsageView';
import { startVisibleInterval, useWindowShown } from './useWindowVisible';

export interface ProviderAccountUsageState {
  supported: boolean;
  result: ProviderAccountUsageResult | null;
  busy: boolean;
  refresh: () => void;
}

const REFRESH_INTERVAL_MS = 60_000;
const providerUsageCache = createOwnerScopedLruCache<string, ProviderAccountUsageResult>(256);

function observeRemoteUsageInvalidation(
  deviceId: string,
  owner: ReturnType<typeof getDataOwnerGeneration>,
  invalidate: () => void,
) {
  return window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
    if (push.deviceId === deviceId &&
        (push.channel === 'maker:provider:changed' || push.channel === PROVIDER_GROUP_CHANGED_CHANNEL) &&
        isDataOwnerGenerationCurrent(owner) && isDeviceLinkRemotePushCurrent(push, stamp)) invalidate();
  });
}

interface PendingOpenCodeRead {
  promise: Promise<ProviderAccountUsageResult>;
  observers: Set<object>;
  invalidated: boolean;
  invalidate: () => void;
}
let pendingOpenCodeOwner: ReturnType<typeof getDataOwnerGeneration> | undefined;
const pendingOpenCodeReads = new Map<string, PendingOpenCodeRead>();

function observePendingOpenCodeRead(
  owner: ReturnType<typeof getDataOwnerGeneration>,
  key: string,
  observer: object,
  read: () => Promise<ProviderAccountUsageResult>,
  subscribe: (invalidate: () => void) => (() => void) | undefined,
) {
  if (pendingOpenCodeOwner !== owner) {
    for (const pending of pendingOpenCodeReads.values()) pending.invalidate();
    pendingOpenCodeOwner = owner;
  }
  let pending = pendingOpenCodeReads.get(key);
  const resumed = !!pending && pending.observers.size === 0;
  if (!pending) {
    let unsubscribe: (() => void) | undefined;
    const release = () => { unsubscribe?.(); unsubscribe = undefined; };
    const entry: PendingOpenCodeRead = {
      observers: new Set(),
      invalidated: false,
      invalidate: () => {
        entry.invalidated = true;
        if (pendingOpenCodeReads.get(key) === entry) pendingOpenCodeReads.delete(key);
        release();
      },
      promise: Promise.resolve().then(read),
    };
    entry.promise = entry.promise.finally(() => {
      if (pendingOpenCodeReads.get(key) === entry) pendingOpenCodeReads.delete(key);
      release();
    });
    pendingOpenCodeReads.set(key, entry);
    unsubscribe = subscribe(entry.invalidate);
    pending = entry;
  }
  pending.observers.add(observer);
  return { pending, resumed };
}

const NO_FALLBACK_AGENTS: readonly AgentKind[] = [];

export function useProviderAccountUsage(
  provider: ProviderView | undefined,
  agent?: AgentKind,
  deviceId: string | null = null,
  options: { live?: boolean; active?: boolean; refreshEpoch?: number; credentialFallbackAgents?: readonly AgentKind[] } = {},
  reader?: (input: {
    providerId: string;
    forceRefresh: boolean;
  }) => Promise<ProviderAccountUsageResult>,
): ProviderAccountUsageState {
  const live = options.live === true;
  const active = options.active !== false;
  const refreshEpoch = live ? options.refreshEpoch : undefined;
  const fallbackAgents = options.credentialFallbackAgents ?? NO_FALLBACK_AGENTS;
  const owner = getDataOwnerGeneration();
  const [revision, setRevision] = useState(0);
  const kimi = isKimiCodingProviderView(provider, agent);
  const opencodeGo = isOpenCodeGoProviderView(provider, agent);
  const commandCode = isCommandCodeProviderView(provider, agent);
  const deepSeek = hasDeepSeekOfficialRouteView(provider);
  const qianfan = !deviceId && !reader && isQianfanPersonalProviderView(provider, agent);
  const bailianCoding = isBailianCodingProviderView(provider, agent);
  const sharedTaskGuest = !reader && isSharedTaskPeer(deviceId);
  const controlledRemote = !!deviceId && !reader && !sharedTaskGuest && !!window.electronAPI?.deviceLink;
  const controlEpoch = useLocalControlEpoch(controlledRemote ? deviceId : null);
  const controlKey = controlledRemote ? controlEpoch : undefined;
  const bailian = !deviceId && !reader && (isBailianPersonalProviderView(provider, agent) || bailianCoding);
  const structuredQuota = kimi || opencodeGo;
  const stepFun = !reader && !deviceId && isStepFunPlanProvider(provider, agent);
  const mimo = !reader && !deviceId && isMimoTokenPlanProviderView(provider, agent);
  const copilot = !reader && !deviceId && provider?.connected === true && isCopilotUsageProvider(provider, agent);
  const minimax = !reader && !deviceId && isMiniMaxPlanProvider(provider, agent);
  const vercel = !reader && !deviceId && isVercelGatewayProvider(provider, agent);
  const sub2api = provider?.auth?.method === 'apiKey' && (agent
    ? isSub2apiUsageRoute(provider.routing[agent])
    : PROVIDER_ACCOUNT_USAGE_AGENTS.some(runtime => isSub2apiUsageRoute(provider.routing[runtime])));
  const windowShown = useWindowShown(minimax);
  const observing = active && (!minimax || windowShown);
  const supported =
    !!provider && !provider.removed && !provider.suspended && (!structuredQuota || provider.connected) &&
    (!deviceId?.startsWith('share:')) &&
    (copilot || structuredQuota
      || (!deviceId && provider.auth?.method !== 'oauth' && (bailian || qianfan || stepFun || mimo || minimax || vercel || deepSeek || sub2api || isZhipuCodingPlanProviderView(provider) || (commandCode && provider.connected))));
  const queryIdentity = JSON.stringify([
    owner,
    deviceId,
    provider?.id,
    provider?.connected,
    agent,
    provider?.auth,
    (agent ? [agent, ...fallbackAgents.filter(runtime => runtime !== agent)] : PROVIDER_ACCOUNT_USAGE_AGENTS).map(
      (runtime) => [runtime, provider?.routing[runtime]],
    ),
  ]);
  const identity = JSON.stringify([queryIdentity, revision]);
  const reuseCached = supported && !sharedTaskGuest && !vercel;
  const currentQuery = useRef({ queryIdentity, supported, live, controlKey });
  currentQuery.current = { queryIdentity, supported, live, controlKey };
  const [state, setState] = useState<{
    identity: string;
    result: ProviderAccountUsageResult | null;
    busy: boolean;
  }>(() => ({
    identity,
    result: reuseCached ? providerUsageCache.get(queryIdentity, owner) ?? null : null,
    busy: false,
  }));
  const cachedForIdentity =
    reuseCached && revision === 0
      ? providerUsageCache.get(queryIdentity, owner) ?? null
      : null;
  const currentResult = state.identity === identity ? state.result : cachedForIdentity;
  const usageKind = currentResult?.status === 'ready' ? currentResult.snapshot.kind
    : currentResult?.status === 'unavailable' ? currentResult.usageKind : undefined;
  const watchDeepSeek = supported && !deviceId && !reader
    && (usageKind === undefined || usageKind === 'deepseek-balance')
    && (!agent || !provider?.routing[agent]?.disabled) && hasDeepSeekOfficialRouteView(provider, agent);
  const watchProviderChanges = copilot || minimax || vercel || sub2api || structuredQuota || stepFun || mimo || bailian || qianfan
    || (commandCode && !deviceId) || watchDeepSeek;
  const requestId = useRef(0);
  const lifecycle = useMemo(() => ({
    mounted: false,
    pending: 0,
    observed: false,
    liveRefreshes: new Set<object>(),
    recovery: null as object | null,
    sharedRead: null as PendingOpenCodeRead | null,
  }), [identity, supported, live, controlKey]);

  const load = useCallback(
    async (forceRefresh: boolean, scheduling?: { background?: boolean }): Promise<void> => {
      if (!supported || !provider?.id || !isDataOwnerGenerationCurrent(owner)) return;
      if (sharedTaskGuest) {
        setState((previous) =>
          previous.identity === identity && previous.result?.status === 'unavailable' && !previous.busy
            ? previous
            : { identity, result: { status: 'unavailable', error: 'unknown' }, busy: false });
        return;
      }
      const control = controlledRemote ? localDeviceControl() : null;
      const controlEpochAtRequest = control && deviceId ? control.epoch(deviceId) : null;
      if (control && controlEpochAtRequest === null) return;
      if (!forceRefresh && lifecycle.pending > 0 && (live || (deepSeek && scheduling?.background))) return;
      if (forceRefresh) lifecycle.liveRefreshes.clear();
      const id = ++requestId.current;
      lifecycle.pending++;
      let sharedRead: PendingOpenCodeRead | null = null;
      setState((previous) => ({
        identity,
        result: previous.identity === identity
          ? previous.result
          : (reuseCached && revision === 0 ? providerUsageCache.get(queryIdentity, owner) ?? null : null),
        busy: true,
      }));
      try {
        const input = {
          providerId: provider.id,
          forceRefresh: forceRefresh || live,
          ...(agent ? { agent } : {}),
        };
        const parseResult = opencodeGo ? parseOpenCodeGoAccountUsageResult : parseKimiAccountUsageResult;
        const channel = opencodeGo ? 'maker:usage:opencode-go' : 'maker:usage:kimi-coding';
        const read = async () => {
          if (control && deviceId && control.epoch(deviceId) !== controlEpochAtRequest)
            throw new Error('device control changed');
          return reader
            ? await reader({ providerId: input.providerId, forceRefresh: input.forceRefresh })
            : deviceId
              ? parseResult(await (scheduling
                  ? window.electronAPI.deviceLink.invoke(deviceId, channel, [input], scheduling)
                  : window.electronAPI.deviceLink.invoke(deviceId, channel, [input])))
              : await window.electronAPI.maker.fetchProviderAccountUsage(input);
        };
        let next: ProviderAccountUsageResult;
        if (live && opencodeGo && !forceRefresh) {
          const pendingReadKey = control && controlEpochAtRequest !== null
            ? JSON.stringify([queryIdentity, controlEpochAtRequest])
            : queryIdentity;
          const observed = observePendingOpenCodeRead(owner, pendingReadKey, lifecycle, read, invalidate => {
            if (deviceId) return observeRemoteUsageInvalidation(deviceId, owner, invalidate);
            return window.electronAPI?.maker?.onProvidersChanged?.(invalidate);
          });
          sharedRead = observed.pending;
          lifecycle.sharedRead = sharedRead;
          if (observed.resumed && lifecycle.recovery) lifecycle.liveRefreshes.add(lifecycle.recovery);
          next = await sharedRead.promise;
        } else {
          next = await read();
          if (!reader && !deviceId) {
            for (const fallback of fallbackAgents) {
              if (fallback === agent) continue;
              if (next.status !== 'unavailable' || next.error !== 'no-credentials'
                || id !== requestId.current || currentQuery.current.queryIdentity !== queryIdentity
                || !isDataOwnerGenerationCurrent(owner)) break;
              const fallbackInput = { ...input, agent: fallback };
              next = await window.electronAPI.maker.fetchProviderAccountUsage(fallbackInput);
            }
          }
        }
        const controlCurrent = !control || (deviceId !== null && control.epoch(deviceId) === controlEpochAtRequest);
        if (!sharedRead?.invalidated && controlCurrent && id === requestId.current && isDataOwnerGenerationCurrent(owner)) {
          if (next.status === 'ready' && !vercel) {
            providerUsageCache.set(queryIdentity, next, owner);
          } else if (next.status === 'unavailable' && (next.error === 'auth' || next.error === 'no-credentials')) {
            providerUsageCache.delete(queryIdentity, owner);
          }
          setState({ identity, result: next, busy: false });
        }
      } catch (error) {
        const controlCurrent = !control || (deviceId !== null && control.epoch(deviceId) === controlEpochAtRequest);
        const denied = control && deviceId ? control.denied(deviceId, controlEpochAtRequest, error) : false;
        if (!controlCurrent) {
          if (id === requestId.current && isDataOwnerGenerationCurrent(owner))
            setState(previous => previous.identity === identity && previous.busy ? { ...previous, busy: false } : previous);
          return;
        }
        if (denied) {
          if (id === requestId.current && isDataOwnerGenerationCurrent(owner))
            setState((previous) => ({
              identity,
              result:
                previous.identity === identity && previous.result?.status === 'ready'
                  ? previous.result
                  : previous.identity === identity && previous.result?.status === 'unavailable' && previous.result.usageKind
                    ? { status: 'unavailable', error: 'unknown', usageKind: previous.result.usageKind, dashboardUrl: previous.result.dashboardUrl }
                    : { status: 'unavailable', error: 'unknown' },
              busy: false,
            }));
          return;
        }
        if (!sharedRead?.invalidated && id === requestId.current && isDataOwnerGenerationCurrent(owner))
          setState((previous) => ({
            identity,
            result:
              previous.identity === identity && previous.result?.status === 'ready'
                ? { ...previous.result, stale: true, error: 'unknown' }
                : previous.identity === identity && previous.result?.status === 'unavailable' && previous.result.usageKind
                  ? { status: 'unavailable', error: 'unknown', usageKind: previous.result.usageKind, dashboardUrl: previous.result.dashboardUrl }
                  : { status: 'unavailable', error: 'unknown' },
            busy: false,
          }));
      } finally {
        lifecycle.pending--;
        if (live && lifecycle.pending === 0 && lifecycle.liveRefreshes.size > 0) {
          lifecycle.liveRefreshes.clear();
          if (lifecycle.mounted && isDataOwnerGenerationCurrent(owner)) void load(false);
        }
      }
    },
    [provider?.id, agent, identity, queryIdentity, revision, supported, deviceId, owner, opencodeGo, deepSeek, vercel, reuseCached, live, lifecycle, reader, fallbackAgents, sharedTaskGuest, controlledRemote],
  );

  useEffect(() => {
    setState(previous => previous.busy ? { ...previous, busy: false } : previous);
  }, [controlKey]);

  useEffect(() => {
    lifecycle.mounted = true;
    return () => {
      lifecycle.mounted = false;
      lifecycle.liveRefreshes.clear();
      const shared = lifecycle.sharedRead;
      if (shared?.observers.size === 1 && (currentQuery.current.queryIdentity !== queryIdentity ||
        currentQuery.current.controlKey !== controlKey ||
        !currentQuery.current.supported || !currentQuery.current.live)) shared.invalidate();
      shared?.observers.delete(lifecycle);
      requestId.current += 1;
    };
  }, [lifecycle, queryIdentity, controlKey]);

  useEffect(() => {
    if (!vercel) return;
    return () => setRevision(value => value + 1);
  }, [vercel]);

  useEffect(() => {
    if (!watchProviderChanges || sharedTaskGuest) return;
    const changed = () => {
      if (controlledRemote && deviceId && localDeviceControl().epoch(deviceId) === null) return;
      providerUsageCache.delete(queryIdentity, owner);
      lifecycle.liveRefreshes.clear();
      requestId.current += 1;
      setRevision(value => value + 1);
    };
    if (deviceId) return observeRemoteUsageInvalidation(deviceId, owner, changed);
    const stop = window.electronAPI?.maker?.onProvidersChanged?.(changed);
    const stopBailian = bailian ? window.electronAPI?.maker?.onBailianQuotaChanged?.(event => {
      if (!event?.providerId || event.providerId === provider?.id || bailianCoding) changed();
    }) : undefined;
    const stopQianfan = qianfan ? window.electronAPI?.maker?.onQianfanQuotaChanged?.(changed) : undefined;
    return () => { stop?.(); stopBailian?.(); stopQianfan?.(); };
  }, [watchProviderChanges, sharedTaskGuest, deviceId, lifecycle, owner, queryIdentity, bailian, qianfan, provider?.id, bailianCoding, controlledRemote]);

  useEffect(() => {
    if (!supported || !observing) return;
    if (sharedTaskGuest) {
      void load(false);
      return;
    }
    if (controlledRemote && controlEpoch === null) return;
    const recovery = {};
    lifecycle.recovery = recovery;
    if (live && lifecycle.observed && lifecycle.pending > 0) lifecycle.liveRefreshes.add(recovery);
    lifecycle.observed = true;
    let initialLoaded = false;
    const stopPolling = startVisibleInterval(
      () => {
        if (!initialLoaded) {
          initialLoaded = true;
          void load(false);
        } else {
          void load(false, { background: true });
        }
      },
      live ? 15_000 : REFRESH_INTERVAL_MS,
      { immediate: true },
    );
    return () => {
      stopPolling();
      lifecycle.liveRefreshes.delete(recovery);
      if (lifecycle.recovery === recovery) lifecycle.recovery = null;
      if (!live) requestId.current += 1;
    };
  }, [supported, provider?.id, load, live, observing, refreshEpoch, lifecycle, sharedTaskGuest, controlledRemote, controlEpoch]);

  return {
    supported: supported && active,
    result: supported && active ? currentResult : null,
    busy: supported && active && state.identity === identity && state.busy,
    refresh: () => { if (active) void load(true); },
  };
}
