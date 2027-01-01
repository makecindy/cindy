import { generalSettings } from './GeneralSettings.settings-search';
import { billingSettings } from './BillingSettings.settings-search';
import { usageHistorySettings } from './usage/UsageHistorySection.settings-search';
import { appearanceSettings } from './AppearanceSection.settings-search';
import { personalizationSettings } from './PersonalizationSettings.settings-search';
import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { voiceInputSettings } from './VoiceInputSection.settings-search';
import { keyboardShortcutsSettings } from './KeyboardShortcutsSection.settings-search';
import { providersSettings } from './ProvidersSection.settings-search';
import { remoteControlSettings } from './RemoteControlSection.settings-search';
import { localAgentSettings } from './LocalAgentSection.settings-search';
import { sharedTasksSettings } from './SharedTasks.settings-search';
import { settingsCatalogPanelSettings } from './SettingsCatalogPanel.settings-search';
import { builtinToolsSettings } from './BuiltinToolsSection.settings-search';
import { computerUseSettings } from './ComputerUseSection.settings-search';
import { agentIslandSettings } from './AgentIslandSection.settings-search';
import { sessionImportSettings } from './SessionImportSection.settings-search';
import { imBotSettings } from './ImBotSection.settings-search';
import { helpSettings } from './HelpSection.settings-search';
import { aboutSettings } from './AboutSection.settings-search';
import { storageManagementCardSettings } from './StorageManagementCard.settings-search';
import { Activity, lazy, Suspense, useTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useLocation, useNavigate, useNavigationType, useOutletContext, useSearchParams } from 'react-router-dom';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useTranslation } from 'react-i18next';
import { useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  getAppShortcutLinuxX11,
  getWaylandGlobalShortcutsStatus,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import {
  EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
  type WaylandGlobalShortcutsStatus,
} from '../../../shared/waylandGlobalShortcuts';
import { TAB_IDS, isSettingsTab } from '@/lib/tabLabels';
import type { SettingsTab } from '@/lib/tabLabels';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { deferMenuFocusToConfirmation } from '@/components/ui/confirm-dialog-focus';
import { SettingsSidebar } from './SettingsSidebar';
import { SettingsSidebarNav } from './SettingsSidebarNav';
import { buildPluginSettingsPages, buildPluginSettingsSearchDocuments, type PluginSettingsPage } from './pluginSettingsNavigation';
import { getApprovedGhostHostUi, type InstalledGhost } from '../../../shared/ghost';
import { isLegacyAppearanceDeepLink, isLegacyModelSettingsDeepLink, resolveSettingsSearchEntry } from './settingsSearchCatalog';
import { SettingsCard, SettingsPageScope, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { SettingsSearchNavigationContext } from './SettingsSearchNavigation';
import { SettingsSearchReplaceContext } from './settingsSearchContext';
import {
  MEMORY_ENTRIES_PANEL,
  MEMORY_ENTRIES_PARAMS,
  readMemoryEntriesEntry,
  readMemoryEntriesTask,
} from './memoryEntriesRoute';
import type { SettingsSearchContext } from './settingsSearchTypes';
import { useSettingsTarget } from './settingsTarget';
import { isProviderCardVisible } from './imBotVisibility';
import type { SlackHookView } from '../../../shared/hookControlIpc';
import { useSettingsSectionTarget } from './useSettingsSectionTarget';
import { SettingsSubpageBackContext, useSettingsEscape } from './useSettingsEscape';
import { UserProfileCard } from './UserProfileCard';
import { NotificationSection } from './NotificationSection';
import { AwayFromComputerSection } from './AwayFromComputerSection';
import { WindowBehaviorSection } from './WindowBehaviorSection';
import { ComposerSendShortcutSection } from './ComposerSendShortcutSection';
import { DefaultNewTaskWorkingDirSection } from './DefaultNewTaskWorkingDirSection';
import { TaskEditorSection } from './TaskEditorSection';
import { LanguageSection } from './LanguageSection';
import { LogoutSection } from './LogoutSection';
import { ImBotSection, isImBotSettingsApp, isImBotSettingsGroup, type ImBotSettingsApp, type ImBotSettingsGroup } from './ImBotSection';
import { TerminalShellSection } from './TerminalShellSection';
import { LinkOpenSection } from './LinkOpenSection';
import { TipsSection } from './TipsSection';
import { ExperimentalSection } from './ExperimentalSection';
import { GitSafetySection } from './GitSafetySection';
import { HelpAssistantPanel } from './HelpAssistantPanel';
import { NewChatDefaultPermissionSection } from './NewChatDefaultPermissionSection';
import { AgentResourceSection } from './AgentResourceSection';
import { CollaborationSection } from './CollaborationSection';
import { FirstRunGuideSection } from './FirstRunGuideSection';
import { SetupMigrationSection } from './SetupMigrationSection';
import { useAuth } from '@/contexts/AuthContext';
import { useLocale } from '@/hooks/useLocale';
import { useWallpaperSettings } from '@/hooks/useWallpaperSettings';
import { isSceneWallpaper } from '@/lib/wallpaper';
import { isCustomWallpaperVideo } from '../../../shared/appearanceSettings';
import { getLastWorkingDir, subscribeToLastWorkingDir } from '@/state/lastWorkingDir';
import { BotsGlobalSettingsSection } from '@/features/bots/BotsGlobalSettingsSection';
import { canAccessBillingSettings } from './billingVisibility';
import { canAccessUsageSettings } from './usageVisibility';
import { CURRENT_CINDY_REGION } from '../../../shared/brandRegion';
import { useVoiceInputModelSelection } from '@/hooks/useVoiceInputModelSelection';
import { useVoiceSpeakerFilterStatus } from '@/hooks/useVoiceSpeakerFilterStatus';
import { getVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { getAgentIslandEnabled, getAgentIslandLiveActivity, getAgentIslandSoundSettings, isAgentIslandSupported, loadAgentIslandLiveActivitySupport, subscribeAgentIslandSettings } from '@/hooks/useAgentIslandSettings';
import { useCloudInstanceAccess } from '@/features/cloud-settings/CloudInstanceAccess';
import { useMenubarSetting } from '@/hooks/useMenubarSetting';
import { hasCachedSmartRoutes } from '@/features/model-groups/modelGroupsClient';

const VoiceInputSection = lazy(() => import('./VoiceInputSection').then(module => ({ default: module.VoiceInputSection })));
const AppearanceSection = lazy(() => import('./AppearanceSection').then(module => ({ default: module.AppearanceSection })));
const ProvidersSection = lazy(() => import('./ProvidersSection').then(module => ({ default: module.ProvidersSection })));
const McpServersSection = lazy(() => import('./McpServersSection').then(module => ({ default: module.McpServersSection })));
const RemoteControlSection = lazy(() => import('./RemoteControlSection').then(module => ({ default: module.RemoteControlSection })));
const LocalAgentSection = lazy(() => import('./LocalAgentSection').then(module => ({ default: module.LocalAgentSection })));
const SharedTaskDialog = lazy(() => import('@/features/device-link/SharedTaskDialog').then(module => ({ default: module.SharedTaskDialog })));
const KeyboardShortcutsSection = lazy(() => import('./KeyboardShortcutsSection').then(module => ({ default: module.KeyboardShortcutsSection })));
const AgentIslandSection = lazy(() => import('./AgentIslandSection').then(module => ({ default: module.AgentIslandSection })));
const AboutSection = lazy(() => import('./AboutSection').then(module => ({ default: module.AboutSection })));
const WorktreeRecycleCard = lazy(() => import('./WorktreeRecycleCard').then(module => ({ default: module.WorktreeRecycleCard })));
const StorageManagementCard = lazy(() => import('./StorageManagementCard').then(module => ({ default: module.StorageManagementCard })));
const UserPromptSection = lazy(() => import('./UserPromptSection').then(module => ({ default: module.UserPromptSection })));
const MemorySection = lazy(() => import('./MemorySection').then(module => ({ default: module.MemorySection })));
const CompactionSection = lazy(() => import('./CompactionSection').then(module => ({ default: module.CompactionSection })));
const MemoryEntriesPanel = lazy(() => import('./MemoryEntriesPanel').then(module => ({ default: module.MemoryEntriesPanel })));
const StreamFadeSection = lazy(() => import('./StreamFadeSection').then(module => ({ default: module.StreamFadeSection })));
const SessionImportSection = lazy(() => import('./SessionImportSection').then(module => ({ default: module.SessionImportSection })));
const HelpSection = lazy(() => import('./HelpSection').then(module => ({ default: module.HelpSection })));
const PiPackagesSection = lazy(() => import('./PiPackagesSection').then(module => ({ default: module.PiPackagesSection })));
const BuiltinToolsSection = lazy(() => import('./BuiltinToolsSection').then(module => ({ default: module.BuiltinToolsSection })));
const ComputerUseSection = lazy(() => import('./ComputerUseSection').then(module => ({ default: module.ComputerUseSection })));
const SettingsCatalogPanel = lazy(() => import('./SettingsCatalogPanel').then(module => ({ default: module.SettingsCatalogPanel })));
const BillingSettingsSection = lazy(() => import('@/features/billing/BillingPage').then(module => ({ default: module.BillingSettingsSection })));
const UsageHistorySection = lazy(() => import('./usage/UsageHistorySection').then(module => ({ default: module.UsageHistorySection })));
const PluginSettingsFields = lazy(() => import('./PluginSettingsSection').then(module => ({ default: module.PluginSettingsFields })));
const PluginUiView = lazy(() => import('@/cindy-brain/PluginUiView').then(module => ({ default: module.PluginUiView })));

const DEFAULT_SETTINGS_MENU_WIDTH = 260;
const piPanelId = 'settings-panel-pi-extensions';
const settingsViewportClass = 'flex h-full min-h-0 min-w-0 flex-1 flex-col pl-4 pr-6 [scrollbar-gutter:stable]';
const settingsPanelClass = 'mx-auto w-full min-w-0 max-w-[920px] px-1';

const subscribeVoiceSettings = (onChange: () => void) => window.electronAPI.voiceInput.onDataChanged(onChange);
const getVoiceRefinementEnabled = () => getVoiceInputSettings().refinementEnabled;
const getAgentIslandSoundEnabled = () => getAgentIslandSoundSettings().enabled;

interface SettingsOutletContext {
  sidebarWidth?: number;
  pluginSettings?: readonly InstalledGhost[];
}
const NO_PLUGIN_SETTINGS: readonly InstalledGhost[] = [];

function safeSettingsReturnPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')
    || value.includes('\\') || /[\t\n\r]/.test(value)) return undefined;
  try {
    const path = decodeURI(new URL(value, 'https://settings.invalid').pathname);
    return path.toLowerCase().startsWith('/settings') ? undefined : value;
  } catch {
    return undefined;
  }
}

export function SettingsView() {
  const { mode, dataOwnerId } = useAuth();
  return <SettingsViewContent key={`${mode}:${dataOwnerId ?? 'none'}`} />;
}

interface OfficialImCardsVisible {
  wecom: boolean;
  dingtalk: boolean;
  taptap: boolean;
}

const HIDDEN_OFFICIAL_IM_CARDS: OfficialImCardsVisible = { wecom: false, dingtalk: false, taptap: false };

function officialImCardsVisible(hook: SlackHookView | undefined): OfficialImCardsVisible {
  return {
    wecom: isProviderCardVisible(hook?.wecom),
    dingtalk: isProviderCardVisible(hook?.dingtalk),
    taptap: isProviderCardVisible(hook?.taptap),
  };
}

function useOfficialImVisible(mode: SettingsSearchContext['mode']) {
  const { api } = useSettingsTarget();
  const [visible, setVisible] = useState(HIDDEN_OFFICIAL_IM_CARDS);
  useEffect(() => {
    const { hookControl } = api;
    if (mode !== 'cloud' || !hookControl) return;
    let acceptSnapshot = true;
    const unsubscribe = hookControl.onStatusChanged((hook) => {
      acceptSnapshot = false;
      setVisible(officialImCardsVisible(hook));
    });
    void hookControl.get().catch(() => null).then((snapshot) => {
      if (acceptSnapshot) setVisible(officialImCardsVisible(snapshot?.hook));
    });
    return () => {
      acceptSnapshot = false;
      unsubscribe();
    };
  }, [api, mode]);
  return visible;
}

function SettingsViewContent() {
  const { locale } = useLocale();
  const { wallpaperId, customWallpaperUrl } = useWallpaperSettings();
  const wallpaperMotionAvailable = isSceneWallpaper(wallpaperId) ||
    (wallpaperId === 'custom' && isCustomWallpaperVideo(customWallpaperUrl));
  const voiceModelSelection = useVoiceInputModelSelection();
  const { status: speakerFilterStatus } = useVoiceSpeakerFilterStatus(
    Boolean(window.electronAPI?.voiceInput?.speakerFilter),
  );
  const voiceRefinementEnabled = useSyncExternalStore(subscribeVoiceSettings, getVoiceRefinementEnabled);
  const agentIslandEnabled = useSyncExternalStore(subscribeAgentIslandSettings, getAgentIslandEnabled);
  const agentIslandSoundEnabled = useSyncExternalStore(subscribeAgentIslandSettings, getAgentIslandSoundEnabled);
  const agentIslandLiveActivity = useSyncExternalStore(subscribeAgentIslandSettings, getAgentIslandLiveActivity);
  const agentIslandSupported = isAgentIslandSupported();
  const [agentIslandLiveActivitySupported, setAgentIslandLiveActivitySupported] = useState(false);
  const [orcaPeerCollabAvailable, setOrcaPeerCollabAvailable] = useState(false);
  useEffect(() => {
    const api = window.electronAPI?.orcaPeerCollab;
    if (!api?.getSettings) {
      setOrcaPeerCollabAvailable(false);
      return;
    }
    let cancelled = false;
    void api.getSettings().then((view) => {
      if (!cancelled) setOrcaPeerCollabAvailable(view?.envMode === 'on');
    }).catch(() => {
      if (!cancelled) setOrcaPeerCollabAvailable(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (!agentIslandSupported) return;
    let cancelled = false;
    void loadAgentIslandLiveActivitySupport().then((supported) => {
      if (!cancelled) setAgentIslandLiveActivitySupported(supported);
    });
    return () => {
      cancelled = true;
    };
  }, [agentIslandSupported]);
  const navigate = useNavigate();
  const outletContext = useOutletContext<SettingsOutletContext | null>();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigationType = useNavigationType();
  const readReturn = () => ({
    key: location.key,
    to: safeSettingsReturnPath(location.state?.returnTo),
    state: location.state?.returnState as unknown,
    owner: (location.state?.returnOwner as DataOwnerGeneration | undefined) ?? getDataOwnerGeneration(),
  });
  const [openedReturn, setOpenedReturn] = useState(readReturn);
  const sameEntry = openedReturn.key === location.key || (navigationType === 'REPLACE'
    && location.state?.settingsReturnKey === openedReturn.key);
  const savedReturn = sameEntry ? openedReturn : readReturn();
  if (!sameEntry) setOpenedReturn(savedReturn);
  const latestLocationKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    latestLocationKey.current = location.key;
    return () => { latestLocationKey.current = null; };
  }, [location.key]);
  const replaceSettingsSearch = useCallback((next: URLSearchParams) => {
    setSearchParams(next, savedReturn.to ? {
      replace: true, state: { ...location.state, settingsReturnKey: savedReturn.key },
    } : { replace: true });
  }, [location.state, savedReturn, setSearchParams]);
  const [isTabPending, startTransition] = useTransition();
  const { t } = useTranslation();
  const [searchActivation, setSearchActivation] = useState(0);
  const { mode, dataOwnerId, user } = useAuth();
  const officialImVisible = useOfficialImVisible(mode);
  const officialWecomVisible = officialImVisible.wecom;
  const officialDingtalkVisible = officialImVisible.dingtalk;
  const officialTaptapVisible = officialImVisible.taptap;
  const canAccessCloudInstances = useCloudInstanceAccess() === 'allowed';
  const managedCloudInstance = window.electronAPI?.hostSettings?.hostOwned === true;
  const menuWidth = outletContext?.sidebarWidth ?? DEFAULT_SETTINGS_MENU_WIDTH;
  const isMac = window.electronAPI?.platform === 'darwin';
  const isLocalMac = isMac && window.electronAPI?.hostClientMode !== true;
  const linuxTrayCard = useMenubarSetting(window.electronAPI?.platform === 'linux');
  const [helpAssistantOpen, setHelpAssistantOpen] = useState(false);
  const workingDir = useSyncExternalStore(
    subscribeToLastWorkingDir,
    getLastWorkingDir,
    getLastWorkingDir,
  );
  const rawTab = searchParams.get('tab');
  const rawSection = searchParams.get('section');
  const pluginSettings = outletContext?.pluginSettings ?? NO_PLUGIN_SETTINGS;
  const pluginPages = useMemo(() => buildPluginSettingsPages(pluginSettings), [pluginSettings]);
  const pluginSearchDocuments = useMemo(() => buildPluginSettingsSearchDocuments(pluginPages, t('pluginUi.settings')), [pluginPages, t]);
  const selectedPluginPage = rawTab === 'ghosts' ? pluginPages.find(page =>
    page.instanceId === searchParams.get('plugin') && (page.contributionId ?? '') === (searchParams.get('pluginView') ?? '')) : undefined;
  const selectedPluginFields = useMemo(() => selectedPluginPage && !selectedPluginPage.viewId
    ? getApprovedGhostHostUi(selectedPluginPage.ghost)?.settings : undefined, [selectedPluginPage]);
  const canAccessBilling = canAccessBillingSettings({
    mode,
    membershipKind: user?.membershipKind ?? null,
  });
  const shouldRedirectLegacyPluginTabs = rawTab === 'api-keys' || rawTab === 'connections';
  const canAccessUsage = canAccessUsageSettings({ mode });

  const activeTab = useMemo<SettingsTab>(() => {
    const raw = rawTab;
    if (raw === 'remote' || raw === 'devices') return 'remote-control';
    if (raw === 'feishu-bot' || raw === 'slack-bot') return 'im-bot';
    if (raw === 'tina') return 'im-bot';
    if (raw === 'task-management') return 'storage';
    if (raw === 'billing' && !canAccessBilling) return 'general';
    if (raw === 'usage' && !canAccessUsage) return 'general';
    if (raw === 'agent-island' && !isMac) return 'general';
    if (isLegacyAppearanceDeepLink(raw, rawSection)) return 'appearance';
    if (isLegacyModelSettingsDeepLink(raw, rawSection)) return 'model-groups';
    return isSettingsTab(raw) ? raw : 'general';
  }, [canAccessBilling, canAccessUsage, isMac, rawSection, rawTab]);
  const previousTabRef = useRef(activeTab);
  useEffect(() => {
    if (rawTab !== 'task-management') return;
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'storage');
    if (!next.has('section')) next.set('section', 'task-management');
    startTransition(() => replaceSettingsSearch(next));
  }, [rawTab, searchParams, replaceSettingsSearch]);
  const refreshVoiceModelSelection = voiceModelSelection.refresh;
  useEffect(() => {
    if (previousTabRef.current !== activeTab && activeTab === 'voice-input') {
      void refreshVoiceModelSelection();
    }
    previousTabRef.current = activeTab;
  }, [activeTab, refreshVoiceModelSelection]);
  const piExtensionsPanelOpen =
    activeTab === 'general' &&
    (rawTab === 'pi-extensions' || searchParams.get('openPanel') === 'pi-extensions');

  const memoryPanelOpen =
    activeTab === 'personalization' && searchParams.get('openPanel') === MEMORY_ENTRIES_PANEL;
  const memoryPanelTask = useMemo(() => readMemoryEntriesTask(searchParams), [searchParams]);
  const memoryPanelEntry = useMemo(() => readMemoryEntriesEntry(searchParams), [searchParams]);
  const memoryBackRef = useRef<(() => Promise<boolean>) | null>(null);
  const memoryLeaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const promptGuardRef = useRef({ dirty: false, pending: false });
  const { confirm } = useConfirmDialog();
  const afterMemoryPanelLeave = useCallback(async (run: () => void, leavesPrompt = true) => {
    if (promptGuardRef.current.pending) return;
    promptGuardRef.current.pending = true;
    try {
      const leave = memoryLeaveRef.current;
      if (leave && !(await leave())) return;
      if (leavesPrompt && activeTab === 'personalization' && !memoryPanelOpen && promptGuardRef.current.dirty) {
        const input = settingsRootRef.current?.querySelector('textarea');
        const start = input?.selectionStart, end = input?.selectionEnd;
        input?.focus({ preventScroll: true });
        const discard = await confirm({
          title: t('bots.memory.unsavedTitle'), description: t('bots.remoteSettings.leaveDescription'),
          confirmText: t('bots.memory.discard'), cancelText: t('bots.memory.continueEditing'),
        });
        if (!discard) {
          if (input?.isConnected && start != null && end != null) { input.setSelectionRange(start, end); if (!deferMenuFocusToConfirmation(input)) input.focus({ preventScroll: true }); }
          return;
        }
        promptGuardRef.current.dirty = false;
      }
      if (latestLocationKey.current === location.key) run();
    } finally { promptGuardRef.current.pending = false; }
  }, [activeTab, confirm, location.key, memoryPanelOpen, t]);

  useEffect(() => {
    if (rawTab !== 'billing' || canAccessBilling) return;
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    next.delete('intent');
    startTransition(() => replaceSettingsSearch(next));
  }, [canAccessBilling, rawTab, searchParams, replaceSettingsSearch]);

  useEffect(() => {
    if (rawTab !== 'cindy-make') return;
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    startTransition(() => replaceSettingsSearch(next));
  }, [rawTab, searchParams, replaceSettingsSearch]);

  const activeImGroupRaw = activeTab === 'im-bot' ? searchParams.get('imGroup') : null;
  const activeImBotGroup: ImBotSettingsGroup | null = isImBotSettingsGroup(activeImGroupRaw)
    ? activeImGroupRaw
    : null;
  const activeImAppRaw = activeTab === 'im-bot' ? searchParams.get('imApp') : null;
  const imBotTargetApp: ImBotSettingsApp | null = isImBotSettingsApp(activeImAppRaw)
    ? activeImAppRaw
    : null;
  const imBotTargetConnectionId: string | null = activeTab === 'im-bot' ? searchParams.get('imConn') : null;
  const imBotTargetGroup: ImBotSettingsGroup | null =
    activeTab === 'im-bot'
      ? (activeImBotGroup ?? (searchParams.get('tab') === 'feishu-bot' ? 'personal' : null))
      : null;
  const consumeImBotTarget = useCallback(() => {
    if (!searchParams.has('imApp') && !searchParams.has('imGroup') && !searchParams.has('imConn')) return;
    const next = new URLSearchParams(searchParams);
    next.delete('imApp');
    next.delete('imGroup');
    next.delete('imConn');
    startTransition(() => replaceSettingsSearch(next));
  }, [searchParams, replaceSettingsSearch]);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const [contentScrollEl, setContentScrollEl] = useState<HTMLDivElement | null>(null);
  const attachContentScrollRef = useCallback((node: HTMLDivElement | null) => {
    contentScrollRef.current = node;
    setContentScrollEl(node);
  }, []);
  useLayoutEffect(() => {
    if (contentScrollRef.current) contentScrollRef.current.scrollTop = 0;
  }, [activeTab, memoryPanelOpen, selectedPluginPage?.id]);

  const pendingTabRef = useRef<SettingsTab | null>(null);
  useEffect(() => {
    if (!isTabPending) pendingTabRef.current = null;
  }, [isTabPending]);

  const navigateToTab = useCallback(
    (tab: SettingsTab) => afterMemoryPanelLeave(() => {
      const staysOnTab = tab === activeTab && !piExtensionsPanelOpen && !memoryPanelOpen && !searchParams.has('plugin');
      if (staysOnTab && !isTabPending) return;
      const next = new URLSearchParams(searchParams);
      if (!staysOnTab) {
        next.delete('openPanel');
        for (const key of MEMORY_ENTRIES_PARAMS) next.delete(key);
        next.delete('ghost');
        next.delete('panel');
        next.delete('imGroup');
        next.delete('imApp');
        next.delete('imConn');
        next.delete('section');
        next.delete('plugin');
        next.delete('pluginView');
        next.delete('connect');
        next.delete('wizard');
        next.delete('intent');
        next.delete('route');
        next.delete('buddyDevice');
        if (tab === 'general') {
          next.delete('tab');
        } else {
          next.set('tab', tab);
        }
      }
      pendingTabRef.current = tab;
      startTransition(() => replaceSettingsSearch(next));
    }, tab !== 'personalization'),
    [activeTab, afterMemoryPanelLeave, isTabPending, memoryPanelOpen, piExtensionsPanelOpen, searchParams, replaceSettingsSearch],
  );

  const handleSelectSidebarTab = useCallback(
    (tab: SettingsTab) => {
      const onSmartRouting =
        activeTab === 'model-groups' || (isTabPending && pendingTabRef.current === 'model-groups');
      const targetTab: SettingsTab =
        tab === 'providers' && (onSmartRouting || (activeTab !== 'providers' && hasCachedSmartRoutes()))
          ? 'model-groups'
          : tab;
      navigateToTab(targetTab);
    },
    [activeTab, isTabPending, navigateToTab],
  );

  const handleProviderRoutingChange = useCallback(
    (next: boolean) => navigateToTab(next ? 'model-groups' : 'providers'),
    [navigateToTab],
  );

  const selectPluginPage = useCallback((page: PluginSettingsPage, sectionId?: string) => {
    const next = new URLSearchParams();
    next.set('tab', 'ghosts'); next.set('plugin', page.instanceId);
    if (page.contributionId) next.set('pluginView', page.contributionId);
    if (sectionId) next.set('section', sectionId);
    startTransition(() => replaceSettingsSearch(next));
  }, [replaceSettingsSearch]);

  const handleSelectSearchResult = useCallback(
    ({ tab, sectionId }: { tab: SettingsTab; sectionId: string }) => afterMemoryPanelLeave(() => {
      setSearchActivation((value) => value + 1);
      const pluginResult = pluginSearchDocuments.find(document => document.entry.id === sectionId);
      if (tab === 'ghosts' && pluginResult) { selectPluginPage(pluginResult.page, sectionId); return; }
      const next = new URLSearchParams(searchParams);
      for (const key of ['openPanel', ...MEMORY_ENTRIES_PARAMS, 'ghost', 'panel', 'imGroup', 'imApp', 'imConn', 'connect', 'wizard', 'intent', 'route', 'plugin', 'pluginView']) {
        next.delete(key);
      }
      if (tab === 'general') next.delete('tab');
      else next.set('tab', tab);
      next.set('section', sectionId);
      startTransition(() => replaceSettingsSearch(next));
    }, tab !== 'personalization'),
    [afterMemoryPanelLeave, searchParams, replaceSettingsSearch, pluginSearchDocuments, selectPluginPage],
  );

  const handleOpenPiExtensions = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    next.delete('section');
    next.set('openPanel', 'pi-extensions');
    startTransition(() => replaceSettingsSearch(next));
  }, [searchParams, replaceSettingsSearch]);

  const handleClosePiExtensions = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    next.delete('openPanel');
    startTransition(() => replaceSettingsSearch(next));
  }, [searchParams, replaceSettingsSearch]);

  const handleOpenMemoryPanel = useCallback(() => afterMemoryPanelLeave(() => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'personalization');
    next.set('openPanel', MEMORY_ENTRIES_PANEL);
    next.delete('section');
    for (const key of MEMORY_ENTRIES_PARAMS) next.delete(key);
    startTransition(() => replaceSettingsSearch(next));
  }), [afterMemoryPanelLeave, searchParams, replaceSettingsSearch]);

  const handleMemoryPanelBack = useCallback(async () => {
    if (await memoryBackRef.current?.() || latestLocationKey.current !== location.key) return;
    const next = new URLSearchParams(searchParams);
    next.delete('openPanel');
    for (const key of MEMORY_ENTRIES_PARAMS) next.delete(key);
    startTransition(() => replaceSettingsSearch(next));
  }, [location.key, searchParams, replaceSettingsSearch]);

  const exitSettings = useCallback(
    () => afterMemoryPanelLeave(() => {
      if (savedReturn.to && isDataOwnerGenerationCurrent(savedReturn.owner)) {
        navigate(savedReturn.to, { replace: true, state: savedReturn.state });
      } else {
        navigate('/');
      }
    }),
    [afterMemoryPanelLeave, navigate, savedReturn],
  );
  const settingsRootRef = useRef<HTMLDivElement | null>(null);

  const handleSettingsEscape = useCallback(() => {
    if (piExtensionsPanelOpen) handleClosePiExtensions();
    else if (memoryPanelOpen) void handleMemoryPanelBack();
    else exitSettings();
  }, [exitSettings, handleClosePiExtensions, handleMemoryPanelBack, memoryPanelOpen, piExtensionsPanelOpen]);
  const subpageBack = useSettingsEscape(settingsRootRef, !helpAssistantOpen, handleSettingsEscape);

  useEffect(() => {
    if (activeTab !== 'help') {
      setHelpAssistantOpen(false);
      return;
    }
    if (searchParams.get('openPanel') !== 'help') return;
    setHelpAssistantOpen(true);
    const next = new URLSearchParams(searchParams);
    next.delete('openPanel');
    startTransition(() => replaceSettingsSearch(next));
  }, [activeTab, searchParams, replaceSettingsSearch]);

  const visibleTabIds = useMemo(
    () =>
      TAB_IDS.filter(
        (tabId) =>
          (isMac || tabId !== 'agent-island') &&
          (canAccessBilling || tabId !== 'billing') &&
          (canAccessUsage || tabId !== 'usage'),
      ),
    [canAccessBilling, canAccessUsage, isMac],
  );
  const waylandGlobalShortcutsJson = useSyncExternalStore(subscribeAppShortcuts, () =>
    JSON.stringify(
      typeof getWaylandGlobalShortcutsStatus === 'function'
        ? getWaylandGlobalShortcutsStatus()
        : EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
    ),
  );
  const waylandGlobalShortcuts = useMemo(
    () => JSON.parse(waylandGlobalShortcutsJson) as WaylandGlobalShortcutsStatus,
    [waylandGlobalShortcutsJson],
  );
  const searchContext = useMemo<SettingsSearchContext>(() => ({
    locale,
    wallpaperMotionAvailable,
    region: CURRENT_CINDY_REGION,
    mode,
    membershipKind: user?.membershipKind ?? null,
    platform: window.electronAPI?.platform ?? '',
    linuxX11: getAppShortcutLinuxX11(),
    osRelease: window.electronAPI?.osRelease,
    supportsBetaUpdateChannel: window.electronAPI?.supportsBetaUpdateChannel,
    hostClientMode: window.electronAPI?.hostClientMode,
    hostSwitchOffered: !!window.electronAPI?.hostSwitch,
    unattendedService: window.electronAPI?.unattendedService
      ? (window.electronAPI.unattendedService.active ? 'active' : 'available') : undefined,
    linuxTrayCardAvailable: linuxTrayCard.available,
    officialWecomVisible,
    officialDingtalkVisible,
    officialTaptapVisible,
    voiceRefinementEnabled,
    voiceGlobalShortcutSupported: window.electronAPI?.voiceInput?.supportsGlobalShortcut,
    waylandGlobalShortcuts: {
      isWayland: waylandGlobalShortcuts.isWayland,
      portalAvailable: waylandGlobalShortcuts.portalAvailable,
      ...(waylandGlobalShortcuts.unavailableReason
        ? { unavailableReason: waylandGlobalShortcuts.unavailableReason }
        : {}),
      ...(waylandGlobalShortcuts.isHyprland !== undefined
        ? { isHyprland: waylandGlobalShortcuts.isHyprland }
        : {}),
    },
    speakerFilter: speakerFilterStatus ? {
      supported: speakerFilterStatus.supported, enrolled: speakerFilterStatus.enrolled,
    } : undefined,
    agentIsland: {
      enabled: agentIslandEnabled,
      supported: agentIslandSupported,
      soundEnabled: agentIslandSoundEnabled,
      liveActivitySupported: agentIslandLiveActivitySupported,
      liveActivity: agentIslandLiveActivity,
    },
    voiceInput: voiceModelSelection.ready && voiceModelSelection.selection ? {
      serviceMode: voiceModelSelection.selection.serviceMode,
      asrProvider: voiceModelSelection.selection.asrProvider,
    } : undefined,
    canAccessCloudInstances,
    managedCloudInstance,
    orcaPeerCollabAvailable,
  }), [locale, wallpaperMotionAvailable, mode, user?.membershipKind, officialWecomVisible, officialDingtalkVisible, officialTaptapVisible, linuxTrayCard.available, waylandGlobalShortcuts.isWayland, waylandGlobalShortcuts.portalAvailable, waylandGlobalShortcuts.unavailableReason, waylandGlobalShortcuts.isHyprland, voiceModelSelection.ready, voiceModelSelection.selection, voiceRefinementEnabled, speakerFilterStatus?.supported, speakerFilterStatus?.enrolled, agentIslandEnabled, agentIslandSupported, agentIslandSoundEnabled, agentIslandLiveActivitySupported, agentIslandLiveActivity, canAccessCloudInstances, managedCloudInstance, orcaPeerCollabAvailable]);
  const requestedEntry = selectedPluginPage
    ? pluginSearchDocuments.find(document => document.page.id === selectedPluginPage.id && document.entry.id === rawSection)?.entry ?? null
    : resolveSettingsSearchEntry(activeTab, searchParams.get('section'));
  const searchEntry = piExtensionsPanelOpen || memoryPanelOpen || (requestedEntry?.isVisible && !requestedEntry.isVisible(searchContext))
    ? null : requestedEntry;
  const searchNavigation = useMemo(() => ({ entry: searchEntry, activation: searchActivation }), [searchEntry, searchActivation]);
  useSettingsSectionTarget(searchEntry?.targetId ?? null, contentScrollEl, searchParams.toString() + ':' + searchActivation, searchEntry?.fallbackTargetId);

  if (shouldRedirectLegacyPluginTabs) {
    return <Navigate to="/settings?tab=ghosts" replace />;
  }

  return (
    <SettingsSubpageBackContext.Provider value={subpageBack}>
    <SettingsSearchReplaceContext.Provider value={replaceSettingsSearch}>
    <SettingsSearchNavigationContext.Provider value={searchNavigation}>
    <div
      ref={settingsRootRef}
      className="h-full w-full overflow-hidden bg-[var(--settings-bg)]"
      role="main"
      aria-label={t('settings.title')}
    >
      <div className="flex h-full min-h-0 w-full justify-start pb-5 max-sm:flex-col">
        <SettingsSidebar title={t('settings.title')} width={menuWidth} onBack={exitSettings}>
          <SettingsSidebarNav
            requestedQuery={searchParams.get('query') ?? ''}
            tabIds={visibleTabIds}
            searchContext={searchContext}
            activeTab={activeTab === 'model-groups' ? 'providers' : activeTab}
            activePanelId={piExtensionsPanelOpen ? piPanelId : undefined}
            onSelectTab={handleSelectSidebarTab}
            onSelectSearchResult={handleSelectSearchResult}
            pluginPages={pluginPages}
            pluginSearchDocuments={pluginSearchDocuments}
            selectedPluginPage={selectedPluginPage?.id}
            onSelectPluginPage={(page) => void afterMemoryPanelLeave(() => selectPluginPage(page))}
          />
        </SettingsSidebar>

        <Suspense fallback={<div role="status" className="px-4 py-6 text-sm text-[var(--text-secondary)]">{t('ccAgent.common.loading')}</div>}>
        <Activity mode={piExtensionsPanelOpen ? 'hidden' : 'visible'}>
        <div
          ref={attachContentScrollRef}
          className={cn(
            settingsViewportClass,
            activeTab === 'import' || activeTab === 'ghosts' && !selectedPluginFields || activeTab === 'providers' || activeTab === 'model-groups'
              ? 'overflow-hidden'
              : 'overflow-y-auto',
          )}
        >
          <div
            key={`${activeTab === 'model-groups' ? 'providers' : activeTab}:${selectedPluginPage?.id ?? (memoryPanelOpen ? 'memory' : 'root')}`}
            className={cn(
              settingsPanelClass,
              (activeTab === 'providers' || activeTab === 'model-groups') && 'max-w-[1200px]',
              activeTab === 'import' || activeTab === 'ghosts' || activeTab === 'providers' || activeTab === 'model-groups'
                ? 'h-full min-h-0'
                : 'pb-32',
              activeTab === 'ghosts' && 'max-w-none px-0',
            )}
          >
            {activeTab === 'general' && (
              <div
                role="tabpanel"
                id={generalSettings.general.targetId}
                aria-labelledby="settings-tab-general"
                className="flex flex-col gap-9"
              >
                <section id={generalSettings.user.targetId} aria-label={t(generalSettings.user.titleKey)}>
                  <UserProfileCard />
                </section>

                <section id={generalSettings.language.targetId} aria-label={t(generalSettings.language.titleKey)}>
                  <LanguageSection />
                </section>

                <section
                  id={generalSettings.notifications.targetId}
                  aria-label={t(generalSettings.notifications.titleKey)}
                >
                  <NotificationSection />
                </section>

                {!managedCloudInstance && (
                  <section
                    id={generalSettings.windowBehavior.targetId}
                    aria-label={t(generalSettings.windowBehavior.titleKey)}
                  >
                    <WindowBehaviorSection />
                  </section>
                )}

                {!managedCloudInstance && (
                  <section
                    id={generalSettings.awayFromComputer.targetId}
                    aria-label={t(generalSettings.awayFromComputer.titleKey)}
                  >
                    <AwayFromComputerSection />
                  </section>
                )}

                <section
                  id={generalSettings.composer.targetId}
                  aria-label={t(generalSettings.composer.titleKey)}
                >
                  <ComposerSendShortcutSection />
                </section>

                <section
                  id={generalSettings.defaultNewTaskWorkingDir.targetId}
                  aria-label={t(generalSettings.defaultNewTaskWorkingDir.titleKey)}
                >
                  <DefaultNewTaskWorkingDirSection ownerId={dataOwnerId} />
                </section>

                {isLocalMac && (
                  <section
                    id={generalSettings.taskEditor.targetId}
                    aria-label={t(generalSettings.taskEditor.titleKey)}
                  >
                    <TaskEditorSection ownerId={dataOwnerId} />
                  </section>
                )}

                <section
                  id={generalSettings.bots.targetId}
                  aria-label={t(generalSettings.bots.titleKey)}
                >
                  <BotsGlobalSettingsSection />
                </section>

                <section
                  id={generalSettings.collaboration.targetId}
                  aria-label={t(generalSettings.collaboration.titleKey)}
                >
                  <CollaborationSection />
                </section>

                <section id={generalSettings.newChatPermission.targetId}
                  aria-label={t(generalSettings.newChatPermission.titleKey)}>
                  <NewChatDefaultPermissionSection />
                </section>

                <section
                  id={generalSettings.agentResource.targetId}
                  aria-label={t(generalSettings.agentResource.titleKey)}
                >
                  <AgentResourceSection />
                </section>

                <section id={generalSettings.gitSafety.targetId} aria-label={t(generalSettings.gitSafety.titleKey)}>
                  <GitSafetySection />
                </section>

                <section id={generalSettings.piExtensions.targetId} aria-label={t('settings.piPackages.title')}>
                  <SettingsSection title={t('settings.piPackages.title')}>
                    <SettingsCard>
                      <SettingsRow data-setting-id={generalSettings.piExtensions.id}
                        title={t('settings.piPackages.manageLabel')}
                        hint={t('settings.piPackages.entryDescription')}
                        chevron
                        onClick={handleOpenPiExtensions}
                      />
                    </SettingsCard>
                  </SettingsSection>
                </section>

                <section id={generalSettings.firstRunGuide.targetId} aria-label={t(generalSettings.firstRunGuide.titleKey)}>
                  <FirstRunGuideSection />
                </section>

                <section id="settings-setup-migration" aria-label={t('setupMigration.settings.title')}>
                  <SetupMigrationSection />
                </section>

                <section id={generalSettings.experimental.targetId} aria-label={t(generalSettings.experimental.titleKey)}>
                  <ExperimentalSection />
                </section>

                <section aria-label={t('settings.sections.logout')}>
                  <LogoutSection />
                </section>
              </div>
            )}

            {activeTab === 'billing' && (
              <div
                role="tabpanel"
                id={billingSettings.billing.targetId}
                aria-labelledby="settings-tab-billing"
              >
                <section aria-label={t(billingSettings.billing.sectionKey)}>
                  <BillingSettingsSection
                    key={`billing:${dataOwnerId ?? 'none'}`}
                    accountId={dataOwnerId}
                    accountName={user?.name ?? null}
                    accountEmail={user?.email ?? null}
                  />
                </section>
              </div>
            )}

            {activeTab === 'usage' && (
              <div role="tabpanel" id={usageHistorySettings.usage.targetId} aria-labelledby="settings-tab-usage">
                <section aria-label={t(usageHistorySettings.usage.titleKey)}>
                  <UsageHistorySection />
                </section>
              </div>
            )}

            {activeTab === 'appearance' && (
              <div
                role="tabpanel"
                id={appearanceSettings.appearance.targetId}
                aria-labelledby="settings-tab-appearance"
                className="flex flex-col gap-9"
              >
                <section aria-label={t('settings.sections.appearance')}>
                  <AppearanceSection />
                </section>
                <section id={appearanceSettings.streamFade.targetId} className="pb-[18px]" aria-label={t(appearanceSettings.streamFade.titleKey)}>
                  <StreamFadeSection />
                </section>
              </div>
            )}

            {activeTab === 'personalization' && (
              <div
                role="tabpanel"
                id={personalizationSettings.personalization.targetId}
                aria-labelledby="settings-tab-personalization"
              >
                {memoryPanelOpen ? (
                  <MemoryEntriesPanel
                    initialTask={memoryPanelTask}
                    initialEntry={memoryPanelEntry}
                    onBack={() => void handleMemoryPanelBack()}
                    backRef={memoryBackRef}
                    leaveRef={memoryLeaveRef}
                  />
                ) : (
                <SettingsSection variant="page" title={t('settings.personalization.title')}>
                  <section id={personalizationSettings.userPrompt.targetId} aria-label={t(personalizationSettings.userPrompt.titleKey)}>
                    <UserPromptSection onDirtyChange={(dirty) => { promptGuardRef.current.dirty = dirty; }} />
                  </section>
                  <section id={personalizationDetailsSettings.memoryMakerLabel.targetId} aria-label={t(personalizationSettings.memory.titleKey)}>
                    <MemorySection openEntries={handleOpenMemoryPanel} />
                  </section>
                  <section id={personalizationSettings.codexCompaction.targetId} aria-label={t(personalizationSettings.codexCompaction.titleKey)}>
                    <CompactionSection key={`codex-compaction:${mode}:${dataOwnerId ?? 'none'}`} />
                  </section>
                  <section id={personalizationDetailsSettings.terminalShellCardLabel.targetId} aria-label={t(personalizationSettings.terminalShell.titleKey)}>
                    <TerminalShellSection />
                  </section>
                  <section id={personalizationSettings.linkOpen.targetId} aria-label={t(personalizationSettings.linkOpen.titleKey)}>
                    <LinkOpenSection />
                  </section>
                  <section id={personalizationDetailsSettings.compatModeTitle.targetId} aria-label={t(personalizationSettings.tips.titleKey)}>
                    <TipsSection />
                  </section>
                </SettingsSection>
                )}
              </div>
            )}

            {activeTab === 'voice-input' && (
              <div
                role="tabpanel"
                id={voiceInputSettings.voiceInput.targetId}
                aria-labelledby="settings-tab-voice-input"
              >
                <section aria-label={t(voiceInputSettings.voiceInput.sectionKey)}>
                  <VoiceInputSection key={`voice-input:${mode}:${dataOwnerId ?? 'none'}`} modelSelection={voiceModelSelection} />
                </section>
              </div>
            )}

            {activeTab === 'shortcuts' && (
              <div
                role="tabpanel"
                id={keyboardShortcutsSettings.shortcuts.targetId}
                aria-labelledby="settings-tab-shortcuts"
              >
                <section aria-label={t(keyboardShortcutsSettings.shortcuts.sectionKey)}>
                  <KeyboardShortcutsSection
                    scrollRef={contentScrollRef}
                    onSelectTab={(tab) => navigateToTab(tab)}
                  />
                </section>
              </div>
            )}

            {(activeTab === 'providers' || activeTab === 'model-groups') && (
              <div
                role="tabpanel"
                id={providersSettings.modelCompaction.targetId}
                aria-labelledby="settings-tab-providers"
                className="h-full min-h-0"
              >
                <section
                  className="flex h-full min-h-0 flex-col pb-[18px]"
                  aria-label={t(providersSettings.providers.sectionKey)}
                >
                  <ProvidersSection
                    routing={activeTab === 'model-groups'}
                    onRoutingChange={handleProviderRoutingChange}
                  />
                </section>
              </div>
            )}

            {activeTab === 'remote-control' && (
              <div
                role="tabpanel"
                id={remoteControlSettings.remoteControl.targetId}
                aria-labelledby="settings-tab-remote-control"
              >
                <section aria-label={t(localAgentSettings.connections.sectionKey)}>
                  <SettingsPageScope>
                    <RemoteControlSection>
                      <LocalAgentSection />
                    </RemoteControlSection>
                  </SettingsPageScope>
                </section>
              </div>
            )}
            {activeTab === 'shared-tasks' && (
              <div role="tabpanel" id={sharedTasksSettings.sharedTasks.targetId} aria-labelledby="settings-tab-shared-tasks">
                <SharedTaskDialog open presentation="settings" onOpenChange={() => undefined} />
              </div>
            )}

            {activeTab === 'ghosts' && (
              <div
                role="tabpanel"
                id={settingsCatalogPanelSettings.plugins.targetId}
                aria-labelledby={selectedPluginPage ? `settings-tab-${selectedPluginPage.id}` : 'settings-tab-ghosts'}
                className="h-full min-h-0"
              >
                {selectedPluginPage?.viewId ? <div id={selectedPluginPage.id} className="h-full pt-7">
                  <PluginUiView ghost={selectedPluginPage.ghost} viewId={selectedPluginPage.viewId} sessionId={null} input={selectedPluginPage.input} />
                </div> : selectedPluginFields && selectedPluginPage
                  ? <PluginSettingsFields key={selectedPluginPage.id} instanceId={selectedPluginPage.instanceId}
                    title={selectedPluginPage.title} fields={selectedPluginFields} />
                  : <SettingsCatalogPanel />}
              </div>
            )}

            {activeTab === 'builtin-tools' && (
              <div
                role="tabpanel"
                id={builtinToolsSettings.builtinTools.targetId}
                aria-labelledby="settings-tab-builtin-tools"
              >
                <SettingsSection variant="page" title={t('settings.tabs.builtinTools')}>
                  <section aria-label={t(builtinToolsSettings.title.titleKey)}>
                    <BuiltinToolsSection workingDir={workingDir ?? undefined} />
                  </section>
                  <section aria-label={t(builtinToolsSettings.builtinTools.sectionKey)}>
                    <McpServersSection />
                  </section>
                </SettingsSection>
              </div>
            )}

            {activeTab === 'computer-use' && (
              <div
                role="tabpanel"
                id={computerUseSettings.computerUse.targetId}
                aria-labelledby="settings-tab-computer-use"
              >
                <section className="pb-[18px]" aria-label={t(computerUseSettings.computerUse.sectionKey)}>
                  <ComputerUseSection workingDir={workingDir ?? undefined} />
                </section>
              </div>
            )}

            {isMac && activeTab === 'agent-island' && (
              <div
                role="tabpanel"
                id={agentIslandSettings.agentIsland.targetId}
                aria-labelledby="settings-tab-agent-island"
              >
                <section className="pb-[18px]" aria-label={t(agentIslandSettings.agentIsland.sectionKey)}>
                  <AgentIslandSection />
                </section>
              </div>
            )}

            {activeTab === 'import' && (
              <div
                role="tabpanel"
                id={sessionImportSettings.import.targetId}
                aria-labelledby="settings-tab-import"
                className="h-full min-h-0"
              >
                <section className="h-full min-h-0" aria-label={t(sessionImportSettings.import.sectionKey)}>
                  <SessionImportSection />
                </section>
              </div>
            )}

            {activeTab === 'im-bot' && (
              <div role="tabpanel" id={imBotSettings.imBot.targetId} aria-labelledby="settings-tab-im-bot">
                <section aria-label={t(imBotSettings.imBot.sectionKey)}>
                  <ImBotSection
                    targetGroup={imBotTargetGroup}
                    targetApp={imBotTargetApp}
                    targetConnectionId={imBotTargetConnectionId}
                    onConsumeTarget={consumeImBotTarget}
                  />
                </section>
              </div>
            )}

            {activeTab === 'help' && (
              <div role="tabpanel" id={helpSettings.help.targetId} aria-labelledby="settings-tab-help">
                <section aria-label={t(helpSettings.help.sectionKey)}>
                  <HelpSection onAskHelp={() => setHelpAssistantOpen(true)} />
                </section>
              </div>
            )}

            {activeTab === 'about' && (
              <div role="tabpanel" id={aboutSettings.about.targetId} aria-labelledby="settings-tab-about">
                <section aria-label={t(aboutSettings.about.sectionKey)}>
                  <AboutSection />
                </section>
              </div>
            )}

            {activeTab === 'storage' && (
              <div
                role="tabpanel"
                id={storageManagementCardSettings.storage.targetId}
                aria-labelledby="settings-tab-storage"
              >
                <section aria-label={t(storageManagementCardSettings.storage.sectionKey)}>
                  <StorageManagementCard />
                  <WorktreeRecycleCard />
                </section>
              </div>
            )}
          </div>
        </div>
        </Activity>
        {piExtensionsPanelOpen && (
          <div className={cn(settingsViewportClass, 'overflow-y-auto')}>
            <div className={cn(settingsPanelClass, 'pb-32')}>
              <div id={piPanelId} role="tabpanel" aria-labelledby="settings-tab-general">
                <button data-settings-search-action="Return from settings or close the extensions subpage"
                  type="button"
                  onClick={handleClosePiExtensions}
                  className="mb-5 inline-flex h-8 items-center gap-2 whitespace-nowrap rounded-full px-2 text-13 font-medium text-[var(--settings-section-sublabel)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--settings-section-title)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] [&_svg]:shrink-0"
                >
                  <ArrowLeft size={16} />
                  {t('settings.piPackages.backToGeneral')}
                </button>
                <section className="pb-[18px]" aria-label={t('settings.piPackages.title')}>
                  <PiPackagesSection />
                </section>
              </div>
            </div>
          </div>
        )}
        </Suspense>
      </div>
      <HelpAssistantPanel open={helpAssistantOpen} onClose={() => setHelpAssistantOpen(false)} />
    </div>
    </SettingsSearchNavigationContext.Provider>
    </SettingsSearchReplaceContext.Provider>
    </SettingsSubpageBackContext.Provider>
  );
}
