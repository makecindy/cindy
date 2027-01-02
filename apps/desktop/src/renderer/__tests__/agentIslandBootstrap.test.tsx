// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authState, noop, noopUnsub, Pass, Null } = vi.hoisted(() => {
  const noop = () => {};
  return {
    authState: {
      mode: 'local' as 'signed-out' | 'local' | 'cloud',
      canEnterApp: true,
      isAuthenticated: false,
      isInitializing: false,
      dataOwnerId: 'local-owner' as string | null,
      dataOwnerRecoveryEpoch: 0,
      dataOwnerGeneration: 1,
    },
    noop,
    noopUnsub: () => noop,
    Pass: ({ children }: { children?: ReactNode }) => children ?? null,
    Null: () => null,
  };
});

vi.mock('react-router-dom', () => ({ RouterProvider: Null }));
vi.mock('../router', () => ({ router: { state: { location: { key: 'k1' } } } }));
vi.mock('@/contexts/AuthContext', () => ({
  AuthProvider: Pass,
  useAuth: () => authState,
}));
vi.mock('@/hooks/useTheme', () => ({ ThemeProvider: Pass }));
vi.mock('@/hooks/useFontSettings', () => ({ FontSettingsProvider: Pass }));
vi.mock('@/hooks/useWallpaperSettings', () => ({ WallpaperSettingsProvider: Pass }));
vi.mock('@/hooks/useLocale', () => ({
  LocaleProvider: Pass,
  useLocale: () => ({ effectiveLocale: 'en' }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ ConfirmDialogProvider: Pass }));
vi.mock('@/contexts/EnvCheckContext', () => ({ EnvCheckProvider: Pass, EnvCheckGuard: Pass }));
vi.mock('@/contexts/PluginReviewUpdatesContext', () => ({ PluginReviewUpdatesProvider: Pass }));
vi.mock('@/contexts/TeamPublishProgressContext', () => ({ TeamPublishProgressProvider: Pass }));
vi.mock('@/contexts/AppShellCoverContext', () => ({
  AppShellCoverProvider: Pass,
  useAppShellCover: () => ({ startupTarget: null }),
}));
vi.mock('@/contexts/WorktreeContext', () => ({ WorktreeProvider: Pass }));
vi.mock('@/contexts/PrRefsContext', () => ({ PrRefsProvider: Pass }));
vi.mock('@/components/ui/tooltip', () => ({ Tooltip: { Provider: Pass } }));
vi.mock('@/contexts/LoginHandoffContext', () => ({ LoginHandoffProvider: Pass }));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({ PluginUiProvider: Pass }));
vi.mock('@/contexts/MainViewHistoryContext', () => ({ MainViewHistoryProvider: Pass }));
vi.mock('@/features/cloud-settings/CloudInstanceAccess', () => ({ CloudInstanceAccessProvider: Pass }));
vi.mock('@/components/HostConnectionNotice', () => ({ HostConnectionNotice: Null }));
vi.mock('../components/AppPreferenceControl', () => ({ AppPreferenceControl: Null }));
vi.mock('../components/layout/AppWindowSync', () => ({ AppWindowSync: Null }));
vi.mock('@/components/login/LoginFirstLaunchLightGateBridge', () => ({ LoginFirstLaunchLightGateBridge: Null }));
vi.mock('@/components/login/LoginBrandStage', () => ({ LoginBrandStage: Null }));
vi.mock('@/components/splash/SplashScreen', () => ({ SplashScreen: Null }));
vi.mock('@/features/bots/animated-avatar/companionPortraitMigration', () => ({ CompanionPortraitMigration: Null }));
vi.mock('@/features/remote-desktop/RemoteDesktopHost', () => ({ RemoteDesktopHost: Null }));
vi.mock('@/features/scheduler/components/ProjectAutomationNotifyBridge', () => ({ ProjectAutomationNotifyBridge: Null }));
vi.mock('@/cindy-brain/GhostConfirmDialogHost', () => ({ GhostConfirmDialogHost: Null }));
vi.mock('@/cindy-brain/GhostFormDialogHost', () => ({ GhostFormDialogHost: Null }));
vi.mock('@/cindy-brain/PluginModelPickerHost', () => ({ PluginModelPickerHost: Null }));
vi.mock('@/components/LocalAgentConfirmationHost', () => ({ LocalAgentConfirmationHost: Null }));
vi.mock('@/components/MainConfirmationHost', () => ({ MainConfirmationHost: Null }));
vi.mock('@/components/RemoteControlConsentHost', () => ({ RemoteControlConsentHost: Null }));
vi.mock('@/cindy-brain/ForgeOidcInstallConfirmHost', () => ({ ForgeOidcInstallConfirmHost: Null }));
vi.mock('@/cindy-brain/GhostInstallConsentHost', () => ({ GhostInstallConsentHost: Null }));
vi.mock('@/features/plugin/PluginPublisherConfirmHost', () => ({ PluginPublisherConfirmHost: Null }));
vi.mock('@/features/cc-agent/GithubSetupRequestHost', () => ({ GithubSetupRequestHost: Null }));
vi.mock('@/components/log-support/StartupLogSupport', () => ({ StartupLogSupport: Null }));
vi.mock('@/components/find-in-page/FindInPageBar', () => ({ FindInPageBar: Null }));
vi.mock('@/components/ui/toast', () => ({ ToastContainer: Null }));
vi.mock('@/components/auth/LegacyMigrationDialog', () => ({ LegacyMigrationDialog: Null }));
vi.mock('@/features/setup-migration/SetupMigrationHost', () => ({ SetupMigrationHost: Null }));
vi.mock('@/cindy-brain/PluginUiHost', () => ({ PluginUiHost: Null }));
vi.mock('@/components/shortcuts/VimiumHintOverlay', () => ({ VimiumHintOverlay: Null }));
vi.mock('@/hooks/useDisableContextMenu', () => ({ useDisableContextMenu: noop }));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseWindowFallbackShortcut: noop }));
vi.mock('@/hooks/useNewMakerPrefsOwnerResync', () => ({ useNewMakerPrefsOwnerResync: noop }));
vi.mock('../state/useModelFavoritesHost', () => ({ useModelFavoritesHost: noop }));
vi.mock('../state/useComposerDraftHost', () => ({ useComposerDraftHost: noop }));
vi.mock('@/state/ccMgrUpgradeStore', () => ({ installCcMgrUpgradeListener: noopUnsub }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    initGlobalListeners: noop,
    syncActiveTurnsFromMain: noop,
  },
}));
vi.mock('@/lib/vimModePreference', () => ({ useVimModeEnabled: () => [false, noop] }));
vi.mock('@/lib/promptRecommendationStore', () => ({
  setPromptRecommendationOwner: noop,
  initializePromptRecommendationStore: noop,
}));
vi.mock('@/lib/localCatalogSnapshot', () => ({
  startLocalCatalogRecovery: noopUnsub,
  refreshLocalCatalogSnapshot: noop,
  preloadLocalCatalogSnapshot: noop,
}));
vi.mock('@/lib/githubStarPrompt', () => ({ installGithubStarPrompt: noopUnsub }));
vi.mock('@/lib/githubStarPromptHost', () => ({ createGithubStarPromptEnvironment: () => ({}) }));
vi.mock('@/features/plugin/lib/prewarmPluginCatalog', () => ({ schedulePluginCatalogPrewarm: noopUnsub }));
vi.mock('@/features/bots/botRoutePreload', () => ({ scheduleBotRoutePreload: noopUnsub }));
vi.mock('@/lib/systemNetworkErrorToast', () => ({ installSystemNetworkErrorToastListener: noopUnsub }));
vi.mock('@/lib/silentInstallToast', () => ({ installSilentInstallToastListener: noopUnsub }));
vi.mock('@/lib/providerUpstreamErrorToast', () => ({ installProviderUpstreamErrorToastListener: noopUnsub }));
vi.mock('@/lib/autoPermissionFallbackToast', () => ({ installAutoPermissionFallbackToastListener: noopUnsub }));
vi.mock('@/state/sessionModelPreference', () => ({ listenForSessionModelPreferences: noopUnsub }));
vi.mock('@/state/newMakerDraft', () => ({
  getDraft: () => ({ modelChosenByVendor: {} }),
  getDraftForOwnerPreferenceSync: () => null,
  applyPluginEngineDraftRoute: noop,
  applyRemoteDraftModelGroupPreference: noop,
  applyRemoteDraftPluginEnginePreference: noop,
  subscribeDraft: noopUnsub,
  setDraftPermissionMode: noop,
  setEffortForModel: noop,
  setFastModeForModel: noop,
  setWorktreePreference: noop,
  patchVendorPrefs: noop,
  patchVendorPrefsFromTaskModelSwitch: noop,
  patchVendorPrefsPreservingModelChoice: noop,
}));
vi.mock('@/state/providerModelMemory', () => ({
  snapshotForSeed: () => ({}),
  setProviderModelChoice: noop,
  setProviderModelEffort: noop,
  setProviderModelFast: noop,
  setProviderModelThinking: noop,
  subscribeProviderModelMemory: noopUnsub,
}));
vi.mock('@/state/agentDeviceModelMemory', () => ({
  subscribeAgentDeviceModelMemory: noopUnsub,
}));
vi.mock('@/state/workerCreationPrefs', () => ({
  applyWorkerRolesMutation: (prefs: unknown) => prefs,
  readLocalWorkerCreationSelection: () => null,
  readWorkerCreationPrefs: () => ({}),
  restoreWorkerPermissionModePreference: noop,
  setWorkerPermissionModePreference: noop,
  subscribeWorkerCreationPrefs: noopUnsub,
  toRemoteWorkerRoles: () => [],
  workerPermissionOverride: () => null,
  writeWorkerCreationPrefs: noop,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

import { App } from '../App';

function installDesktopElectronApi(setEnabled: ReturnType<typeof vi.fn>) {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      osRelease: '23.0.0',
      agentIsland: {
        setEnabled,
        setSubtleReminders: vi.fn(async () => ({ ok: true as const })),
        setLiveActivity: vi.fn(async () => ({ ok: true as const })),
        setSoundSettings: vi.fn(async () => ({ ok: true as const })),
        setMascotSkin: vi.fn(async () => ({ ok: true as const })),
        setDisplayTarget: vi.fn(async () => ({ ok: true as const })),
      },
      maker: {
        auth: { onStateChanged: noopUnsub },
        onProvidersChanged: noopUnsub,
      },
      syncWorkerCreationPrefs: noop,
      onWorkerCreationPrefsApply: noopUnsub,
      onWorkerRolesApplyRequest: noopUnsub,
      syncProviderModelMemory: noop,
      onMakerDraftPrefApply: noopUnsub,
      onMakerWorktreePrefApply: noopUnsub,
      syncDesktopCcPrefs: noop,
      syncNewMakerDraft: noop,
    },
  });
}

describe('App MakerBootstrap Agent Island sync', () => {
  beforeEach(() => {
    localStorage.clear();
    authState.mode = 'local';
    authState.canEnterApp = true;
    authState.isAuthenticated = false;
    authState.isInitializing = false;
    authState.dataOwnerId = 'local-owner';
    authState.dataOwnerRecoveryEpoch = 0;
    authState.dataOwnerGeneration = 1;
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    Reflect.deleteProperty(window, 'electronAPI');
    vi.restoreAllMocks();
  });

  it('syncs persisted Agent Island enabled state on local-mode cold start', async () => {
    const setEnabled = vi.fn(async () => ({ ok: true as const }));
    installDesktopElectronApi(setEnabled);
    localStorage.setItem('notifications.agentIslandEnabled', 'true');

    await act(async () => {
      render(<App />);
    });

    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true));
  });

  it('does not sync while signed out and syncs once entering local mode', async () => {
    const setEnabled = vi.fn(async () => ({ ok: true as const }));
    installDesktopElectronApi(setEnabled);
    localStorage.setItem('notifications.agentIslandEnabled', 'true');
    authState.mode = 'signed-out';
    authState.canEnterApp = false;
    authState.isAuthenticated = false;
    authState.dataOwnerId = null;

    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<App />);
    });
    expect(setEnabled).not.toHaveBeenCalled();

    authState.mode = 'local';
    authState.canEnterApp = true;
    authState.isAuthenticated = false;
    authState.dataOwnerId = 'local-owner';
    await act(async () => {
      view.rerender(<App />);
    });

    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true));
  });

  it('resyncs after switching from cloud mode through an owner boundary into local mode', async () => {
    const setEnabled = vi.fn(async () => ({ ok: true as const }));
    installDesktopElectronApi(setEnabled);
    localStorage.setItem('notifications.agentIslandEnabled', 'true');
    authState.mode = 'cloud';
    authState.canEnterApp = true;
    authState.isAuthenticated = true;
    authState.dataOwnerId = 'cloud-user';

    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<App />);
    });
    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(1));

    authState.mode = 'signed-out';
    authState.canEnterApp = false;
    authState.isAuthenticated = false;
    authState.dataOwnerId = null;
    await act(async () => {
      view.rerender(<App />);
    });

    authState.mode = 'local';
    authState.canEnterApp = true;
    authState.isAuthenticated = false;
    authState.dataOwnerId = 'local-owner';
    await act(async () => {
      view.rerender(<App />);
    });

    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(2));
    expect(setEnabled).toHaveBeenLastCalledWith(true);
  });

  it('keeps syncing on cloud login after starting signed out', async () => {
    const setEnabled = vi.fn(async () => ({ ok: true as const }));
    installDesktopElectronApi(setEnabled);
    localStorage.setItem('notifications.agentIslandEnabled', 'true');
    authState.mode = 'signed-out';
    authState.canEnterApp = false;
    authState.isAuthenticated = false;
    authState.dataOwnerId = null;

    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<App />);
    });
    expect(setEnabled).not.toHaveBeenCalled();

    authState.mode = 'cloud';
    authState.canEnterApp = true;
    authState.isAuthenticated = true;
    authState.dataOwnerId = 'cloud-user';
    await act(async () => {
      view.rerender(<App />);
    });

    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true));
  });

  it('resyncs when switching directly from local mode to cloud login without an intermediate signed-out state', async () => {
    const setEnabled = vi.fn(async () => ({ ok: true as const }));
    installDesktopElectronApi(setEnabled);
    localStorage.setItem('notifications.agentIslandEnabled', 'true');
    authState.mode = 'local';
    authState.canEnterApp = true;
    authState.isAuthenticated = false;
    authState.dataOwnerId = 'local-owner';
    authState.dataOwnerGeneration = 1;

    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<App />);
    });
    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(1));

    authState.mode = 'cloud';
    authState.canEnterApp = true;
    authState.isAuthenticated = true;
    authState.dataOwnerId = 'cloud-user';
    authState.dataOwnerGeneration = 2;
    await act(async () => {
      view.rerender(<App />);
    });

    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(2));
    expect(setEnabled).toHaveBeenLastCalledWith(true);
  });

  it('does not resync when re-rendering without a new owner generation', async () => {
    const setEnabled = vi.fn(async () => ({ ok: true as const }));
    installDesktopElectronApi(setEnabled);
    localStorage.setItem('notifications.agentIslandEnabled', 'true');
    authState.mode = 'local';
    authState.canEnterApp = true;
    authState.isAuthenticated = false;
    authState.dataOwnerId = 'local-owner';
    authState.dataOwnerGeneration = 1;

    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<App />);
    });
    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(1));

    await act(async () => {
      view.rerender(<App />);
    });
    await act(async () => {
      view.rerender(<App />);
    });
    authState.dataOwnerGeneration = 2;
    await act(async () => {
      view.rerender(<App />);
    });

    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(2));
  });
});
