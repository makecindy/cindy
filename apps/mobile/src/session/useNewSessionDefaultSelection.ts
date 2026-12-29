import { useEffect, useRef, useState, type MutableRefObject, type Dispatch, type SetStateAction } from 'react';
import type { UseDeviceProvidersResult } from '@/device-link/useDeviceProviders';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { isStoredAgentRestorePending, nextStoredAgentRestoreStep, canResolveStoredAgentRuntime, pickAgentDefaultRuntime, defaultPermissionModeForNewSessionAgent, resolvePermissionModeForNewSessionAgent, resolveNewSessionAutoDefault, withStartingPermission, type NewSessionStoredPreferences, type StoredAgentRestoreState, type NewSessionAgentKind, type NewSessionRuntime, type NewSessionDraft, type RememberedEffortLookup } from './newSession';
import { buildMobileModelSections, flattenProviderSections, isFastRestorable, type ProviderModelRow } from './providerModelSections';
import type { MobileAgentCapabilities, MobileModelOption } from './agentCapabilities';
import type { MobileModelMemoryAccessors } from './draftModelMemory';
import type { NewSessionHostDefaults } from './newSessionHostDefaultsCache';
import { confirmFullAccessChange } from './fullAccessConfirmation';

function hostDefaultSignatureFor(
  deviceId: string,
  agentKind: NewSessionAgentKind,
  settled: boolean,
  runtime: NewSessionRuntime | null,
): string {
  return JSON.stringify([
    deviceId,
    agentKind,
    settled,
    runtime?.model ?? null,
    runtime?.providerId ?? null,
    runtime?.effort ?? null,
  ]);
}

function hostPermissionModeFor(
  defaults: NewSessionHostDefaults | null,
  deviceId: string,
  agentKind: NewSessionAgentKind,
): string | undefined {
  return deviceId && defaults?.deviceId === deviceId
    ? defaults.permissionModeByAgent?.[agentKind]
    : undefined;
}

function fixedMobileDefaultPermission(
  preferences: NewSessionStoredPreferences | null,
): 'auto' | 'bypassPermissions' | undefined {
  return preferences?.defaultPermissionMode === 'auto' || preferences?.defaultPermissionMode === 'bypassPermissions'
    ? preferences.defaultPermissionMode
    : undefined;
}

type PendingStoredRestoreConfirmation = {
  key: string;
  step: 'agent' | 'full';
  restoreState: StoredAgentRestoreState;
  previousRestore: StoredAgentRestoreState | null;
  appliedDeviceId: string;
  previousAutoDefaultDevice: string | null;
  previousAutoDefaultSnapshot: string | undefined;
  previousAppliedPermissionMemory: boolean;
  cancelled: boolean;
  settled: boolean;
};

type PendingAutoDefaultConfirmation = {
  key: string;
  appliedDeviceId: string;
  previousAutoDefaultDevice: string | null;
  previousAutoDefaultSnapshot: string | undefined;
  cancelled: boolean;
  settled: boolean;
};

export function useNewSessionDefaultSelection({
  newSessionPreferences,
  newSessionPreferencesLoaded,
  userTouchedRuntimeRef,
  preferredDefaultDevice,
  selectedDeviceId,
  hostDraftDefaults,
  hostDefaultsSettled,
  hostRuntimeFor,
  deviceProviders,
  deviceProvidersRef,
  catalogReadyRef,
  flatModelsForUnsupportedHost,
  targetAgentHasFast,
  draftMemory,
  getRememberedEffort,
  autoDefaultDeviceRef,
  setDraft,
  settleRuntime,
  appliedPermissionMemoryRef,
  draft,
  runtimeActionSeqRef,
  selectedDeviceRef,
  capabilities,
  modelRows,
  modelSections,
  prePlanPermissionModeRef,
  carryPermissionToPluginEngine,
}: {
  newSessionPreferences: NewSessionStoredPreferences | null;
  newSessionPreferencesLoaded: boolean;
  userTouchedRuntimeRef: MutableRefObject<boolean>;
  preferredDefaultDevice: { deviceId: string } | null | undefined;
  selectedDeviceId: string;
  hostDraftDefaults: NewSessionHostDefaults | null;
  hostDefaultsSettled: boolean;
  hostRuntimeFor: (agent: NewSessionAgentKind) => NewSessionRuntime | null;
  deviceProviders: UseDeviceProvidersResult;
  deviceProvidersRef: MutableRefObject<UseDeviceProvidersResult>;
  catalogReadyRef: MutableRefObject<boolean>;
  flatModelsForUnsupportedHost: (deviceId: string, agent: NewSessionAgentKind, unsupported: boolean) => readonly MobileModelOption[] | undefined;
  targetAgentHasFast: (deviceId: string, agent: NewSessionAgentKind) => boolean;
  draftMemory: MobileModelMemoryAccessors;
  getRememberedEffort?: RememberedEffortLookup;
  autoDefaultDeviceRef: MutableRefObject<string | null>;
  setDraft: Dispatch<SetStateAction<NewSessionDraft>>;
  settleRuntime: (source: string, deviceId: string) => void;
  appliedPermissionMemoryRef: MutableRefObject<boolean>;
  draft: NewSessionDraft;
  runtimeActionSeqRef: MutableRefObject<number>;
  selectedDeviceRef: MutableRefObject<string>;
  capabilities: MobileAgentCapabilities | null;
  modelRows: ProviderModelRow[];
  modelSections: ReturnType<typeof buildMobileModelSections>;
  prePlanPermissionModeRef: MutableRefObject<string | null>;
  carryPermissionToPluginEngine: (mode: string) => void;
}) {
  const storedAgentRestoreRef = useRef<StoredAgentRestoreState | null>(null);
  const autoDefaultSnapshotRef = useRef<string | undefined>(undefined);
  const hostRuntimeForRef = useRef(hostRuntimeFor);
  hostRuntimeForRef.current = hostRuntimeFor;
  const hostDraftDefaultsRef = useRef(hostDraftDefaults);
  hostDraftDefaultsRef.current = hostDraftDefaults;
  const pendingStoredRestoreRef = useRef<PendingStoredRestoreConfirmation | null>(null);
  const pendingAutoDefaultRef = useRef<PendingAutoDefaultConfirmation | null>(null);
  const hostPermissionHandledRef = useRef<string | null>(null);

  const hostSelectedAgentKind =
    selectedDeviceId && hostDraftDefaults?.deviceId === selectedDeviceId
      ? hostDraftDefaults.selectedAgentKind
      : undefined;
  const preferredStoredAgentKind = hostSelectedAgentKind ?? newSessionPreferences?.agentKind;
  const storedHostDefaultsSettled = !!preferredStoredAgentKind
    && hostDraftDefaults?.deviceId === selectedDeviceId
    && preferredStoredAgentKind in hostDraftDefaults.byAgent;
  const storedHostRuntime = preferredStoredAgentKind ? hostRuntimeFor(preferredStoredAgentKind) : null;
  const storedDefaultSignature = preferredStoredAgentKind
    ? hostDefaultSignatureFor(selectedDeviceId, preferredStoredAgentKind, storedHostDefaultsSettled, storedHostRuntime)
    : '';
  const activeHostRuntime = hostRuntimeFor(draft.agentKind);
  const currentDefaultSignature = hostDefaultSignatureFor(
    selectedDeviceId,
    draft.agentKind,
    hostDefaultsSettled,
    activeHostRuntime,
  );

  useEffect(() => () => {
    const pendingStored = pendingStoredRestoreRef.current;
    if (pendingStored && !pendingStored.settled) {
      pendingStored.cancelled = true;
      if (storedAgentRestoreRef.current === pendingStored.restoreState) {
        storedAgentRestoreRef.current = pendingStored.previousRestore;
      }
      if (pendingStored.appliedDeviceId && autoDefaultDeviceRef.current === pendingStored.appliedDeviceId) {
        autoDefaultDeviceRef.current = pendingStored.previousAutoDefaultDevice;
        autoDefaultSnapshotRef.current = pendingStored.previousAutoDefaultSnapshot;
      }
      appliedPermissionMemoryRef.current = pendingStored.previousAppliedPermissionMemory;
      pendingStoredRestoreRef.current = null;
    }
    const pendingAuto = pendingAutoDefaultRef.current;
    if (pendingAuto && !pendingAuto.settled) {
      pendingAuto.cancelled = true;
      if (autoDefaultDeviceRef.current === pendingAuto.appliedDeviceId) {
        autoDefaultDeviceRef.current = pendingAuto.previousAutoDefaultDevice;
        autoDefaultSnapshotRef.current = pendingAuto.previousAutoDefaultSnapshot;
      }
      pendingAutoDefaultRef.current = null;
    }
  }, [appliedPermissionMemoryRef, autoDefaultDeviceRef]);

  const [startingPermissionSettled, setStartingPermissionSettled] = useState(false);
  useEffect(() => {
    if (!newSessionPreferencesLoaded || startingPermissionSettled) return;
    setStartingPermissionSettled(true);
    if (appliedPermissionMemoryRef.current) return;
    appliedPermissionMemoryRef.current = true;
    const fixedMobile = fixedMobileDefaultPermission(newSessionPreferences);
    const hostPermissionMode = fixedMobile
      ? undefined
      : hostPermissionModeFor(hostDraftDefaultsRef.current, selectedDeviceId, draft.agentKind);
    const carried = newSessionPreferences?.lastPermissionMode;
    const remembered = carried ?? newSessionPreferences?.permissionModeByAgent[draft.agentKind];
    const localPermissionMode = fixedMobile
      ? resolvePermissionModeForNewSessionAgent(draft.agentKind, fixedMobile)
      : remembered
        ? resolvePermissionModeForNewSessionAgent(draft.agentKind, remembered)
        : undefined;
    const permissionMode = hostPermissionMode ?? localPermissionMode;
    if (!permissionMode) return;
    if (hostPermissionMode !== undefined) {
      hostPermissionHandledRef.current = JSON.stringify([selectedDeviceId, draft.agentKind, hostPermissionMode]);
    }
    carryPermissionToPluginEngine(permissionMode);
    if (draft.permissionMode === 'plan') prePlanPermissionModeRef.current = permissionMode;
    setDraft((current) => withStartingPermission(current, permissionMode));
  }, [
    draft.agentKind,
    draft.permissionMode,
    hostDefaultsSettled,
    hostDraftDefaults,
    newSessionPreferences,
    newSessionPreferencesLoaded,
    selectedDeviceId,
    startingPermissionSettled,
  ]);

  useEffect(() => {
    const storedAgentKind = preferredStoredAgentKind;
    const cancelPendingStoredRestore = () => {
      const pending = pendingStoredRestoreRef.current;
      if (!pending || pending.settled) return;
      pending.cancelled = true;
      const {
        restoreState,
        previousRestore,
        appliedDeviceId,
        previousAutoDefaultDevice,
        previousAutoDefaultSnapshot,
        previousAppliedPermissionMemory,
      } = pending;
      if (storedAgentRestoreRef.current === restoreState) storedAgentRestoreRef.current = previousRestore;
      if (appliedDeviceId && autoDefaultDeviceRef.current === appliedDeviceId) {
        autoDefaultDeviceRef.current = previousAutoDefaultDevice;
        autoDefaultSnapshotRef.current = previousAutoDefaultSnapshot;
      }
      appliedPermissionMemoryRef.current = previousAppliedPermissionMemory;
      pendingStoredRestoreRef.current = null;
    };
    if (!newSessionPreferencesLoaded || !storedAgentKind) {
      cancelPendingStoredRestore();
      return;
    }
    if (userTouchedRuntimeRef.current) {
      cancelPendingStoredRestore();
      return;
    }
    const activePending = pendingStoredRestoreRef.current;
    const restored = activePending && !activePending.settled
      ? activePending.previousRestore
      : storedAgentRestoreRef.current;
    if (!isStoredAgentRestorePending({
      storedAgentKind,
      appliedStoredAgentKind: restored?.phase === 'done' ? restored.agentKind : null,
      expectedDeviceId: preferredDefaultDevice?.deviceId ?? '',
      selectedDeviceId,
    })) {
      cancelPendingStoredRestore();
      return;
    }
    const step = nextStoredAgentRestoreStep({
      storedAgentKind,
      restored,
      modelReady: canResolveStoredAgentRuntime({
        deviceId: selectedDeviceId,
        hostDefaultsSettled: storedHostDefaultsSettled,
        hostRuntime: hostRuntimeForRef.current(storedAgentKind),
        catalogReady: deviceProviders.ready,
        providersUnsupported: deviceProviders.unsupported,
      }),
    });
    if (!step) {
      cancelPendingStoredRestore();
      return;
    }
    const resolveStoredRuntime = (currentEffort: string) => {
      const rowsNow = flattenProviderSections(
        buildMobileModelSections({
          providers: deviceProvidersRef.current.providers,
          agentKind: storedAgentKind,
          visibilityOverrides: deviceProvidersRef.current.modelVisibilityOverrides,
        }).sections,
      );
      const next = pickAgentDefaultRuntime({
        agentKind: storedAgentKind,
        hostRuntime: hostRuntimeForRef.current(storedAgentKind),
        modelRows: rowsNow,
        providers: deviceProvidersRef.current.providers,
        currentEffort,
        catalogReady: catalogReadyRef.current,
        visibilityOverrides: deviceProvidersRef.current.modelVisibilityOverrides,
        flatModels: flatModelsForUnsupportedHost(selectedDeviceId, storedAgentKind, deviceProvidersRef.current.unsupported),
        getRememberedEffort,
      });
      const rememberedFast = next.providerId
        ? draftMemory.getFast(next.agentKind, next.providerId, next.model) ?? false
        : false;
      return {
        model: next.model,
        effort: next.effort,
        providerId: next.providerId,
        fastMode: next.providerId
          && isFastRestorable(next.agentKind, next.providerId, next.model, rowsNow, targetAgentHasFast(selectedDeviceId, next.agentKind), rememberedFast)
          ? rememberedFast
          : false,
      };
    };
    if (step === 'model') {
      cancelPendingStoredRestore();
      mobileDebugLog('debug', 'new-session', 'stored agent restore', { step, agentKind: storedAgentKind });
      storedAgentRestoreRef.current = { agentKind: storedAgentKind, phase: 'done' };
      autoDefaultSnapshotRef.current = storedDefaultSignature;
      setDraft((current) => (current.agentKind === storedAgentKind
        ? { ...current, ...resolveStoredRuntime(current.effort) }
        : current));
      settleRuntime('stored-agent-model', selectedDeviceId);
      return;
    }
    const fixedMobilePermission = fixedMobileDefaultPermission(newSessionPreferences);
    const storedPermissionMode = (() => {
      const preferred = newSessionPreferences?.lastPermissionMode
        ?? newSessionPreferences?.permissionModeByAgent[storedAgentKind];
      return preferred ? resolvePermissionModeForNewSessionAgent(storedAgentKind, preferred) : undefined;
    })();
    const hostStoredPermissionMode = fixedMobilePermission
      ? undefined
      : hostPermissionModeFor(
        hostDraftDefaultsRef.current,
        selectedDeviceId,
        storedAgentKind,
      );
    const hasRememberedPermission =
      fixedMobilePermission !== undefined
      || hostStoredPermissionMode !== undefined
      || storedPermissionMode !== undefined;
    const nextPermissionMode = fixedMobilePermission
      ? resolvePermissionModeForNewSessionAgent(storedAgentKind, fixedMobilePermission)
      : hostStoredPermissionMode ??
        storedPermissionMode ??
        defaultPermissionModeForNewSessionAgent(storedAgentKind);
    if (hostStoredPermissionMode !== undefined) {
      hostPermissionHandledRef.current = JSON.stringify([
        selectedDeviceId,
        storedAgentKind,
        hostStoredPermissionMode,
      ]);
    }
    const confirmKey = JSON.stringify([
      selectedDeviceId,
      storedAgentKind,
      draft.permissionMode,
      nextPermissionMode,
      hasRememberedPermission,
    ]);
    if (activePending && !activePending.settled && activePending.key === confirmKey) {
      const upgradedRestoreState: StoredAgentRestoreState = {
        agentKind: storedAgentKind,
        phase: step === 'agent' ? 'agent' : 'done',
      };
      activePending.step = step;
      activePending.restoreState = upgradedRestoreState;
      storedAgentRestoreRef.current = upgradedRestoreState;
      autoDefaultSnapshotRef.current = storedDefaultSignature;
      return;
    }
    cancelPendingStoredRestore();
    mobileDebugLog('debug', 'new-session', 'stored agent restore', { step, agentKind: storedAgentKind });
    const previousRestore = restored;
    const restoreState: StoredAgentRestoreState = { agentKind: storedAgentKind, phase: step === 'agent' ? 'agent' : 'done' };
    storedAgentRestoreRef.current = restoreState;
    const previousAutoDefaultSnapshot = autoDefaultSnapshotRef.current;
    autoDefaultSnapshotRef.current = storedDefaultSignature;
    const previousAppliedPermissionMemory = appliedPermissionMemoryRef.current;
    appliedPermissionMemoryRef.current = true;
    const previousAutoDefaultDevice = autoDefaultDeviceRef.current;
    if (selectedDeviceId) autoDefaultDeviceRef.current = selectedDeviceId;
    const pendingEntry: PendingStoredRestoreConfirmation = {
      key: confirmKey,
      step,
      restoreState,
      previousRestore,
      appliedDeviceId: selectedDeviceId,
      previousAutoDefaultDevice,
      previousAutoDefaultSnapshot,
      previousAppliedPermissionMemory,
      cancelled: false,
      settled: false,
    };
    pendingStoredRestoreRef.current = pendingEntry;
    const deviceAtTrigger = selectedDeviceId;
    const seqAtTrigger = ++runtimeActionSeqRef.current;
    void (async () => {
      try {
        const confirmed = await confirmFullAccessChange(draft.permissionMode, nextPermissionMode, {
          restoringRememberedChoice: hasRememberedPermission,
        });
        if (pendingStoredRestoreRef.current === pendingEntry) {
          pendingStoredRestoreRef.current = null;
        }
        if (pendingEntry.cancelled) return;
        if (deviceAtTrigger !== selectedDeviceRef.current || seqAtTrigger !== runtimeActionSeqRef.current) {
          if (storedAgentRestoreRef.current === pendingEntry.restoreState) {
            storedAgentRestoreRef.current = previousRestore;
          }
          if (deviceAtTrigger && autoDefaultDeviceRef.current === deviceAtTrigger) {
            autoDefaultDeviceRef.current = previousAutoDefaultDevice;
            autoDefaultSnapshotRef.current = previousAutoDefaultSnapshot;
          }
          appliedPermissionMemoryRef.current = previousAppliedPermissionMemory;
          return;
        }
        pendingEntry.settled = true;
        if (confirmed && draft.permissionMode === 'plan') prePlanPermissionModeRef.current = nextPermissionMode;
        setDraft((current) => withStartingPermission({
          ...current,
          ...(pendingEntry.step === 'full'
            ? resolveStoredRuntime(current.effort)
            : current.agentKind === storedAgentKind
              ? {}
              : { model: '', providerId: null, effort: '', fastMode: false }),
          agentKind: storedAgentKind,
        }, confirmed ? nextPermissionMode : current.permissionMode));
        if (pendingEntry.step === 'full') settleRuntime('stored-agent', deviceAtTrigger);
      } catch {
        if (pendingStoredRestoreRef.current === pendingEntry) {
          cancelPendingStoredRestore();
        }
      }
    })();
  }, [
    draft.permissionMode,
    deviceProviders.ready,
    deviceProviders.unsupported,
    deviceProviders.providers,
    deviceProviders.modelVisibilityOverrides,
    storedDefaultSignature,
    storedHostDefaultsSettled,
    preferredStoredAgentKind,
    newSessionPreferences,
    newSessionPreferences?.agentKind,
    newSessionPreferencesLoaded,
    preferredDefaultDevice?.deviceId,
    selectedDeviceId,
    getRememberedEffort,
  ]);

  useEffect(() => {
    if (!newSessionPreferencesLoaded || !hostDefaultsSettled || !selectedDeviceId) return;
    if (fixedMobileDefaultPermission(newSessionPreferences)) return;
    const pendingStored = pendingStoredRestoreRef.current;
    if (pendingStored && !pendingStored.settled) return;
    const hostPermissionMode = hostPermissionModeFor(
      hostDraftDefaultsRef.current,
      selectedDeviceId,
      draft.agentKind,
    );
    if (!hostPermissionMode) return;
    const handledKey = JSON.stringify([selectedDeviceId, draft.agentKind, hostPermissionMode]);
    if (hostPermissionHandledRef.current === handledKey) return;
    hostPermissionHandledRef.current = handledKey;
    carryPermissionToPluginEngine(hostPermissionMode);
    if (draft.permissionMode === 'plan') prePlanPermissionModeRef.current = hostPermissionMode;
    setDraft((current) => withStartingPermission(current, hostPermissionMode));
  }, [
    carryPermissionToPluginEngine,
    draft.agentKind,
    draft.permissionMode,
    hostDefaultsSettled,
    hostDraftDefaults,
    newSessionPreferences,
    newSessionPreferencesLoaded,
    selectedDeviceId,
  ]);

  useEffect(() => {
    const activePending = pendingAutoDefaultRef.current;
    if (!newSessionPreferencesLoaded || (pendingStoredRestoreRef.current && !pendingStoredRestoreRef.current.settled)) {
      if (activePending && !activePending.settled) {
        activePending.cancelled = true;
        if (autoDefaultDeviceRef.current === activePending.appliedDeviceId) {
          autoDefaultDeviceRef.current = activePending.previousAutoDefaultDevice;
          autoDefaultSnapshotRef.current = activePending.previousAutoDefaultSnapshot;
        }
        pendingAutoDefaultRef.current = null;
      }
      return;
    }
    const result = resolveNewSessionAutoDefault({
      userTouched: userTouchedRuntimeRef.current,
      appliedDeviceId: activePending && !activePending.settled
        ? null
        : (autoDefaultSnapshotRef.current === currentDefaultSignature ? autoDefaultDeviceRef.current : null),
      selectedDeviceId,
      hostDefaultsSettled,
      hostRuntime: hostRuntimeForRef.current(draft.agentKind),
      modelRows,
      providers: deviceProviders.providers,
      rowsAgentKind: draft.agentKind,
      catalogReady: deviceProviders.ready,
      visibilityOverrides: deviceProviders.modelVisibilityOverrides,
      providersUnsupported: deviceProviders.unsupported,
      availableModels: deviceProviders.unsupported
        ? capabilities?.availableModels
        : undefined,
      currentEffort: draft.effort,
      getRememberedEffort,
    });
    const cancelPendingAutoDefault = () => {
      const pending = pendingAutoDefaultRef.current;
      if (!pending || pending.settled) return;
      pending.cancelled = true;
      const { previousAutoDefaultDevice, previousAutoDefaultSnapshot } = pending;
      if (autoDefaultDeviceRef.current === pending.appliedDeviceId) {
        autoDefaultDeviceRef.current = previousAutoDefaultDevice;
        autoDefaultSnapshotRef.current = previousAutoDefaultSnapshot;
      }
      pendingAutoDefaultRef.current = null;
    };
    if (!result) {
      cancelPendingAutoDefault();
      return;
    }
    const nextAgentKind = result.patch.agentKind ?? draft.agentKind;
    const latestHostDefaults = hostDraftDefaultsRef.current;
    const nextDefaultSignature = nextAgentKind === draft.agentKind
      ? currentDefaultSignature
      : hostDefaultSignatureFor(
        selectedDeviceId,
        nextAgentKind,
        latestHostDefaults?.deviceId === selectedDeviceId && nextAgentKind in latestHostDefaults.byAgent,
        hostRuntimeForRef.current(nextAgentKind),
      );
    const rawStoredPermissionMode = appliedPermissionMemoryRef.current
      ? undefined
      : (newSessionPreferences?.lastPermissionMode ?? newSessionPreferences?.permissionModeByAgent[nextAgentKind]);
    const storedPermissionMode = rawStoredPermissionMode
      ? resolvePermissionModeForNewSessionAgent(nextAgentKind, rawStoredPermissionMode)
      : undefined;
    const fixedMobilePermission = fixedMobileDefaultPermission(newSessionPreferences);
    const hostDefaultPermissionMode = fixedMobilePermission
      ? undefined
      : hostPermissionModeFor(
        hostDraftDefaultsRef.current,
        selectedDeviceId,
        nextAgentKind,
      );
    const hasRememberedPermission =
      fixedMobilePermission !== undefined
      || hostDefaultPermissionMode !== undefined
      || storedPermissionMode !== undefined;
    const permissionApplied = appliedPermissionMemoryRef.current;
    const nextPermissionMode = permissionApplied
      ? draft.permissionMode
      : fixedMobilePermission
        ? resolvePermissionModeForNewSessionAgent(nextAgentKind, fixedMobilePermission)
        : hostDefaultPermissionMode ?? storedPermissionMode ?? defaultPermissionModeForNewSessionAgent(nextAgentKind);
    const confirmKey = JSON.stringify([
      result.appliedDeviceId,
      nextAgentKind,
      nextDefaultSignature,
      result.source,
      result.patch.model ?? null,
      result.patch.providerId ?? null,
      result.patch.effort ?? null,
      draft.permissionMode,
      nextPermissionMode,
      hasRememberedPermission,
    ]);
    if (activePending && !activePending.settled && activePending.key === confirmKey) {
      return;
    }
    cancelPendingAutoDefault();
    const previousAutoDefaultDevice = autoDefaultDeviceRef.current;
    const previousAutoDefaultSnapshot = autoDefaultSnapshotRef.current;
    autoDefaultDeviceRef.current = result.appliedDeviceId;
    autoDefaultSnapshotRef.current = nextDefaultSignature;
    const pendingEntry: PendingAutoDefaultConfirmation = {
      key: confirmKey,
      appliedDeviceId: result.appliedDeviceId,
      previousAutoDefaultDevice,
      previousAutoDefaultSnapshot,
      cancelled: false,
      settled: false,
    };
    pendingAutoDefaultRef.current = pendingEntry;
    void confirmFullAccessChange(draft.permissionMode, nextPermissionMode, {
      restoringRememberedChoice: hasRememberedPermission,
    }).then((confirmed) => {
      if (pendingAutoDefaultRef.current === pendingEntry) {
        pendingAutoDefaultRef.current = null;
      }
      if (pendingEntry.cancelled || userTouchedRuntimeRef.current) {
        if (!pendingEntry.cancelled && autoDefaultDeviceRef.current === result.appliedDeviceId) {
          autoDefaultDeviceRef.current = previousAutoDefaultDevice;
          autoDefaultSnapshotRef.current = previousAutoDefaultSnapshot;
        }
        return;
      }
      pendingEntry.settled = true;
      settleRuntime(result.source, result.appliedDeviceId);
      setDraft((current) => {
        const nextModel = result.patch.model ?? current.model;
        const nextProviderId = result.patch.providerId !== undefined
          ? result.patch.providerId
          : current.providerId;
        const nextAgentKind = result.patch.agentKind ?? current.agentKind;
        const comboChanged = nextModel !== current.model
          || nextProviderId !== current.providerId
          || nextAgentKind !== current.agentKind;
        return withStartingPermission({
          ...current,
          ...result.patch,
          ...(comboChanged ? { fastMode: false } : {}),
        }, confirmed && !permissionApplied ? nextPermissionMode : current.permissionMode);
      });
    }, () => {
      if (pendingAutoDefaultRef.current === pendingEntry) {
        cancelPendingAutoDefault();
      }
    });
  }, [capabilities?.availableModels, currentDefaultSignature, deviceProviders.providers, deviceProviders.loading, draft.effort, draft.permissionMode, draft.agentKind, modelRows, deviceProviders.ready, deviceProviders.modelVisibilityOverrides, deviceProviders.unsupported, modelSections.connected.length, newSessionPreferences, newSessionPreferencesLoaded, selectedDeviceId, hostDefaultsSettled, getRememberedEffort]);

  return { startingPermissionPending: !startingPermissionSettled && !appliedPermissionMemoryRef.current };
}
