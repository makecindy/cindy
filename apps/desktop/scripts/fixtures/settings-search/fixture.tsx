import { ControlledBanner } from '../../../src/renderer/features/remote-device/ControlledBanner';
import { DeviceStatusModal } from '../../../src/renderer/features/remote-device/DeviceStatusModal';
import { openDeviceStatusModal } from '../../../src/renderer/features/remote-device/deviceStatusModalStore';
import { SETTINGS_SEARCH_ENTRIES } from '../../../src/renderer/components/settings/settingsSearchCatalog';
import { SettingsView } from '../../../src/renderer/components/settings/SettingsView';
import { beginProvidersRefresh, commitProvidersSnapshot } from '../../../src/renderer/lib/providersSnapshotStore';
import { ctx, mountPage, registerHost, subscription, forbid } from '../../ui-page/harness';
import { WallpaperSettingsProvider } from '../../../src/renderer/hooks/useWallpaperSettings';
import { SUBAGENT_MODEL_SETTINGS_DEFAULTS } from '../../../src/shared/subagentModelSettings';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import { DEFAULT_APPEARANCE_SETTINGS } from '../../../src/shared/appearanceSettings';

const read = <T,>(value: T) => async () => value;
const state = <T extends object>(defaults: T) => ({ ...defaults, defaults, isCustomized: false, customizedKeys: [] });
const voiceSettings = getDefaultVoiceInputSettings(ctx.platform);
const controllers = ctx.case === 'controllers' ? [
  { deviceId: 'preview-mac', name: 'Preview Mac' },
  { deviceId: 'preview-phone', name: 'Preview Phone' },
] : [];
const remoteControlEnabled = Boolean(ctx.data.cloud) && !ctx.data.permissionLink;
if (ctx.case === 'pair-control') openDeviceStatusModal();
Object.assign(window, { settingsFixtureEntries: SETTINGS_SEARCH_ENTRIES });
const zeroMoney = { amount: 0, currency: 'USD', approximate: false, kind: 'actual-cost' };
const creditPool = { remaining: '0', used: '0', total: '0' };
if (ctx.data.tab === 'agent-island') localStorage.setItem('notifications.agentIslandEnabled', 'true');
const relayState = {
  available: true, mode: 'official', relay: null, issue: null,
  host: { enabled: false, running: false, error: null, port: 47820, listenAll: false, externalUrl: null, suggestedUrls: [] },
  deployments: [], deployJob: null, bundledRelayVersion: '0.3.1', joinLink: null, pendingRequests: [], join: { status: 'idle' },
};
const analyticsState = {
  privacyConsentAccepted: true, analyticsEnabled: false, analyticsEnabledCustomized: false, allowed: false,
};
const emptyDirectory = { bytes: 0, fileCount: 0 };
const visibilityWrites: unknown[] = [];
Object.assign(window, { visibilityWrites });
if (ctx.data.tab === 'im-bot') {
  const idle = { kind: 'idle' };
  registerHost({
    telegramBot: { getStatus: read({ status: idle }), onStatusChange: subscription('telegram-status') },
    discordBot: { getStatus: read({ status: idle }), onStatusChange: subscription('discord-status') },
    wechatBot: {
      getState: read({ phase: 'idle', bound: false, queuedTasks: 0 }),
      getChannelSettings: read({ version: 1, workingDir: null, workingDirAvailable: true }),
      onStateChange: subscription('wechat-state'),
      onChannelSettingsChange: subscription('wechat-settings'),
    },
    dingtalkBot: {
      getState: read({ status: idle, appKey: null, hasSecret: false, ownerUserId: null }),
      onStatusChange: subscription('dingtalk-status'),
      onOwnerChange: subscription('dingtalk-owner'),
    },
    feishuBot: {
      getState: read({ status: 'idle', appId: null, hasSecret: false, ownerOpenId: null }),
      onStatusChange: subscription('feishu-status'),
      onRegistrationStatus: subscription('feishu-registration'),
    },
    wecomBot: {
      getStatus: read({ status: idle, botId: null, ownerUserId: null }),
      onStatusChange: subscription('wecom-status'),
      onRegistrationStatus: subscription('wecom-registration'),
    },
    wecomGroupNotification: { getState: read({ configured: false, enabled: false }) },
  });
}


if (ctx.data.customAuxiliary) {
  const refresh = beginProvidersRefresh();
  commitProvidersSnapshot(refresh, {
    dataOwnerId: refresh.owner.dataOwnerId, ownerGeneration: refresh.owner.generation, providers: [], providerOrder: [],
  });
  registerHost({
    modelGroups: { get: read({ routes: [] }), decisions: read([]) },
    maker: {
      auth: { getState: read({ authenticated: false }), onStateChanged: subscription('auth-state'), onLoginProgress: subscription('login-progress') },
      requestProviderModelsAutoRefresh: read(undefined),
      auxiliaryModelHealthGet: read({ status: 'ok' }),
      auxiliaryModelRouteHealthGet: read([]),
    },
  });
}

void mountPage({
  route: `/settings?tab=${ctx.data.routeTab ?? ctx.data.tab}${ctx.data.section ? '&section=' + ctx.data.section : ''}`,
  host: {
    ...(ctx.data.tab === 'voice-input' ? { voiceConversation: {
      globalPreference: read({ mode: ctx.data.voiceMode ? 'realtime' : 'speech', modeCustomized: true, realtimeTier: 'standard', speechSelection: { modelId: 'fixture-tts', voice: 'alloy' }, realtimeSelection: ctx.data.voiceMode === 'custom' ? { mode: 'realtime', modelId: 'fixture-realtime', providerId: 'xd', protocol: 'openai-realtime', voice: 'alloy' } : null, sentencePlayback: true, sentencePlaybackCustomized: false, customized: true }),
      setGlobalMode: forbid('voiceConversation.setGlobalMode'),
      models: read([{ id: 'fixture-tts', name: 'Example speech model with a long name', providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai', protocolLocked: true, defaultVoice: 'alloy' }]),
      realtimeModels: read(ctx.data.voiceMode ? [{ id: 'fixture-realtime', name: 'Example realtime model', providerId: 'xd', providerName: 'Cindy AI', protocol: 'openai-realtime', protocolLocked: true, ...(ctx.data.voiceMode === 'recommended' ? { recommendedTier: 'standard' } : {}) }] : []),
      voices: read({ source: 'manual', voices: [] }),
    } } : {}),
    ...(ctx.data.hiddenBackground || ctx.data.glassBackground || ctx.data.previewBackground ? {
      appearanceSettings: {
        getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: ctx.data.hiddenBackground ?? ctx.data.glassBackground ?? ctx.data.previewBackground,
          wallpaperVisibility: ctx.data.visibility ?? 0, desktopVisibility: ctx.data.visibility ?? 0, wallpaperBlur: 12 }),
        onChanged: subscription('appearance'),
        setPatch: ctx.data.previewBackground
          ? async (patch: unknown) => { visibilityWrites.push(patch); }
          : forbid('appearance.setPatch'),
      },
    } : {}),
    ...(ctx.data.permissionLink ? {
      authGetContactChangeAvailability: read({ available: true, type: 'phone' }),
      clientEndpoints: { websiteUrl: 'https://cindy.example' },
      authQrHandoffCreate: read({ success: false }),
    } : {}),
    platform: ctx.data.tab === 'agent-island' ? 'darwin' : ctx.platform, osRelease: ctx.data.osRelease ?? '24.0.0',
    agentIsland: { getDisplayOptions: read([]) },
    appVersion: '0.0.0', appDisplayVersion: 'UI fixture', supportsBetaUpdateChannel: true,
    taskManagement: { read: read({ enabled: ctx.data.tab === 'storage' || !!ctx.data.archiveEnabled, days: 7 }),
      onChanged: subscription('task-management'), onArchived: subscription('task-archive-notice') },
    windowBehavior: { getWindowsCloseBehavior: read('minimize'), getLinuxCloseBehavior: read('minimize') },
    onUpdateChannelSettings: subscription('update-channel'),
    getUpdateChannelSettings: read({ channel: 'stable', isCustomized: false }),
    getAutoUpdateSettings: read({ autoRelaunchOnIdle: false, isCustomized: false, defaultAutoRelaunchOnIdle: false }),
    getAnalyticsSettings: read(analyticsState),
    setAnalyticsEnabled: async (value: boolean) => {
      analyticsState.analyticsEnabled = value;
      analyticsState.allowed = value;
      window.__uiPage.emit('analytics', {...analyticsState});
      return {...analyticsState};
    },
    onAnalyticsSettingsChange: subscription('analytics'),
    getLogUploadSettings: read({ enabled: false, isCustomized: false }),
    onLogUploadSettingsChange: subscription('logUpload'),
    ccSetDebugNet: read(undefined),
    localThemes: { list: read({ success: true, themes: [] }), listSync: () => ({ success: true, themes: [] }) },
    onAuthStateChange: subscription('authState'),
    skillhub: { scan: read({ success: true, skills: [], sources: [] }), onLocalStateChanged: subscription('skills') },
    appShortcuts: { getState: () => ({ platform: ctx.platform, overrides: ctx.data.awayOverride ? { 'away-guard': { code: 'KeyK', ctrl: true, shift: true, meta: false, alt: false } } : {}, globalFailures: [] }), onChanged: subscription('shortcuts') },
    localDb: {
      orcaWorkflows: { getCollaborationSettings: read({ workerSoftLimit: 4, workerHardLimit: 16, isCustomized: false }) },
      sessions: { list: read([]) },
      maintenance: { getLastResult: read(null) },
      databaseSizeWarning: { getSettings: read({ thresholdGiB: 10, disabled: false, isCustomized: false, defaultThresholdGiB: 10 }), getStatus: read({ databaseBytes: 0 }), onChanged: subscription('database-size') },
      sessionImport: { status: read(null), scan: read({ candidates: [], sources: [], sourceErrors: [], hiddenCounts: { cindy: 0, temp: 0, internal: 0, imported: 0 }, scannedAt: 0 }), onProgress: subscription('import') },
      recentWorkdirs: { list: read([]) },
    },
    maker: {
      usage: { getHistory: read({ generatedAt: 1793577600000, todayKey: '2026-11-02', days: [], modelDaily: [], models: [], streak: { current: 0, longest: 0 }, totals: { today: zeroMoney, last30Days: zeroMoney, last30DaysWithEstimatedValue: zeroMoney, last30DaysEstimatedValue: zeroMoney, todayTokens: 0, last30DaysTokens: 0 }, anomaly: { isAnomalous: false, trailing7DayAvg: null } }), onTodaySpendChanged: subscription('spend'), onTodayTokensChanged: subscription('tokens'), onModelPricingChanged: subscription('pricing') },
      agent: { getBinaryVersion: read({ version: '1.0.0' }) },
      listPiPackages: read({ available: true, packages: [] }), onPiPackagesChanged: subscription('pi-packages'),
      piKernel: { getState: read({ currentVersion: '0.0.0', restartRequired: false, operation: null, official: { release: null, checkedAt: null, error: false }, upstream: { release: null, checkedAt: null, error: false } }) },
      getCapabilities: read({ availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] }), listAvailableAgents: read([]), onAgentsChanged: subscription('agents'),
      agentResourceSettingsGet: read(state({ maxConcurrentCommands: 0, processPriority: 'normal', capToolchainThreads: false })),
      gitSafetyGet: read(state({ enabled: true })),
      memoryGet: read({ enabled: true }), memoryGetSettingsState: read(state({ maker: true })),
      subagentModelSettingsGet: read(state(SUBAGENT_MODEL_SETTINGS_DEFAULTS)),
      auxiliaryModelSettingsGet: read(state({ models: ctx.data.customAuxiliary ? ['cat:openrouter:codex:openai/gpt-5-mini'] : [] })),
      silentEncryptedRetryGet: read(state({ enabled: true })),
      codexCompactionGet: read({ enabled: true, isCustomized: false }),
      codexCompactionSet: forbid('codexCompactionSet'),
      listCustomMcpServers: read({ servers: [] }), onMcpChanged: subscription('mcp'),
      plugins: { list: read(ctx.data.tab === 'builtin-tools' ? ['collab', 'docs', 'feishu_bot'].map(id => ({
        id, name: id, description: id, source: 'builtin', effectiveEnabled: false, productDefaultEnabled: true,
      })) : []), getState: read({ effectiveEnabled: ctx.data.tab !== 'computer-use' }) },
      computer: {
        status: read({ installed: false, executablePath: null, version: null, daemonRunning: false }),
        checkUpdate: read({ updateAvailable: false, updating: false }),
        onPermissionGuideStatusChanged: subscription('permissionStatus'),
        onPermissionGuideCancelled: subscription('permissionCancelled'),
        onUpdateProgress: subscription('updateProgress'),
      },
      android: { getConfig: read({ value: { defaultDeviceSerial: null, adbPathOverride: null } }) },
    },
    billing: {
      getCatalog: read({ products: [] }), getCurrentSubscription: read({ subscription: null }), listOrders: read({ orders: [], nextCursor: null }),
      getBalance: read({ planCredits: '0', purchasedCredits: '0', promotionalCredits: '0', available: '0', scale: 9, observedAt: '2026-11-02T00:00:00Z' }),
      getCreditUsage: read({ available: '0', plan: creditPool, purchased: creditPool, promotional: creditPool, promotionalGrants: [], promotionalGrantsComplete: true, promotionalGrantConsistency: 'OBSERVED', ledgerUpdatedAt: null, scale: 9, observedAt: '2026-11-02T00:00:00Z' }),
    },
    sharedTask: { account: read([]) },
    ghosts: { listSync: () => ({ ghosts: [] }), recentUsageSync: () => ({ ids: [] }), onChanged: subscription('ghosts'), onRecentUsageChanged: subscription('ghost-usage') },
    pluginMarket: { snapshot: read({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] }), onUpdateConsentHoldsChanged: subscription('plugin-consent') },
    deviceLink: { getState: read({ remoteControlEnabled, linkStatus: remoteControlEnabled ? 'online' : 'stopped', controlledBy: controllers }), onControlTargetChanged: subscription('control-target'), onOwnershipChanged: subscription('ownership'), onControlledState: subscription('controlled'), onConnectionIssue: subscription('connection-issue'), getSettings: read({}), getStatus: read({ connected: false }), listDevices: read({ devices: ctx.data.cloud ? [{ deviceId: 'fixture-pc', name: 'Preview PC', isSelf: true, online: remoteControlEnabled, platform: 'win32', remoteControlEnabled, controlEnabled: remoteControlEnabled }, ...controllers.map(device => ({ ...device, online: true, isSelf: false }))] : [] }), onPresenceChanged: subscription('presence'), onStatusChanged: subscription('device-status') },
    remoteDesktop: { state: read({ enabled: false }) },
    remoteSsh: { list: read({ hosts: [] }), onStatusChanged: subscription('ssh') },
    sidebarSettings: { loadSnapshot: () => ({ hiddenMainViewGhostIds: [], dataOwnerId: null, ownerGeneration: 0 }), onHiddenMainViewGhostIdsChanged: subscription('sidebar') },
    selfHostedRelay: { command: read({ state: relayState }), getState: read(relayState), onChanged: subscription('relay') },
    localAgent: { connections: read([]), developerConnection: read({ state: 'stopped' }), onConnectionsChanged: subscription('local-agent') },
    terminal: { listAvailableShells: read([]), getDefaultShellPref: read('auto') },
    projectsRoot: { get: read({ path: '/example/Projects', source: 'default' }), choose: forbid('projectsRoot.choose'), reset: forbid('projectsRoot.reset') },
    worktreeRecycle: { list: read(ctx.case === 'recycle-link' ? [
      { id: 'resource', generation: 'g1', name: 'Example', path: '/example', state: 'paused', reason: 'integrity', failures: 3 },
    ] : []) },
    cindyMediaStorage: { stats: read({ success: true, blobs: { totalCount: 0, totalBytes: 0, cacheCount: 0, cacheBytes: 0 }, legacy: emptyDirectory, fixedCaches: { legacyImages: emptyDirectory, chatAttachments: emptyDirectory }, deadDirs: [] }) },
    voiceInput: {
      onEvent: () => () => {},
      getDataSnapshot: () => ({ settings: voiceSettings, dictionaryEntries: [], history: [], usageStats: {} }),
      getHistory: () => [], setGlobalShortcut: read({ ok: true }),
      speakerFilter: { getStatus: read({ supported: true, modelState: 'missing', downloadedBytes: 0, totalBytes: 28925018, enrolled: false }), onStatusChanged: subscription('speaker-status') },
      localAsr: { getStatus: read({ supported: false, modelState: 'missing', downloadedBytes: 0, totalBytes: 0 }), onStatusChanged: subscription('local-asr-status') },
      getSystemPermissions: read({ microphone: { ok: true }, accessibility: { ok: true } }),
      onDataChanged: subscription('voice-data'),
      onEvent: subscription('voice-event'),
      getSystemPermissionsCached: () => ({ microphone: { ok: true }, accessibility: { ok: true } }),
      getModelSelection: read({ selection: { serviceMode: 'byok', asrProvider: '', refinerProvider: '' }, asrProfiles: [], refinerProfiles: [], readiness: { ok: true, provider: 'openai' }, customAsrApiKeyConfigured: false }),
      getReadinessCached: read({ ok: true }), getMicrophonePermissionCached: read({ ok: true, status: 'granted' }),
    },
    openExternal: forbid('openExternal'),
  },
  render: () => <WallpaperSettingsProvider><div className="h-screen"><SettingsView />{ctx.case === 'pair-control' && <DeviceStatusModal />}{ctx.case === 'controllers' && <ControlledBanner />}</div></WallpaperSettingsProvider>,
});
