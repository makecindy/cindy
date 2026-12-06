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
import { Navigate, useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getAppShortcutLinuxX11 } from '@/lib/appShortcutStore';
import { TAB_IDS, isSettingsTab } from '@/lib/tabLabels';
import type { SettingsTab } from '@/lib/tabLabels';
import { SettingsSidebar } from './SettingsSidebar';
import { SettingsSidebarNav } from './SettingsSidebarNav';
import { buildPluginSettingsPages, buildPluginSettingsSearchDocuments, type PluginSettingsPage } from './pluginSettingsNavigation';
import { getApprovedGhostHostUi, type InstalledGhost } from '../../../shared/ghost';
import { isLegacyAppearanceDeepLink, isLegacyModelSettingsDeepLink, resolveSettingsSearchEntry } from './settingsSearchCatalog';
import { SettingsCard, SettingsPageScope, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { SettingsSearchNavigationContext } from './SettingsSearchNavigation';
import {
  MEMORY_ENTRIES_PANEL,
  MEMORY_ENTRIES_PARAMS,
  readMemoryEntriesEntry,
  readMemoryEntriesTask,
} from './memoryEntriesRoute';
import type { SettingsSearchContext } from './settingsSearchTypes';
import { useSettingsSectionTarget } from './useSettingsSectionTarget';
import { SettingsSubpageBackContext, useSettingsEscape } from './useSettingsEscape';
import { UserProfileCard } from './UserProfileCard';
import { NotificationSection } from './NotificationSection';
import { AwayFromComputerSection } from './AwayFromComputerSection';
import { WindowBehaviorSection } from './WindowBehaviorSection';
import { ComposerSendShortcutSection } from './ComposerSendShortcutSection';
import { DefaultNewTaskWorkingDirSection } from './DefaultNewTaskWorkingDirSection';
import { LanguageSection } from './LanguageSection';
import { LogoutSection } from './LogoutSection';
import { ImBotSection, isImBotSettingsGroup, type ImBotSettingsGroup } from './ImBotSection';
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

// Keep General available with the route; load other sections only when opened.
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

export function SettingsView() {
  const { mode, dataOwnerId } = useAuth();
  // Share one live voice selection with search and the page; discard it on account changes.
  return <SettingsViewContent key={`${mode}:${dataOwnerId ?? 'none'}`} />;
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
  const [isTabPending, startTransition] = useTransition();
  const { t } = useTranslation();
  const [searchActivation, setSearchActivation] = useState(0);
  const { mode, dataOwnerId, user } = useAuth();
  const canAccessCloudInstances = useCloudInstanceAccess() === 'allowed';
  const managedCloudInstance = window.electronAPI?.hostSettings?.hostOwned === true;
  const menuWidth = outletContext?.sidebarWidth ?? DEFAULT_SETTINGS_MENU_WIDTH;
  const isMac = window.electronAPI?.platform === 'darwin';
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
  // 用量历史对所有**已登录**身份开放 (local / cloud personal / cloud org),
  // 与 billing 的 canAccessBillingSettings 无关 —— #2785 维护者裁决。
  const canAccessUsage = canAccessUsageSettings({ mode });

  const activeTab = useMemo<SettingsTab>(() => {
    const raw = rawTab;
    // legacy 别名:旧「远端机器」(remote) /「设备互联」(devices) 已并入「远程控制」(remote-control)。
    if (raw === 'remote' || raw === 'devices') return 'remote-control';
    // legacy 别名:旧「飞书机器人」(feishu-bot) /「Slack 机器人」(slack-bot) 已并入「IM 机器人」(im-bot)。
    if (raw === 'feishu-bot' || raw === 'slack-bot') return 'im-bot';
    // legacy 别名:旧独立「Tina」(tina) 已并入「IM 机器人」(im-bot)。
    if (raw === 'tina') return 'im-bot';
    if (raw === 'task-management') return 'storage';
    if (raw === 'billing' && !canAccessBilling) return 'general';
    if (raw === 'usage' && !canAccessUsage) return 'general';
    if (raw === 'agent-island' && !isMac) return 'general';
    // legacy 深链:外观设置原在「通用」、回复动效原在「个性化」,旧 section 深链落到「外观」。
    if (isLegacyAppearanceDeepLink(raw, rawSection)) return 'appearance';
    // legacy 深链:Subagent 模型与辅助模型原在「个性化」,现在在智能路由页。
    if (isLegacyModelSettingsDeepLink(raw, rawSection)) return 'model-groups';
    return isSettingsTab(raw) ? raw : 'general';
  }, [canAccessBilling, canAccessUsage, isMac, rawSection, rawTab]);
  const previousTabRef = useRef(activeTab);
  useEffect(() => {
    if (rawTab !== 'task-management') return;
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'storage');
    if (!next.has('section')) next.set('section', 'task-management');
    startTransition(() => setSearchParams(next, { replace: true }));
  }, [rawTab, searchParams, setSearchParams]);
  const refreshVoiceModelSelection = voiceModelSelection.refresh;
  useEffect(() => {
    // The shared hook outlives each tab; restore the old voice-page remount refresh.
    if (previousTabRef.current !== activeTab && activeTab === 'voice-input') {
      void refreshVoiceModelSelection();
    }
    previousTabRef.current = activeTab;
  }, [activeTab, refreshVoiceModelSelection]);
  const piExtensionsPanelOpen =
    activeTab === 'general' &&
    (rawTab === 'pi-extensions' || searchParams.get('openPanel') === 'pi-extensions');

  // 「查看记忆」子页（Cindy 记忆）：个性化页里的一层，返回 / Esc 先在子页内回退。
  const memoryPanelOpen =
    activeTab === 'personalization' && searchParams.get('openPanel') === MEMORY_ENTRIES_PANEL;
  // 回执带来的任务位置与分片名：子页据此先选中对应范围并直达该条目。
  const memoryPanelTask = useMemo(() => readMemoryEntriesTask(searchParams), [searchParams]);
  const memoryPanelEntry = useMemo(() => readMemoryEntriesEntry(searchParams), [searchParams]);
  const memoryBackRef = useRef<(() => Promise<boolean>) | null>(null);
  const memoryLeaveRef = useRef<(() => Promise<boolean>) | null>(null);
  /**
   * 离开子页前把正在编辑的记忆落盘；保存不了时由用户决定放弃还是留下（留下则不执行 run）。
   * 子页没开时同步执行，其余出口的行为不变。
   */
  const afterMemoryPanelLeave = useCallback((run: () => void) => {
    const leave = memoryLeaveRef.current;
    if (!leave) run();
    else void leave().then((ok) => { if (ok) run(); });
  }, []);

  useEffect(() => {
    if (rawTab !== 'billing' || canAccessBilling) return;
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    // 计费页不可见时它的深链意图(intent=topup)也一并作废,不留在 URL 上等着
    // 用户切到别的 tab 再被误消费。
    next.delete('intent');
    startTransition(() => setSearchParams(next, { replace: true }));
  }, [canAccessBilling, rawTab, searchParams, setSearchParams]);

  useEffect(() => {
    if (rawTab !== 'cindy-make') return;
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    startTransition(() => setSearchParams(next, { replace: true }));
  }, [rawTab, searchParams, setSearchParams]);

  // 「IM 机器人」官方/个人已纵向同页展示；?imGroup=cindy|personal 只负责把
  // 深链滚动到对应分区。旧「飞书机器人」深链继续定位到「个人」。
  const activeImGroupRaw = activeTab === 'im-bot' ? searchParams.get('imGroup') : null;
  const activeImBotGroup: ImBotSettingsGroup | null = isImBotSettingsGroup(activeImGroupRaw)
    ? activeImGroupRaw
    : null;
  const imBotTargetGroup: ImBotSettingsGroup | null =
    activeTab === 'im-bot'
      ? (activeImBotGroup ?? (searchParams.get('tab') === 'feishu-bot' ? 'personal' : null))
      : null;
  // 切分区后外层滚动容器回顶:滚动偏移是容器的、不随内层 key 重挂归零,
  // 长页滚到底再切短页会停在中段(review 反馈)。瞬时回顶,不做平滑。
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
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
        next.delete('section');
        next.delete('plugin');
        next.delete('pluginView');
        // providers 页深链参数(connect/wizard)与计费页深链参数(intent):切走 tab 即
        // 作废,防再切回来被误消费。
        next.delete('connect');
        next.delete('wizard');
        next.delete('intent');
        next.delete('route');
        if (tab === 'general') {
          next.delete('tab');
        } else {
          next.set('tab', tab);
        }
      }
      pendingTabRef.current = tab;
      startTransition(() => setSearchParams(next, { replace: true }));
    }),
    [activeTab, afterMemoryPanelLeave, isTabPending, memoryPanelOpen, piExtensionsPanelOpen, searchParams, setSearchParams],
  );

  const handleSelectSidebarTab = useCallback(
    (tab: SettingsTab) => {
      // 左侧「供应商」同时承载智能路由(tab=model-groups)与各供应商(tab=providers)：
      // 已在（或正切向）智能路由时再次点左侧「供应商」保持留在智能路由，不切回首个供应商；
      // 从其它设置页进入且智能路由已有缓存时直达智能路由，免去先落首个供应商再跳。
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
    startTransition(() => setSearchParams(next, { replace: true }));
  }, [setSearchParams]);

  const handleSelectSearchResult = useCallback(
    ({ tab, sectionId }: { tab: SettingsTab; sectionId: string }) => afterMemoryPanelLeave(() => {
      setSearchActivation((value) => value + 1);
      const pluginResult = pluginSearchDocuments.find(document => document.entry.id === sectionId);
      if (tab === 'ghosts' && pluginResult) { selectPluginPage(pluginResult.page, sectionId); return; }
      const next = new URLSearchParams(searchParams);
      for (const key of ['openPanel', ...MEMORY_ENTRIES_PARAMS, 'ghost', 'panel', 'imGroup', 'connect', 'wizard', 'intent', 'route', 'plugin', 'pluginView']) {
        next.delete(key);
      }
      if (tab === 'general') next.delete('tab');
      else next.set('tab', tab);
      next.set('section', sectionId);
      startTransition(() => setSearchParams(next, { replace: true }));
    }),
    [afterMemoryPanelLeave, searchParams, setSearchParams, pluginSearchDocuments, selectPluginPage],
  );

  const handleOpenPiExtensions = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    next.delete('section'); // Opening a subpage consumes any previous search destination.
    next.set('openPanel', 'pi-extensions');
    startTransition(() => setSearchParams(next, { replace: true }));
  }, [searchParams, setSearchParams]);

  const handleClosePiExtensions = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    next.delete('openPanel');
    startTransition(() => setSearchParams(next, { replace: true }));
  }, [searchParams, setSearchParams]);

  // 「查看记忆」子页的返回：编辑 → 详情 → 列表 → 个性化，一次退一层。
  const handleMemoryPanelBack = useCallback(async () => {
    if (await memoryBackRef.current?.()) return;
    const next = new URLSearchParams(searchParams);
    next.delete('openPanel');
    for (const key of MEMORY_ENTRIES_PARAMS) next.delete(key);
    startTransition(() => setSearchParams(next, { replace: true }));
  }, [searchParams, setSearchParams]);

  // 设置是主窗口里的路由，Esc 与左上角返回按钮走同一出口，不关窗。
  const exitSettings = useCallback(
    () => afterMemoryPanelLeave(() => navigate('/')),
    [afterMemoryPanelLeave, navigate],
  );
  const settingsRootRef = useRef<HTMLDivElement | null>(null);

  // Esc 逐层返回：PI 扩展子页先回到「通用」、「查看记忆」子页先在页内回退，其余退出设置；
  // 帮助面板开着时归它。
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
    startTransition(() => setSearchParams(next, { replace: true }));
  }, [activeTab, searchParams, setSearchParams]);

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
  const searchContext = useMemo<SettingsSearchContext>(() => ({
    locale,
    wallpaperMotionAvailable,
    region: CURRENT_CINDY_REGION,
    mode,
    membershipKind: user?.membershipKind ?? null,
    platform: window.electronAPI?.platform ?? '',
    linuxX11: getAppShortcutLinuxX11(),
    supportsBetaUpdateChannel: window.electronAPI?.supportsBetaUpdateChannel,
    hostClientMode: window.electronAPI?.hostClientMode,
    linuxTrayCardAvailable: linuxTrayCard.available,
    voiceRefinementEnabled,
    voiceGlobalShortcutSupported: window.electronAPI?.voiceInput?.supportsGlobalShortcut,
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
  }), [locale, wallpaperMotionAvailable, mode, user?.membershipKind, linuxTrayCard.available, voiceModelSelection.ready, voiceModelSelection.selection, voiceRefinementEnabled, speakerFilterStatus?.supported, speakerFilterStatus?.enrolled, agentIslandEnabled, agentIslandSupported, agentIslandSoundEnabled, agentIslandLiveActivitySupported, agentIslandLiveActivity, canAccessCloudInstances]);
  const requestedEntry = selectedPluginPage
    ? pluginSearchDocuments.find(document => document.page.id === selectedPluginPage.id && document.entry.id === rawSection)?.entry ?? null
    : resolveSettingsSearchEntry(activeTab, searchParams.get('section'));
  const searchEntry = piExtensionsPanelOpen || memoryPanelOpen || (requestedEntry?.isVisible && !requestedEntry.isVisible(searchContext))
    ? null : requestedEntry;
  const searchNavigation = useMemo(() => ({ entry: searchEntry, activation: searchActivation }), [searchEntry, searchActivation]);
  useSettingsSectionTarget(searchEntry?.targetId ?? null, contentScrollRef, searchParams.toString() + ':' + searchActivation, searchEntry?.fallbackTargetId);

  // 旧「工具密钥」「第三方平台」深链落到设置里的插件分区,不再离开设置。
  if (shouldRedirectLegacyPluginTabs) {
    return <Navigate to="/settings?tab=ghosts" replace />;
  }

  return (
    <SettingsSubpageBackContext.Provider value={subpageBack}>
    <SettingsSearchNavigationContext.Provider value={searchNavigation}>
    <div
      ref={settingsRootRef}
      className="h-full w-full overflow-hidden bg-[var(--settings-bg)]"
      role="main"
      aria-label={t('settings.title')}
    >
      {/* Outer container — page itself does not scroll; columns own their scroll behavior.
          左侧保留原来的页头位置；右侧不再为页头预留 56px，贴着 46px 标题栏起排。 */}
      <div className="flex h-full min-h-0 w-full justify-start pb-5">
        {/* Inner sidebar mirrors the main sidebar width for a stable route transition. */}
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
            onSelectPluginPage={selectPluginPage}
          />
        </SettingsSidebar>

        {/* Content column — capped and centered in the remaining space.
            Most tabs scroll as a page; Session Import and Plugins use a fixed-height
            workspace so only their inner lists scroll.
            right padding mirrors sidebar's 24px left inset.
            右侧贴 46px 标题栏起排，不跟随左侧页头高度下移。
            scrollbar-gutter:stable —— 所有分区都预留同一滚动条槽位；即使
            Session Import 自身不滚动，也要保持与普通滚动页相同的内容宽度。 */}
        <Suspense fallback={<div role="status" className="px-4 py-6 text-sm text-[var(--text-secondary)]">{t('ccAgent.common.loading')}</div>}>
        {/* Keep the parent viewport and its DOM, pausing its effects while Pi is visible. */}
        <Activity mode={piExtensionsPanelOpen ? 'hidden' : 'visible'}>
        <div
          ref={contentScrollRef}
          className={cn(
            settingsViewportClass,
            // providers 与 import / ghosts 同属「内部自己滚」:模型列表要贴着窗口底,
            // 外层再滚一层会让卡片高度只能靠猜(原先卡片写 calc(100vh-14rem),
            // 扣除量与真实 chrome 不符时下方就空出一条 —— 正是 pb-32 那 128px)。
            activeTab === 'import' || activeTab === 'ghosts' && !selectedPluginFields || activeTab === 'providers' || activeTab === 'model-groups'
              ? 'overflow-hidden'
              : 'overflow-y-auto',
          )}
        >
          {/* The resolved tab replaces the previous content atomically, at full opacity. */}
          {/* Keep the boundary outside the keyed panel: replacing it on each tab
              forces a fresh fallback and React delays revealing even cached-fast loads. */}
          <div
            // 「智能路由」是模型供应商页里的一栏(tab=model-groups)：两者之间切换不换面板，否则整页重新挂载——
            // 供应商列表重新加载闪一下，刚点的那一项也丢了，落回第一个供应商(2026-11-26 用户反馈)。
            key={`${activeTab === 'model-groups' ? 'providers' : activeTab}:${selectedPluginPage?.id ?? (memoryPanelOpen ? 'memory' : 'root')}`}
            className={cn(
              settingsPanelClass,
              // 模型供应商页的内容比别的设置页多（供应商、账号用量、模型列表），放宽到 1200px（2026-11-24 用户裁决）。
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
                {/* Section — User Info */}
                <section id={generalSettings.user.targetId} aria-label={t(generalSettings.user.titleKey)}>
                  <UserProfileCard />
                </section>

                {/* Section — Language */}
                <section id={generalSettings.language.targetId} aria-label={t(generalSettings.language.titleKey)}>
                  <LanguageSection />
                </section>

                {/* Section — Notifications */}
                <section
                  id={generalSettings.notifications.targetId}
                  aria-label={t(generalSettings.notifications.titleKey)}
                >
                  <NotificationSection />
                </section>

                {/* Section — App Behavior(「应用行为」)
                    「保持电脑唤醒」跨平台生效,故 section 常驻;其中
                    「后台窗口首次左键点击仅激活不透传」仅 mac/win 有效,由
                    WindowBehaviorSection 内部按平台隐藏该行。
                    A managed cloud instance (Linux) would show only the close choice here and
                    keep-awake below: its container never sleeps, and its runtime keeps Cindy
                    from being closed, so a "quit" choice there must not be offered. */}
                {!managedCloudInstance && (
                  <section
                    id={generalSettings.windowBehavior.targetId}
                    aria-label={t(generalSettings.windowBehavior.titleKey)}
                  >
                    <WindowBehaviorSection />
                  </section>
                )}

                {/* Section — 离开电脑时:保持唤醒、用隐私屏代替锁屏(docs/product-rules/privacy-screen.md)。 */}
                {!managedCloudInstance && (
                  <section
                    id={generalSettings.awayFromComputer.targetId}
                    aria-label={t(generalSettings.awayFromComputer.titleKey)}
                  >
                    <AwayFromComputerSection />
                  </section>
                )}

                {/* Section — Composer send shortcut (应用级、本地输入偏好)。 */}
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

                {/* Section — 伙伴（功能级设置：怎么提醒你 + 带走/接回一个伙伴）。
                    单个伙伴的性格、记忆、能力与日程仍在 TA 自己的设置页里。 */}
                <section
                  id={generalSettings.bots.targetId}
                  aria-label={t(generalSettings.bots.titleKey)}
                >
                  <BotsGlobalSettingsSection />
                </section>

                {/* Section — Collaboration. */}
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

                {/* Section — Agent resource usage (命令并发/进程优先级/工具链限核)。 */}
                <section
                  id={generalSettings.agentResource.targetId}
                  aria-label={t(generalSettings.agentResource.titleKey)}
                >
                  <AgentResourceSection />
                </section>

                {/* Section — Git safety savepoints (formal setting, not experimental). */}
                <section id={generalSettings.gitSafety.targetId} aria-label={t(generalSettings.gitSafety.titleKey)}>
                  <GitSafetySection />
                </section>

                {/* Pi 扩展只在通用页提供一行入口，不占用设置一级菜单；与 Agent 相关设置放在一起。 */}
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

                {/* Section — 开始引导：首次登录后自动出现一次，这里可以重新打开。 */}
                <section id={generalSettings.firstRunGuide.targetId} aria-label={t(generalSettings.firstRunGuide.titleKey)}>
                  <FirstRunGuideSection />
                </section>

                {/* Section — 迁移助理：首次登录时由开始引导按需带出，这里只留靠后的常驻入口与一次性配置清单。 */}
                <section id="settings-setup-migration" aria-label={t('setupMigration.settings.title')}>
                  <SetupMigrationSection />
                </section>

                {/* Section — Experimental. */}
                <section id={generalSettings.experimental.targetId} aria-label={t(generalSettings.experimental.titleKey)}>
                  <ExperimentalSection />
                </section>

                {/* Section — Logout */}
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
                {/* 流式输出淡入动效开关(默认开;reduced-motion 时无条件关);与外观各节同为 36px 节距(space-9) */}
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
                    <UserPromptSection />
                  </section>
                  <section id={personalizationDetailsSettings.memoryMakerLabel.targetId} aria-label={t(personalizationSettings.memory.titleKey)}>
                    <MemorySection />
                  </section>
                  <section id={personalizationSettings.codexCompaction.targetId} aria-label={t(personalizationSettings.codexCompaction.titleKey)}>
                    <CompactionSection key={`codex-compaction:${mode}:${dataOwnerId ?? 'none'}`} />
                  </section>
                  {/* Subagent 模型与辅助模型在「模型供应商 → 智能路由」页里(ModelGroupsAutoRoutes)，不在这里重复。 */}
                  {/* RSB 默认终端 shell —— 改默认只影响新建 tab,已有 tab 不动 */}
                  <section id={personalizationDetailsSettings.terminalShellCardLabel.targetId} aria-label={t(personalizationSettings.terminalShell.titleKey)}>
                    <TerminalShellSection />
                  </section>
                  {/* 消息流链接/HTML 文件左键的默认打开位置(内置侧边栏 / 系统浏览器) */}
                  <section id={personalizationSettings.linkOpen.targetId} aria-label={t(personalizationSettings.linkOpen.titleKey)}>
                    <LinkOpenSection />
                  </section>
                  {/* "小技巧" section —— TipsSection 内部把多个功能性 cell
                      (SilentEncryptedRetryCell / ChatEmbeddingCell) 装在一个共享灰底 container,
                      形态跟 MemorySection 对齐 (单标题 + 多 cell + divider)。 */}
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
                {/* 应用级快捷键改绑; registry 见 shared/appShortcuts.ts。 */}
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
                  {/* 本机应用连接排在 SSH 之后，Agent-Net 设置卡片保持在整页最底部。 */}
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
                {/* 外部(自定义)MCP 与内置工具同页管理:内置在上、外部在下,组成「工具」页。 */}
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
                {/* 官方/个人纵向同页展示；imGroup 只保留深链定位语义。 */}
                <section aria-label={t(imBotSettings.imBot.sectionKey)}>
                  <ImBotSection targetGroup={imBotTargetGroup} />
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
    </SettingsSubpageBackContext.Provider>
  );
}
