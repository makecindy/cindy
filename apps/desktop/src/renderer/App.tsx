import { HostConnectionNotice } from '@/components/HostConnectionNotice';
import { AppPreferenceControl } from './components/AppPreferenceControl';
import { AppWindowSync } from './components/layout/AppWindowSync';
import { readLocalWorkerCreationSelection } from './state/workerCreationPrefs';
import { syncHostModelFavoritesForActiveOwner, useModelFavoritesHost } from './state/useModelFavoritesHost';
import { useComposerDraftHost } from './state/useComposerDraftHost';
import { getDataOwnerGeneration, isDataOwnerPushStampCurrent, subscribeDataOwnerGeneration } from './contexts/dataOwnerGeneration';
import { RouterProvider } from 'react-router-dom';

import { lazy, Suspense, useEffect } from 'react';
import { RemoteDesktopHost } from '@/features/remote-desktop/RemoteDesktopHost';

import { useCloseWindowFallbackShortcut } from '@/hooks/useCloseWindowShortcut';
import { useNewMakerPrefsOwnerResync } from '@/hooks/useNewMakerPrefsOwnerResync';
import { useDisableContextMenu } from '@/hooks/useDisableContextMenu';
import { ThemeProvider } from '@/hooks/useTheme';
import { WallpaperSettingsProvider } from '@/hooks/useWallpaperSettings';
import { FontSettingsProvider } from '@/hooks/useFontSettings';
import { LocaleProvider, useLocale } from '@/hooks/useLocale';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import { CloudInstanceAccessProvider } from '@/features/cloud-settings/CloudInstanceAccess';
import { PluginReviewUpdatesProvider } from '@/contexts/PluginReviewUpdatesContext';
import { TeamPublishProgressProvider } from '@/contexts/TeamPublishProgressContext';
import { AppShellCoverProvider, useAppShellCover } from '@/contexts/AppShellCoverContext';
import { LoginHandoffProvider } from '@/contexts/LoginHandoffContext';
import { EnvCheckProvider, EnvCheckGuard } from '@/contexts/EnvCheckContext';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { MainViewHistoryProvider } from '@/contexts/MainViewHistoryContext';
import { SplashScreen } from '@/components/splash/SplashScreen';
import { LoginFirstLaunchLightGateBridge } from '@/components/login/LoginFirstLaunchLightGateBridge';
import { LoginBrandStage } from '@/components/login/LoginBrandStage';
import { StartupLogSupport } from '@/components/log-support/StartupLogSupport';
import {
  getSecondaryWindowAssignment,
  isPrewarmedSecondaryWindowQuery,
  isSecondaryWindow,
} from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { schedulePluginCatalogPrewarm } from '@/features/plugin/lib/prewarmPluginCatalog';
import { installGithubStarPrompt } from '@/lib/githubStarPrompt';
import { createGithubStarPromptEnvironment } from '@/lib/githubStarPromptHost';
import { ToastContainer } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { FindInPageBar } from '@/components/find-in-page/FindInPageBar';
import { useVimModeEnabled } from '@/lib/vimModePreference';
import { ProjectAutomationNotifyBridge } from '@/features/scheduler/components/ProjectAutomationNotifyBridge';
import { GhostConfirmDialogHost } from '@/cindy-brain/GhostConfirmDialogHost';
import { GhostFormDialogHost } from '@/cindy-brain/GhostFormDialogHost';
import { PluginModelPickerHost } from '@/cindy-brain/PluginModelPickerHost';
import { LocalAgentConfirmationHost } from '@/components/LocalAgentConfirmationHost';
import { MainConfirmationHost } from '@/components/MainConfirmationHost';
import { RemoteControlConsentHost } from '@/components/RemoteControlConsentHost';
import { ForgeOidcInstallConfirmHost } from '@/cindy-brain/ForgeOidcInstallConfirmHost';
import { GhostInstallConsentHost } from '@/cindy-brain/GhostInstallConsentHost';
const LegacyMigrationDialog = lazy(() =>
  import('@/components/auth/LegacyMigrationDialog').then((module) => ({
    default: module.LegacyMigrationDialog,
  })),
);
const VimiumHintOverlay = lazy(() =>
  import('@/components/shortcuts/VimiumHintOverlay').then((module) => ({
    default: module.VimiumHintOverlay,
  })),
);
const PluginUiHost = lazy(() => import('@/cindy-brain/PluginUiHost').then(module => ({ default: module.PluginUiHost })));
import { CompanionPortraitMigration } from '@/features/bots/animated-avatar/companionPortraitMigration';
import { PluginUiProvider } from '@/cindy-brain/PluginUiContributions';
const SetupMigrationHost = lazy(() =>
  import('@/features/setup-migration/SetupMigrationHost').then((module) => ({
    default: module.SetupMigrationHost,
  })),
);
import { PluginPublisherConfirmHost } from '@/features/plugin/PluginPublisherConfirmHost';
import { GithubSetupRequestHost } from '@/features/cc-agent/GithubSetupRequestHost';
import { makerChatStore } from '@/lib/makerChatStore';
import { scheduleBotRoutePreload } from '@/features/bots/botRoutePreload';
import {
  initializePromptRecommendationStore,
  setPromptRecommendationOwner,
} from '@/lib/promptRecommendationStore';
import { installSystemNetworkErrorToastListener } from '@/lib/systemNetworkErrorToast';
import { installSilentInstallToastListener } from '@/lib/silentInstallToast';
import { installProviderUpstreamErrorToastListener } from '@/lib/providerUpstreamErrorToast';
import { installAutoPermissionFallbackToastListener } from '@/lib/autoPermissionFallbackToast';
import { agentKindToVendor } from '@/components/sidebar/VendorIcon';
import { installCcMgrUpgradeListener } from '@/state/ccMgrUpgradeStore';
import {
  preloadLocalCatalogSnapshot,
  refreshLocalCatalogSnapshot,
  startLocalCatalogRecovery,
} from '@/lib/localCatalogSnapshot';
import { useResyncAgentIslandSettingsAfterLogin } from '@/hooks/useAgentIslandSettings';
import {
  getDraft,
  getDraftForOwnerPreferenceSync,
  applyHostNewMakerDefaultsSnapshot,
  applyLocalBuiltinDraftRoute,
  applyPluginEngineDraftRoute,
  applyRemoteDraftModelGroupPreference,
  applyRemoteDraftPluginEnginePreference,
  subscribeDraft,
  setDraftPermissionMode,
  setEffortForModel,
  setFastModeForModel,
  setWorktreePreference,
  patchVendorPrefs,
  patchVendorPrefsFromTaskModelSwitch,
  patchVendorPrefsPreservingModelChoice,
} from '@/state/newMakerDraft';
import {
  applyAgentDeviceModelPreference,
  applyAppDefaultModelSelectionAndSyncMemory,
  buildNewMakerDraftMirrorPayload,
  mergeInterveningWindowDefaults,
} from '@/state/appDefaultModelMirror';
import { getCachedProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { resolveDraftEffectiveProviderId } from '@/lib/draftModelCalibration';
import { listenForSessionModelPreferences } from '@/state/sessionModelPreference';
import { isModelEnabled } from '@/state/modelVisibilityPrefs';
import {
  applyHostProviderModelMemory,
  snapshotForSeed,
  setProviderModelChoice,
  setProviderModelEffort,
  setProviderModelFast,
  setProviderModelThinking,
  subscribeProviderModelMemory,
} from '@/state/providerModelMemory';
import {
  applyHostAgentDeviceModelMemory,
  subscribeAgentDeviceModelMemory,
} from '@/state/agentDeviceModelMemory';
import {
  applyWorkerRolesMutation,
  readWorkerCreationPrefs,
  restoreWorkerPermissionModePreference,
  setWorkerPermissionModePreference,
  subscribeWorkerCreationPrefs,
  toRemoteWorkerRoles,
  workerPermissionOverride,
  writeWorkerCreationPrefs,
} from '@/state/workerCreationPrefs';
import type { OrcaWorkerRolesMutation } from '@cindy/device-link';
import type { Effort } from '@/lib/userPreferences.types';

import { router } from './router';

function LoginHandoffHost({ children }: { children: React.ReactNode }) {
  const { isInitializing, canEnterApp } = useAuth();
  const { startupTarget } = useAppShellCover();
  return (
    <LoginHandoffProvider target={startupTarget}>
      <LoginFirstLaunchLightGateBridge authResolved={!isInitializing} canEnterApp={canEnterApp} />
      {children}
    </LoginHandoffProvider>
  );
}

function syncWorkerPrefs(resetRequestId?: string) {
  const owner = getDataOwnerGeneration();
  const prefs = readWorkerCreationPrefs();
  window.electronAPI.syncWorkerCreationPrefs({
    workerPermissionMode: workerPermissionOverride(prefs, owner.dataOwnerId),
    selection: readLocalWorkerCreationSelection(owner.dataOwnerId),
    roles: toRemoteWorkerRoles(prefs, owner.dataOwnerId),
    resetRequestId,
    ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
  });
}

function applyRemoteWorkerRolesMutation(payload: {
  mutation: OrcaWorkerRolesMutation;
  ownerStamp: { dataOwnerId: string | null; ownerGeneration: number };
}) {
  const owner = getDataOwnerGeneration();
  if (
    payload.ownerStamp.dataOwnerId !== owner.dataOwnerId
    || payload.ownerStamp.ownerGeneration !== owner.generation
  ) return;
  writeWorkerCreationPrefs(
    applyWorkerRolesMutation(readWorkerCreationPrefs(), owner.dataOwnerId, payload.mutation),
  );
}

let hostDefaultsHydratedKey: string | null = null;
let inFlightDefaultsImportKey: string | null = null;
let hostDefaultsHydrationSeq = 0;
let hostDefaultsLocalDirtySeq = 0;
let lastHostDefaultsPayloadSignature: string | null = null;
let inFlightHostDefaultsRefreshCount = 0;
let applyingHostDefaults = false;

function isHostDefaultsPrimaryWindow(): boolean {
  return !isSecondaryWindow() && !isSidebarWindow();
}

function hostDefaultsOwnerKey(owner: { dataOwnerId: string | null; generation: number }): string | null {
  return owner.dataOwnerId ? `${owner.dataOwnerId}:${owner.generation}` : null;
}

function serializeHostDefaultsPayload(payload: Record<string, unknown>): string {
  const { ownerStamp: _ownerStamp, appDefaultModelRequestId: _reqId, ...rest } = payload;
  return JSON.stringify(rest);
}

function computeCurrentHostDefaultsSignature(owner: { dataOwnerId: string | null; generation: number }): string | null {
  const built = buildNewMakerDraftMirrorPayload({
    ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
  });
  return built ? serializeHostDefaultsPayload(built.payload as unknown as Record<string, unknown>) : null;
}

function noteLocalDefaultsMutationIfChanged(): void {
  if (applyingHostDefaults || !isHostDefaultsPrimaryWindow()) return;
  if (window.electronAPI?.hostClientMode !== true || !window.electronAPI.hostNewMakerDefaults) return;
  const owner = getDataOwnerGeneration();
  const signature = computeCurrentHostDefaultsSignature(owner);
  if (signature !== null && signature !== lastHostDefaultsPayloadSignature) {
    hostDefaultsLocalDirtySeq += 1;
  }
}

function canSendHostDefaultsSync(owner: { dataOwnerId: string | null; generation: number }): boolean {
  if (window.electronAPI?.hostClientMode !== true || !window.electronAPI.hostNewMakerDefaults) return true;
  if (!isHostDefaultsPrimaryWindow() || applyingHostDefaults) return false;
  const key = hostDefaultsOwnerKey(owner);
  return key !== null && hostDefaultsHydratedKey === key;
}

async function hydrateHostNewMakerDefaults(forceImport: boolean): Promise<boolean> {
  const hostApi = window.electronAPI?.hostClientMode === true ? window.electronAPI.hostNewMakerDefaults : undefined;
  if (!hostApi) return false;
  const owner = getDataOwnerGeneration();
  const key = hostDefaultsOwnerKey(owner);
  if (!key || !owner.dataOwnerId) return false;
  const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
  const primary = isHostDefaultsPrimaryWindow();
  const needsImport = primary && (forceImport || hostDefaultsHydratedKey !== key);
  if (needsImport && inFlightDefaultsImportKey === key) return false;
  const seq = ++hostDefaultsHydrationSeq;
  const dirtyAtStart = hostDefaultsLocalDirtySeq;
  if (needsImport) inFlightDefaultsImportKey = key;
  else inFlightHostDefaultsRefreshCount += 1;
  try {
    let snapshot: Record<string, unknown>;
    let preImportPayload: Record<string, unknown> | null = null;
    let preImportSignature: string | null = null;
    if (needsImport) {
      const built = buildNewMakerDraftMirrorPayload({ ownerStamp: stamp });
      if (!built) return false;
      preImportPayload = built.payload as unknown as Record<string, unknown>;
      preImportSignature = serializeHostDefaultsPayload(preImportPayload);
      lastHostDefaultsPayloadSignature = preImportSignature;
      snapshot = await hostApi.importFromWindow(preImportPayload);
    } else {
      snapshot = await hostApi.getSnapshot();
    }
    if (!isDataOwnerPushStampCurrent(stamp)) return false;
    if (needsImport) {
      hostDefaultsHydratedKey = key;
      const postBuilt = buildNewMakerDraftMirrorPayload({ ownerStamp: stamp });
      const postPayload = postBuilt ? (postBuilt.payload as unknown as Record<string, unknown>) : null;
      const postImportSignature = postPayload ? serializeHostDefaultsPayload(postPayload) : null;
      if (hostDefaultsLocalDirtySeq !== dirtyAtStart
        && preImportPayload
        && postPayload
        && postImportSignature !== null
        && postImportSignature !== preImportSignature) {
        const mergedSnapshot = mergeInterveningWindowDefaults(snapshot, preImportPayload, postPayload);
        applyingHostDefaults = true;
        try {
          applyHostProviderModelMemory(owner.dataOwnerId, mergedSnapshot.providerModelMemory);
          applyHostAgentDeviceModelMemory(owner.dataOwnerId, mergedSnapshot.agentDeviceModelMemory);
          applyHostNewMakerDefaultsSnapshot(owner.dataOwnerId, mergedSnapshot);
        } finally {
          applyingHostDefaults = false;
        }
        lastHostDefaultsPayloadSignature = null;
        syncNewMakerPrefs();
        return true;
      }
    }
    if (seq !== hostDefaultsHydrationSeq) return false;
    if (!needsImport && hostDefaultsLocalDirtySeq !== dirtyAtStart) return false;
    applyingHostDefaults = true;
    try {
      applyHostProviderModelMemory(owner.dataOwnerId, snapshot.providerModelMemory);
      applyHostAgentDeviceModelMemory(owner.dataOwnerId, snapshot.agentDeviceModelMemory);
      applyHostNewMakerDefaultsSnapshot(owner.dataOwnerId, snapshot);
    } finally {
      applyingHostDefaults = false;
    }
    lastHostDefaultsPayloadSignature = computeCurrentHostDefaultsSignature(owner);
    if (primary) hostDefaultsHydratedKey = key;
    return true;
  } catch {
    return false;
  } finally {
    if (needsImport && inFlightDefaultsImportKey === key) inFlightDefaultsImportKey = null;
    if (!needsImport) inFlightHostDefaultsRefreshCount = Math.max(0, inFlightHostDefaultsRefreshCount - 1);
  }
}

function syncNewMakerPrefs(appDefaultModelRequestId?: string, fromLocalEdit = false) {
  const owner = getDataOwnerGeneration();
  const isHostMode = window.electronAPI?.hostClientMode === true && Boolean(window.electronAPI.hostNewMakerDefaults);
  if (isHostMode && fromLocalEdit) noteLocalDefaultsMutationIfChanged();
  if (!canSendHostDefaultsSync(owner)) return;
  const draft = getDraftForOwnerPreferenceSync(owner.dataOwnerId);
  if (!draft) return;
  const built = buildNewMakerDraftMirrorPayload({
    ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
    draft,
    appDefaultModelRequestId,
  });
  if (!built) return;
  const { payload } = built;
  if (isHostMode) {
    const signature = serializeHostDefaultsPayload(payload as unknown as Record<string, unknown>);
    if (!appDefaultModelRequestId && signature === lastHostDefaultsPayloadSignature) return;
    if (inFlightHostDefaultsRefreshCount > 0 && signature === lastHostDefaultsPayloadSignature) return;
    lastHostDefaultsPayloadSignature = signature;
  }
  const cc = draft.lastByVendor.cc;
  window.electronAPI.syncDesktopCcPrefs({
    model: cc.model,
    effort: cc.effort,
    permissionMode: draft.newChatDefaultPermissionMode ?? cc.permissionMode,
    fastMode: (draft.fastModeByModel[cc.model] ?? false),
    providerId: cc.providerId ?? null,
  }, payload.ownerStamp);
  window.electronAPI.syncNewMakerDraft(payload);
}

function MakerBootstrap() {
  const { isAuthenticated, dataOwnerId, dataOwnerRecoveryEpoch, canEnterApp, mode, dataOwnerGeneration } = useAuth();
  const { effectiveLocale } = useLocale();

  useResyncAgentIslandSettingsAfterLogin(isAuthenticated);

  useEffect(() => installCcMgrUpgradeListener(), []);

  useEffect(() => {
    if (!isAuthenticated || isSecondaryWindow() || isSidebarWindow()) return;
    return installGithubStarPrompt(createGithubStarPromptEnvironment(router));
  }, [isAuthenticated, dataOwnerId, dataOwnerRecoveryEpoch]);

  useEffect(() => {
    setPromptRecommendationOwner(`${dataOwnerId ?? 'signed-out'}:${dataOwnerRecoveryEpoch}`);
    initializePromptRecommendationStore();
  }, [dataOwnerId, dataOwnerRecoveryEpoch]);

  useEffect(() => {
    const stopCatalogRecovery = startLocalCatalogRecovery();
    if (!isPrewarmedSecondaryWindowQuery() && !getSecondaryWindowAssignment()) {
      makerChatStore.syncActiveTurnsFromMain();
    }
    const refresh = () => {
      void refreshLocalCatalogSnapshot();
    };
    const offAuth = window.electronAPI.maker.auth.onStateChanged(refresh);
    const offProviders = window.electronAPI.maker.onProvidersChanged(refresh);
    return () => {
      stopCatalogRecovery();
      offAuth?.();
      offProviders?.();
    };
  }, []);

  useEffect(() => {
    void preloadLocalCatalogSnapshot();
  }, [dataOwnerId, dataOwnerRecoveryEpoch]);
  useEffect(() => {
    if (!canEnterApp || isSecondaryWindow() || isSidebarWindow()) return;
    return schedulePluginCatalogPrewarm({ mode, ownerId: dataOwnerId, generation: dataOwnerGeneration,
      locale: effectiveLocale });
  }, [canEnterApp, mode, dataOwnerId, dataOwnerGeneration, dataOwnerRecoveryEpoch, effectiveLocale]);
  useNewMakerPrefsOwnerResync(syncNewMakerPrefs, syncWorkerPrefs);
  useEffect(() => {
    if (window.electronAPI?.hostClientMode !== true) return;
    void syncHostModelFavoritesForActiveOwner(true);
    void hydrateHostNewMakerDefaults(true);
  }, [dataOwnerId, dataOwnerRecoveryEpoch, dataOwnerGeneration]);
  return null;
}

function OwnerScopedRouter() {
  const { dataOwnerId, dataOwnerRecoveryEpoch, canEnterApp } = useAuth();
  const ownerKey = `${dataOwnerId ?? 'signed-out'}:${dataOwnerRecoveryEpoch}`;
  return (
    <PluginUiProvider enabled={canEnterApp} host={<Suspense fallback={null}><PluginUiHost /></Suspense>}>
    <MainViewHistoryProvider ownerKey={ownerKey} locationKey={router.state.location.key}>
      <CloudInstanceAccessProvider>
        <RouterProvider key={ownerKey} router={router} />
      </CloudInstanceAccessProvider>
    </MainViewHistoryProvider>
    </PluginUiProvider>
  );
}

function VimiumHintOverlayHost() {
  const [vimModeEnabled] = useVimModeEnabled();
  if (!vimModeEnabled) return null;
  return (
    <Suspense fallback={null}>
      <VimiumHintOverlay />
    </Suspense>
  );
}

export function App() {
  useEffect(() => {
    const root = document.getElementById('root');
    if (!root) return;
    root.dataset.cindyMounted = '1';
    return () => { delete root.dataset.cindyMounted; };
  }, []);
  useDisableContextMenu();
  useCloseWindowFallbackShortcut();

  useEffect(() => {
    makerChatStore.initGlobalListeners();

    syncNewMakerPrefs();
    return subscribeDraft(() => syncNewMakerPrefs(undefined, true));
  }, []);

  useEffect(() => {
    if (isSecondaryWindow() || isSidebarWindow()) return;
    return scheduleBotRoutePreload();
  }, []);

  useModelFavoritesHost();
  useComposerDraftHost();

  useEffect(() => {
    let applyingReset = false;
    const unsubscribe = subscribeWorkerCreationPrefs(() => {
      if (!applyingReset) syncWorkerPrefs();
    });
    const offOwner = subscribeDataOwnerGeneration(() => syncWorkerPrefs());
    const offApply = window.electronAPI.onWorkerCreationPrefsApply(({ workerPermissionMode, ownerStamp, resetRequest }) => {
      if (!isDataOwnerPushStampCurrent(ownerStamp)) return;
      if (!resetRequest) {
        setWorkerPermissionModePreference(workerPermissionMode, ownerStamp.dataOwnerId);
        return;
      }
      if (Date.now() >= resetRequest.expiresAt) return;
      applyingReset = true;
      try {
        restoreWorkerPermissionModePreference(ownerStamp.dataOwnerId, resetRequest.confirmedFullAccess);
      } finally {
        applyingReset = false;
      }
      syncWorkerPrefs(resetRequest.id);
    });
    const offRoles = window.electronAPI.onWorkerRolesApplyRequest(applyRemoteWorkerRolesMutation);
    syncWorkerPrefs();
    return () => {
      unsubscribe();
      offOwner();
      offApply();
      offRoles();
    };
  }, []);

  useEffect(() => {
    const hostApi = window.electronAPI?.hostClientMode === true ? window.electronAPI.hostNewMakerDefaults : undefined;
    if (!hostApi) return;
    queueMicrotask(() => {
      void hydrateHostNewMakerDefaults(true);
    });
    const offChanged = hostApi.onChanged((_defaults, stamp) => {
      if (stamp && !isDataOwnerPushStampCurrent(stamp)) return;
      void hydrateHostNewMakerDefaults(false);
    });
    const offConnection = window.electronAPI?.hostConnection?.onStateChanged((state) => {
      if (state.status === 'connected') void hydrateHostNewMakerDefaults(false);
    });
    return () => {
      offChanged();
      offConnection?.();
    };
  }, []);

  useEffect(() => {
    const sync = (fromLocalEdit = false) => {
      if (canSendHostDefaultsSync(getDataOwnerGeneration())) {
        window.electronAPI.syncProviderModelMemory(snapshotForSeed());
      }
      syncNewMakerPrefs(undefined, fromLocalEdit);
    };
    sync(false);
    const offLocal = subscribeProviderModelMemory(() => sync(true));
    const offRemote = subscribeAgentDeviceModelMemory(() => syncNewMakerPrefs(undefined, true));
    return () => {
      offLocal();
      offRemote();
    };
  }, []);

  useEffect(() => {
    const offDraft = window.electronAPI.onMakerDraftPrefApply(
      ({
        agent,
        providerId,
        modelId,
        active,
        effort,
        fast,
        thinking,
        markModelChoice,
        selectDraftAgent,
        selectLocalRoute,
        taskProviderId,
        appDefaultSelection,
        modelGroup,
        permissionMode,
        deviceId,
        agentDeviceId,
        agentDeviceName,
      }) => {
        if (appDefaultSelection) {
          if (applyAppDefaultModelSelectionAndSyncMemory(appDefaultSelection)) {
            syncNewMakerPrefs(appDefaultSelection.requestId);
          }
          return;
        }
        if (!agent) {
          if (active && modelGroup !== undefined) {
            applyRemoteDraftModelGroupPreference(modelGroup);
          }
          if (active && permissionMode !== undefined) {
            setDraftPermissionMode(permissionMode);
          }
          return;
        }
        const resolvedProviderId = providerId ?? '';
        const resolvedModelId = modelId ?? '';
        if (agent === 'acp') {
          if (active && resolvedProviderId && resolvedModelId) {
            if (selectDraftAgent) {
              applyRemoteDraftPluginEnginePreference({
                providerId: resolvedProviderId,
                modelId: resolvedModelId,
                effort,
                ...(fast !== undefined ? { fastMode: fast } : {}),
                ...(deviceId ? { deviceId } : {}),
              });
            } else {
              applyPluginEngineDraftRoute({
                providerId: resolvedProviderId,
                modelId: resolvedModelId,
                effort,
                ...(fast !== undefined ? { fastMode: fast } : {}),
              });
            }
            if (modelGroup !== undefined) {
              applyRemoteDraftModelGroupPreference(modelGroup);
            }
            if (permissionMode !== undefined) {
              setDraftPermissionMode(permissionMode);
            }
          }
          return;
        }
        if (!resolvedModelId) return;
        if (agentDeviceId !== undefined) {
          applyAgentDeviceModelPreference({
            agentDeviceId,
            agentDeviceName,
            agent,
            providerId: resolvedProviderId,
            modelId: resolvedModelId,
            effort,
            fast,
            markModelChoice: active && markModelChoice !== false,
          });
          if (active && modelGroup !== undefined) {
            applyRemoteDraftModelGroupPreference(modelGroup);
          }
          if (active && permissionMode !== undefined) {
            setDraftPermissionMode(permissionMode);
          }
          return;
        }
        const vendor = agentKindToVendor(agent);
        if (active && taskProviderId && markModelChoice !== false) {
          patchVendorPrefsFromTaskModelSwitch(
            vendor,
            {
              model: resolvedModelId,
              providerId: resolvedProviderId || null,
              ...(effort !== undefined ? { effort: effort as Effort } : {}),
            },
            taskProviderId,
            (prefs) =>
              resolveDraftEffectiveProviderId({
                providers: getCachedProvidersSnapshot()?.providers ?? [],
                agent,
                model: prefs.model,
                providerId: prefs.providerId,
                chosenByUser: getDraft().modelChosenByVendor[vendor] === true,
                isModelEnabled,
              }),
          );
        } else if (active && selectLocalRoute && !isSecondaryWindow() && !isSidebarWindow()) {
          applyLocalBuiltinDraftRoute(vendor, {
            model: resolvedModelId,
            providerId: resolvedProviderId || null,
            ...(effort !== undefined ? { effort: effort as Effort } : {}),
          });
        } else if (active) {
          const patch =
            markModelChoice === false ? patchVendorPrefsPreservingModelChoice : patchVendorPrefs;
          const shouldPatchActiveModel = markModelChoice !== false || effort !== undefined;
          if (shouldPatchActiveModel) {
            patch(vendor, {
              model: resolvedModelId,
              providerId: resolvedProviderId || null,
              ...(effort !== undefined ? { effort: effort as Effort } : {}),
            }, { selectVendor: selectDraftAgent });
          }
          if (modelGroup !== undefined) {
            applyRemoteDraftModelGroupPreference(modelGroup);
          }
          if (permissionMode !== undefined) {
            setDraftPermissionMode(permissionMode);
          }
        }
        if (effort !== undefined) {
          if (markModelChoice === true || (active && markModelChoice !== false)) {
            setProviderModelChoice(agent, resolvedProviderId, resolvedModelId, effort as Effort);
          } else {
            setProviderModelEffort(agent, resolvedProviderId, resolvedModelId, effort as Effort);
          }
          if (active) setEffortForModel(resolvedModelId, effort as Effort);
        }
        if (fast !== undefined) {
          setProviderModelFast(agent, resolvedProviderId, resolvedModelId, fast);
          if (active) setFastModeForModel(resolvedModelId, fast);
        }
        if (thinking !== undefined) {
          setProviderModelThinking(agent, resolvedProviderId, resolvedModelId, thinking);
        }
      },
    );
    const offSession = listenForSessionModelPreferences(window.electronAPI);
    const offWorktree = window.electronAPI.onMakerWorktreePrefApply(({ worktreeEnabled, worktreeMode }) => {
      setWorktreePreference(worktreeEnabled === true, worktreeMode);
    });
    return () => {
      offDraft();
      offSession();
      offWorktree();
    };
  }, []);

  useEffect(() => {
    return installSystemNetworkErrorToastListener();
  }, []);

  useEffect(() => {
    return installSilentInstallToastListener();
  }, []);

  useEffect(() => {
    return installProviderUpstreamErrorToastListener();
  }, []);

  useEffect(() => {
    return installAutoPermissionFallbackToastListener();
  }, []);

  return (
    <ThemeProvider>
      <FontSettingsProvider>
        <WallpaperSettingsProvider>
          <LocaleProvider syncHostOnMount={!isSecondaryWindow()}>
            <AppPreferenceControl />
            <ConfirmDialogProvider>
              <EnvCheckProvider>
                <AuthProvider>
                  <HostConnectionNotice />
                  <PluginReviewUpdatesProvider>
                  <TeamPublishProgressProvider>
                  <AppShellCoverProvider>
                    <WorktreeProvider>
                      <PrRefsProvider>
                        <Tooltip.Provider>
                          <LoginHandoffHost>
                            {!isSecondaryWindow() && !isSidebarWindow() && <LoginBrandStage />}
                            {!isSecondaryWindow() && !isSidebarWindow() && <SplashScreen />}
                            <EnvCheckGuard>
                              <MakerBootstrap />
                              {!import.meta.env.DEV && !isSecondaryWindow() && !isSidebarWindow() && <CompanionPortraitMigration />}
                              <AppWindowSync />
                              {!isSecondaryWindow() && !isSidebarWindow() && <RemoteDesktopHost />}
                              <ProjectAutomationNotifyBridge />
                              <GhostConfirmDialogHost />
                              <GhostFormDialogHost />
                              <PluginModelPickerHost />
                              <LocalAgentConfirmationHost />
                              <MainConfirmationHost />
                              <RemoteControlConsentHost />
                              <ForgeOidcInstallConfirmHost />
                              <GhostInstallConsentHost />
                              {!isSecondaryWindow() && !isSidebarWindow() && (
                                <Suspense fallback={null}>
                                  <SetupMigrationHost />
                                </Suspense>
                              )}
                              <PluginPublisherConfirmHost />
                              <GithubSetupRequestHost />
                              <OwnerScopedRouter />
                            </EnvCheckGuard>
                            {!isSecondaryWindow() && !isSidebarWindow() && <StartupLogSupport />}
                          </LoginHandoffHost>
                          <FindInPageBar />
                          <VimiumHintOverlayHost />
                          <ToastContainer />
                          {!isSecondaryWindow() && !isSidebarWindow() && (
                            <Suspense fallback={null}>
                              <LegacyMigrationDialog />
                            </Suspense>
                          )}
                        </Tooltip.Provider>
                      </PrRefsProvider>
                    </WorktreeProvider>
                  </AppShellCoverProvider>
                  </TeamPublishProgressProvider>
                  </PluginReviewUpdatesProvider>
                </AuthProvider>
              </EnvCheckProvider>
            </ConfirmDialogProvider>
          </LocaleProvider>
        </WallpaperSettingsProvider>
      </FontSettingsProvider>
    </ThemeProvider>
  );
}
