import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { useDeviceLinkReconnectEpoch } from '@/features/device-link/useDeviceLinkReconnectEpoch';
import { extractIpcError } from '@/utils/ipcError';
import type { AgentCapabilities, AgentKind } from '@/hooks/useAgentCapabilities';
import type { ProviderView } from '@cindy/model-providers';
import {
  applyPendingRemoteDraftPermission,
  getCachedRemoteSelectedAgentKind,
  getRemoteDraftDefaults,
  getRemoteDraftEngineConfirmation,
  isUnpublishedRemoteDraftDefaults,
  reconcileRemoteDraftPermissionBatch,
  rememberRemoteDraftDefaults,
  subscribeRemoteDraftPermissionRollback,
} from './remoteDraftDefaultsCache';
import { isRemoteDraftEngineManuallySelected } from './remoteDraftEngineFollow';
import { resolveDeviceLinkDraftDefaults, shouldReseedDeviceLinkDraftDefaults, type RemoteDraftDefaults, type DeviceLinkDraftSelection } from './deviceLinkDraftDefaults';
import { isCloudDeviceId, isSharedTaskPeer } from '@cindy/device-link';

export function useRemoteDraftDefaults({
  isDeviceLinkDraft, effectiveDeviceLinkDeviceId, capabilityAgentKind, wtPreferenceTransactionRef, dataOwnerId, dataOwnerGeneration
}: {
  isDeviceLinkDraft: boolean;
  effectiveDeviceLinkDeviceId: string | undefined;
  capabilityAgentKind: AgentKind;
  wtPreferenceTransactionRef: MutableRefObject<Parameters<typeof rememberRemoteDraftDefaults>[3]>;
  dataOwnerId: string | null;
  dataOwnerGeneration: number;
}) {
  const cachedInitialForActiveEngine = (deviceId: string | undefined): RemoteDraftDefaults | null | undefined => {
    if (!isDeviceLinkDraft || !deviceId) return undefined;
    const cached = getRemoteDraftDefaults(deviceId, capabilityAgentKind);
    if (cached === undefined) return undefined;
    const cachedSelectedEngine = getCachedRemoteSelectedAgentKind(deviceId);
    if (
      cachedSelectedEngine &&
      cachedSelectedEngine !== capabilityAgentKind &&
      !isRemoteDraftEngineManuallySelected(dataOwnerId, deviceId)
    ) {
      return undefined;
    }
    return cached;
  };
  const [remoteDraftState, setRemoteDraftState] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error';
    value: RemoteDraftDefaults | null;
    error?: string;
  }>(() => {
    const cached = cachedInitialForActiveEngine(effectiveDeviceLinkDeviceId);
    return cached !== undefined
      ? { status: 'ready', value: cached }
      : { status: 'idle', value: null };
  });
  type EngineConfirmation = ReturnType<typeof getRemoteDraftEngineConfirmation>;
  const confirmedEngineRef = useRef<EngineConfirmation | null>(null);
  const [confirmedEngine, setConfirmedEngine] = useState<EngineConfirmation | null>(null);
  const [remoteDraftRetryEpoch, setRemoteDraftRetryEpoch] = useState(0);
  const [dlSel, setDlSel] = useState<DeviceLinkDraftSelection | null>(null);
  const dlSeedKeyRef = useRef<string | null>(null);
  const dlSeedCapabilitiesRef = useRef<AgentCapabilities | null>(null);
  const dlSeedDefaultsRef = useRef<RemoteDraftDefaults | null>(null);
  const dlRuntimeTouchedRef = useRef(false);
  const dlExplicitChoiceRef = useRef(false);
  const skipDefaultsRefetchRef = useRef(false);
  const remoteDraftIdentityRef = useRef<string | null>(null);
  const remoteDraftRevisionRef = useRef(0);
  const remoteDraftRefreshEpoch = useDeviceLinkReconnectEpoch(
    isDeviceLinkDraft ? effectiveDeviceLinkDeviceId : undefined,
  );

  useEffect(() => {
    if (!isDeviceLinkDraft || !effectiveDeviceLinkDeviceId) {
      confirmedEngineRef.current = null;
      setConfirmedEngine(null);
      remoteDraftIdentityRef.current = null;
      skipDefaultsRefetchRef.current = false;
      setRemoteDraftState({ status: 'idle', value: null });
      return;
    }
    const identity = `${effectiveDeviceLinkDeviceId}:${capabilityAgentKind}`;
    const sameIdentity = remoteDraftIdentityRef.current === identity;
    remoteDraftIdentityRef.current = identity;
    if (skipDefaultsRefetchRef.current) {
      skipDefaultsRefetchRef.current = false;
      return;
    }
    confirmedEngineRef.current = null;
    setConfirmedEngine(null);
    let cancelled = false;
    const owner = getDataOwnerGeneration();
    const requestRevision = remoteDraftRevisionRef.current;
    const transaction = wtPreferenceTransactionRef.current;
    const confirmingWrite = transaction?.deviceId === effectiveDeviceLinkDeviceId
      && transaction.status !== 'committed';
    const rawCached = confirmingWrite ? undefined
      : getRemoteDraftDefaults(effectiveDeviceLinkDeviceId, capabilityAgentKind);
    const cachedSelectedEngine = getCachedRemoteSelectedAgentKind(effectiveDeviceLinkDeviceId);
    const engineMismatchPending =
      !confirmingWrite &&
      Boolean(cachedSelectedEngine && cachedSelectedEngine !== capabilityAgentKind) &&
      !isRemoteDraftEngineManuallySelected(dataOwnerId, effectiveDeviceLinkDeviceId);
    const cached = engineMismatchPending ? undefined : rawCached;
    setRemoteDraftState((previous) => ({
      status: cached !== undefined ? 'ready' : 'loading',
      value: cached !== undefined ? cached : sameIdentity ? previous.value : null,
    }));
    if (isSharedTaskPeer(effectiveDeviceLinkDeviceId)) {
      setRemoteDraftState((previous) => ({
        status: cached !== undefined ? 'ready' : 'error',
        value: previous.value,
      }));
      return;
    }
    window.electronAPI.deviceLink
      .invoke(effectiveDeviceLinkDeviceId, 'maker:get-new-maker-defaults', [capabilityAgentKind])
      .then((v) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        const received = (v as RemoteDraftDefaults | null) ?? null;
        const slotCurrent = remoteDraftRevisionRef.current === requestRevision;
        const engineCurrent = !confirmedEngineRef.current || confirmedEngineRef.current.unpublished;
        if (!slotCurrent && !engineCurrent) return;
        const remembered = rememberRemoteDraftDefaults(
          effectiveDeviceLinkDeviceId, capabilityAgentKind, received, wtPreferenceTransactionRef.current,
          slotCurrent ? (engineCurrent ? 'all' : 'slot') : 'engine',
        );
        const confirmed = getRemoteDraftEngineConfirmation(effectiveDeviceLinkDeviceId, received);
        if (engineCurrent && (remembered || confirmed.unpublished)) {
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
        }
        if (slotCurrent) {
          const nextValue = confirmed.unpublished && rawCached !== undefined
            ? rawCached
            : applyPendingRemoteDraftPermission(effectiveDeviceLinkDeviceId, capabilityAgentKind, received);
          setRemoteDraftState({
            status: 'ready',
            value: nextValue,
          });
        }
      })
      .catch((error) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        const unsupported = extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
        if (unsupported && (!confirmedEngineRef.current || confirmedEngineRef.current.unpublished)) {
          rememberRemoteDraftDefaults(effectiveDeviceLinkDeviceId, capabilityAgentKind, null, undefined, 'engine');
          const confirmed = getRemoteDraftEngineConfirmation(effectiveDeviceLinkDeviceId, null);
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
        }
        if (remoteDraftRevisionRef.current !== requestRevision) return;
        setRemoteDraftState((previous) => ({
          status: unsupported || cached !== undefined ? 'ready' : 'error',
          value: unsupported ? null : previous.value,
          ...(unsupported || cached !== undefined
            ? {}
            : { error: error instanceof Error ? error.message : String(error) }),
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [
    isDeviceLinkDraft,
    effectiveDeviceLinkDeviceId,
    capabilityAgentKind,
    remoteDraftRefreshEpoch,
    remoteDraftRetryEpoch,
    dataOwnerId,
    dataOwnerGeneration,
  ]);

  useEffect(() => {
    if (!isDeviceLinkDraft || !effectiveDeviceLinkDeviceId) return;
    return subscribeRemoteDraftPermissionRollback((deviceId) => {
      if (deviceId !== effectiveDeviceLinkDeviceId) return;
      remoteDraftRevisionRef.current += 1;
      setRemoteDraftState((previous) => ({ status: 'loading', value: previous.value }));
      setRemoteDraftRetryEpoch((value) => value + 1);
    });
  }, [isDeviceLinkDraft, effectiveDeviceLinkDeviceId]);

  return {
    confirmedEngineRef,
    confirmedEngine,
    setConfirmedEngine,
    remoteDraftState,
    setRemoteDraftState,
    setRemoteDraftRetryEpoch,
    remoteDraftRefreshEpoch,
    dlSel,
    setDlSel,
    dlSeedKeyRef,
    dlSeedCapabilitiesRef,
    dlSeedDefaultsRef,
    dlRuntimeTouchedRef,
    dlExplicitChoiceRef,
    skipDefaultsRefetchRef,
    remoteDraftRevisionRef,
  };
}

export function useRemoteDraftSelection({
  remoteDefaults,
  usesDeviceCatalog,
  catalogDeviceId,
  capabilityAgentKind,
  agentCatalogProviders,
  capabilities,
  capabilitiesLoading,
  deviceProvidersLoading,
  deviceProvidersUnsupported,
  deviceDraftDefaultsReady,
  deviceDraftDefaults,
  isAgentDeviceDraft,
  deviceProvidersError,
  controlledLeadAgentPending,
}: {
  remoteDefaults: ReturnType<typeof useRemoteDraftDefaults>;
  usesDeviceCatalog: boolean;
  catalogDeviceId: string | undefined;
  capabilityAgentKind: AgentKind;
  agentCatalogProviders: ProviderView[];
  capabilities: AgentCapabilities | null;
  capabilitiesLoading: boolean;
  deviceProvidersLoading: boolean;
  deviceProvidersUnsupported: boolean;
  deviceDraftDefaultsReady: boolean;
  deviceDraftDefaults: RemoteDraftDefaults | null;
  isAgentDeviceDraft: boolean;
  deviceProvidersError: string | null;
  controlledLeadAgentPending: boolean;
}) {
  const {
    dlSeedKeyRef, dlSeedCapabilitiesRef, dlSeedDefaultsRef, dlRuntimeTouchedRef, dlExplicitChoiceRef, setDlSel,
  } = remoteDefaults;
  const dlSeedProvidersRef = useRef<ProviderView[] | null>(null);
  useEffect(() => {
    if (!usesDeviceCatalog || !catalogDeviceId) {
      dlSeedKeyRef.current = null;
      dlSeedCapabilitiesRef.current = null;
      dlSeedDefaultsRef.current = null;
      dlSeedProvidersRef.current = null;
      dlRuntimeTouchedRef.current = false;
      dlExplicitChoiceRef.current = false;
      setDlSel(null);
      return;
    }
    if (controlledLeadAgentPending) return;
    const deviceProviderCatalogReady = deviceProvidersUnsupported || !deviceProvidersLoading;
    const cloudCatalog = isCloudDeviceId(catalogDeviceId);
    if (
      !capabilities ||
      capabilitiesLoading ||
      !deviceDraftDefaultsReady ||
      !deviceProviderCatalogReady ||
      (cloudCatalog && !!deviceProvidersError && !deviceProvidersUnsupported)
    ) return;
    const key = `${catalogDeviceId}:${capabilityAgentKind}`;
    const newTarget = dlSeedKeyRef.current !== key;
    const capabilitiesChanged = dlSeedCapabilitiesRef.current !== capabilities || (cloudCatalog && dlSeedProvidersRef.current !== agentCatalogProviders && (!!dlSeedProvidersRef.current?.length || agentCatalogProviders.length > 0));
    if (
      !shouldReseedDeviceLinkDraftDefaults({
        currentSeedKey: dlSeedKeyRef.current,
        nextSeedKey: key,
        capabilitiesChanged,
        defaultsChanged: !isAgentDeviceDraft && dlSeedDefaultsRef.current !== deviceDraftDefaults,
        controllerTouched: dlRuntimeTouchedRef.current,
        remoteModelChosenByUser: deviceDraftDefaults?.modelChosenByUser,
      })
    ) {
      if (capabilitiesChanged) {
        dlSeedCapabilitiesRef.current = capabilities;
        dlSeedProvidersRef.current = agentCatalogProviders;
        setDlSel((current) =>
          current
            ? resolveDeviceLinkDraftDefaults(
                capabilities,
                {
                  model: current.model,
                  modelChosenByUser: true,
                  effort: current.effort,
                  fastMode: current.fastMode,
                  permissionMode: current.permissionMode,
                  providerId: current.providerId,
                },
                current.model,
                capabilityAgentKind,
                cloudCatalog && deviceProvidersUnsupported ? undefined : agentCatalogProviders,
                catalogDeviceId,
              )
            : current,
        );
      }
      return;
    }
    dlSeedKeyRef.current = key;
    dlSeedCapabilitiesRef.current = capabilities;
    dlSeedDefaultsRef.current = deviceDraftDefaults;
    dlSeedProvidersRef.current = agentCatalogProviders;
    if (newTarget) {
      dlRuntimeTouchedRef.current = false;
      dlExplicitChoiceRef.current = deviceDraftDefaults?.modelChosenByUser === true;
    }
    setDlSel(
      resolveDeviceLinkDraftDefaults(
        capabilities,
        deviceDraftDefaults,
        undefined,
        capabilityAgentKind,
        cloudCatalog && deviceProvidersUnsupported ? undefined : agentCatalogProviders,
        catalogDeviceId,
      ),
    );
  }, [
    usesDeviceCatalog,
    catalogDeviceId,
    capabilityAgentKind,
    agentCatalogProviders,
    capabilities,
    capabilitiesLoading,
    deviceProvidersLoading,
    deviceProvidersUnsupported,
    deviceDraftDefaultsReady,
    deviceDraftDefaults,
    isAgentDeviceDraft,
    deviceProvidersError,
    controlledLeadAgentPending,
  ]);
}

export function useRemoteDraftPush({
  remoteDefaults, isDeviceLinkDraft, effectiveDeviceLinkDeviceId, effectiveAgentDeviceId, capabilityAgentKind, capabilities, agentCatalogProviders, wtPreferenceTransactionRef
}: {
  remoteDefaults: ReturnType<typeof useRemoteDraftDefaults>;
  isDeviceLinkDraft: boolean;
  effectiveDeviceLinkDeviceId: string | undefined;
  effectiveAgentDeviceId: string | undefined;
  capabilityAgentKind: AgentKind;
  capabilities: AgentCapabilities | null;
  agentCatalogProviders: ProviderView[];
  wtPreferenceTransactionRef: MutableRefObject<Parameters<typeof rememberRemoteDraftDefaults>[3]>;
}) {
  const { confirmedEngineRef, setConfirmedEngine, remoteDraftRevisionRef, setRemoteDraftState, setDlSel } = remoteDefaults;
  useEffect(() => {
    if (!isDeviceLinkDraft || !effectiveDeviceLinkDeviceId) return;
    const vendorSlot = capabilityAgentKind === 'claude-code' ? 'claudeCode' : capabilityAgentKind;
    return window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
      if (push.deviceId !== effectiveDeviceLinkDeviceId) return;
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      if (push.channel !== 'maker:new-maker-draft:changed') return;
      const payload = push.payload as Record<string, RemoteDraftDefaults | null | undefined> | null;
      if (!payload) return;
      const slots: ReadonlyArray<readonly [string, AgentKind]> = [
        ['claudeCode', 'claude-code'],
        ['codex', 'codex'],
        ['pi', 'pi'],
      ];
      const complete = slots.every(([slotKey]) => {
        const value = payload[slotKey];
        return value !== undefined && !isUnpublishedRemoteDraftDefaults(value);
      });
      const engineSlot = payload[vendorSlot]?.selectedAgentKind ? vendorSlot
        : slots.find(([slotKey]) => payload[slotKey]?.selectedAgentKind)?.[0] ?? (complete ? vendorSlot : undefined);
      const presentSlots: Array<readonly [AgentKind, RemoteDraftDefaults | null]> = [];
      for (const [slotKey, slotAgent] of slots) {
        const value = payload[slotKey];
        if (value !== undefined) presentSlots.push([slotAgent, value]);
      }
      reconcileRemoteDraftPermissionBatch(
        effectiveDeviceLinkDeviceId,
        presentSlots,
        wtPreferenceTransactionRef.current,
      );
      for (const [slotKey, slotAgent] of slots) {
        const value = payload[slotKey];
        if (value === undefined) continue;
        const remembered = rememberRemoteDraftDefaults(
          effectiveDeviceLinkDeviceId,
          slotAgent,
          value,
          wtPreferenceTransactionRef.current,
          slotKey === engineSlot ? 'all' : 'slot',
        );
        if (slotKey === engineSlot && remembered) {
          const confirmed = getRemoteDraftEngineConfirmation(effectiveDeviceLinkDeviceId, value);
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
        }
      }
      const next = payload[vendorSlot];
      if (next === undefined || isUnpublishedRemoteDraftDefaults(next)) return;
      const mergedNext = applyPendingRemoteDraftPermission(effectiveDeviceLinkDeviceId, capabilityAgentKind, next);
      remoteDraftRevisionRef.current += 1;
      setRemoteDraftState({ status: 'ready', value: mergedNext });
      if (capabilities && !effectiveAgentDeviceId) {
        setDlSel((prev) => {
          if (!prev) return prev;
          const re = resolveDeviceLinkDraftDefaults(
            capabilities,
            mergedNext,
            prev.model,
            capabilityAgentKind,
            agentCatalogProviders,
            effectiveDeviceLinkDeviceId,
          );
          return {
            ...prev,
            effort: re.effort,
            fastMode: re.fastMode,
            permissionMode: re.permissionMode ?? prev.permissionMode,
          };
        });
      }
    });
  }, [
    isDeviceLinkDraft,
    effectiveDeviceLinkDeviceId,
    effectiveAgentDeviceId,
    capabilityAgentKind,
    capabilities,
    agentCatalogProviders,
  ]);
}
