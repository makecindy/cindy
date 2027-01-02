import { getTaskInboxIngress, readInboxDeliveryReceipt } from '../localDb/taskInboxIngress.js';
import { configureCloudHookManagement } from '../host-settings/managementBots.js';
import { registerCloudDomainCall } from '../host-settings/managementCalls.js';
import { CLOUD_HOOK_PROVIDER_ACTION_URL } from '../../shared/cloudImSettings.js';
import { getInstanceConfig } from '../instance-runtime/config.js';
import { AuthorizationBrowser, launchAuthorizationBrowser } from '../instance-runtime/authorization-browser.js';
import { HookAuthorizationWindows } from '../instance-runtime/hook-authorization-windows.js';
import { onQuit } from '../lifecycle.js';
import { resolveOutboundDispatcher } from '../maker-host/outbound-fetch.desktop.js';
import { registerGroupImageReader, fetchOfficialGroupImage } from './groupImageBridge.js';

import { requireXCompanion, resolveOfficialCompanionTarget } from './xCompanion.js';
import { captureChannelAccount } from '../im/shared/openChannelSession.js';

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

import { app, ipcMain, BrowserWindow, shell, type IpcMainInvokeEvent } from 'electron';

import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { createLogger } from '../logger.js';
import { isHostClientMode } from '../host-client-mode.js';
import { assertDesktopImWritable, registerUnsupportedClientHookControl } from '../im/clientImControl.js';
import { getResolvedMainLocale, t } from '../i18n.desktop.js';
import { slackFileConsentDescription } from '../../shared/slackFileConsentCopy.js';
import { SlackUploadAuthorizer } from './slackUploadConsent.js';
import { getGhostSetupInteractionBridge } from '../cindy-brain/ghostSetupInteractionBridge.js';
import { setOrgImLaneSource } from '../cindy-brain/orgImHostRequestCore.js';
import { openRetryableAuthorizationCard } from '../plugin-oauth/deviceCard.js';
import { buildOfficialBotCommandMenus } from '../im/shared/botCommands.js';
import { stopSessionTurnExplicitly } from '../maker-ipc/register.js';
import { onChannelTurn } from '../maker-ipc/channelTurnSignal.js';
import { getMaker, getMakerIfReady } from '../maker-host/index.js';
import { invalidatePiEnvironment } from '../mcp-integrations/piEnvironment.desktop.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { WorktreeManager } from '../worktree/index.js';
import { workingDirEquals } from '../../shared/workingDir.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getSessionRowSnapshotStrict } from '../localDb/sessionDispatchSnapshot.js';
import { handoffSourceResolvers } from '../maker-ipc/handoffSourceResolvers.js';
import { prepareHandoffWorktree } from '../maker-ipc/handoffWorktree.js';
import {
  onUiContinuation,
  onUiSessionIntervention,
  onUiTurnDispatching,
  onUiTurnUndispatched,
} from '../maker-ipc/uiContinuationSignal.js';
import {
  throwIpcError,
  requireObject,
  requireNullableString,
  requireString,
} from '../utils/ipcValidate.js';
import {
  clearWorkspaceProviderSourcesFor,
  moveWorkspaceProviderSourcesToRenamed,
  listWorkspaceProviderSources,
  setWorkspaceProviderSource,
} from './workspaceProviderSourceStore.js';
import {
  clearWorkspacePrefsFor,
  markWorkspacePrefsMigrated,
  isSharedPrefsAdopted,
  moveWorkspacePrefsToRenamed,
  noteSharedPrefEdited,
  SHARED_PREFS_CHANNEL,
  type HookPrefsChannel,
} from './workspacePrefsStore.js';
import { createWorkspacePrefsMirror } from './workspacePrefsMirror.js';
import { lookupWorkspaces, retiredAliasPairs } from './projectWorkspaces.js';
import {
  isImDefaultSettingsUnreadable,
  readImDefaultSettingsState,
  resetImDefaultSettingsChannel,
  resetImDefaultSettingsGlobal,
} from '../im/defaultSettingsStore.js';
import {
  OFFICIAL_PREFS_CHANNELS,
  adoptReadyChannels,
  clearLegacyGlobalDefaultsOnce,
  getSharedProjectPref,
  listSharedProjectPrefs,
  projectSharedOntoChannel,
  settleSharedProjectPrefs,
  setSharedProjectPref,
} from './sharedProjectPrefs.js';
import { createProjectWorkspaceSync } from './projectWorkspaceSync.js';
import { loadImProjectCatalog, registerImProjectDirectory } from './projectCatalog.js';
import { withoutRemovedProjects } from './projectCatalogCore.js';
import { onProjectCatalogChanged } from '../projectCatalogEvents.js';
import { patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import { isTaskBusyForArchive } from '../task-management/service.js';
import {
  dialogueWorkspaceRootDir,
  dialogueWorkspaceRoots,
  ensureDialogueWorkspaceDir,
} from '../localDb/dialogueWorkspace.js';
import * as authManager from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { createPersistedInboxBinding, registerPersistedInboxBinding } from './persistedInboxBinding.js';
import {
  HOOK_CONTROL_EVENT,
  HOOK_CONTROL_INVOKE,
  HOOK_WORKSPACE_ALIAS_RE,
  HOOK_CHAT_WORKSPACE_ALIAS,
  HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES,
  type HookPrefsPatch,
  type HookWorkspacePrefs,
  type SharedProjectPrefsView,
  type SlackHookView,
  type TelegramHookBehaviorPatch,
  type TelegramHookBehaviorState,
} from '../../shared/hookControlIpc.js';
import {
  DEFAULT_SLACK_LIFECYCLE_ANNOUNCEMENT,
  createSlackHookStore,
  type OfficialCompanionProvider,
  type SlackHookStore,
} from './store.js';
import {
  addOfficialBinding,
  addOfficialProject,
  removeOfficialProject,
  changeCompanionBinding,
  listOfficialFeishuGroups,
  setOfficialFeishuGroupSettings,
  parseProviderCompanionChange,
  rebindOfficialTeam,
  requireNeutralProvider,
  requireTeamId,
  revokeOfficialProviderBinding,
  revokeOfficialTeam,
  setOfficialProviderDefaultWorkspace,
  setOfficialProviderEnabled,
  setSlackHookEnabled,
  type CompanionBindingDeps,
} from './officialSettingsCore.js';
import {
  createHookControlManager,
  type HookControlManager,
} from './manager.js';
import { createOfficialBindingControl, throwHookPrefsError } from './officialBindingControlCore.js';
import { createDesktopHookTransport } from './transport.desktop.js';
import { registerSlackToolBridge, unregisterSlackToolBridge } from './slackToolBridge.js';
import { registerImOutboundBridge, unregisterImOutboundBridge } from './imOutboundBridge.js';
import { createHookBindingStore } from './bindings.js';
import { createHookRequestLedger } from './requestLedger.js';
import { createHookMediaStore } from '../cindy-media/hookOutbox.js';
import {
  buildGroupContextPrefix,
  listTelegramKnownGroups,
  listTelegramKnownGroupsForStableBinding,
  readOfficialTelegramLocalMessages,
  resetGroupContextCursorsSafely,
} from './groupWindow.js';
import { resolveGroupHistoryImageFile } from '../im/shared/groupHistoryImages.desktop.js';
import { collectOfficialGroupHistoryImages } from './groupHistoryImages.js';
import { createHookDispatcher } from './dispatcher.js';
import { resolveOfficialFeishuBackgroundTarget } from './feishuBackgroundTarget.js';
import { resolveOfficialOwnerDisplayName } from './providerRouting.js';
import { projectOfficialTelegramStatus } from './officialTelegramStatus.js';
import { setOfficialTelegramRemoteStatus } from '../device-link/telegramRemoteControl.js';
import { listHookAgentModels } from './agentModels.js';
import { createDesktopHookSessionRunner } from './session-runner.desktop.js';
import { resolveHookInteraction } from './interactions.js';
import { listRecentHookSessions } from './recentSessions.js';
import { validateTelegramExternalUrl } from './telegramDeepLink.js';
import { validateXExternalUrl } from './xDeepLink.js';
import { validateFeishuExternalUrl } from './feishuDeepLink.js';
import { validateDiscordExternalUrl } from './discordDeepLink.js';
import { providerActionUrlFromIpc } from './providerActionUrlIpc.js';
import { isAppContentWindow } from '../windowFocusClassifier.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { setLifecycleAnnouncementFromIpc } from './lifecycleAnnouncementIpc.js';
import { setSlackCommunicationsFromIpc } from './slackCommunicationsIpc.js';
import { inspectOfficialHookSettings } from './store.js';
import { officialAccountFingerprint } from './accountFingerprint.js';
import {
  applyPushedWorkspacePrefs,
  prefsBindingKey,
  prefsProjectionTeams,
  prefsTeamIsCurrent,
} from './prefsChannelBinding.js';

const log = createLogger('hook-control');

registerPersistedInboxBinding(createPersistedInboxBinding(() => {
  const owner = getActiveAppSession();
  if (owner.mode !== 'cloud' || !owner.dataOwnerId || isAppSessionBoundaryPending()) return null;
  const fingerprint = currentAccountFingerprint();
  return fingerprint ? { root: ownerScopedUserDataPath(), fingerprint, settingsFile: 'slack-hook.json' } : null;
}, dialogueWorkspaceRoots, log));

let store: SlackHookStore | null = null;
let manager: HookControlManager | null = null;
let disposeAuthListener: (() => void) | null = null;
let cloudAuthorizationBrowser: AuthorizationBrowser | null = null;
let cloudAuthorizationWindows: HookAuthorizationWindows | null = null;
let cloudAuthorizationTeardown: Promise<void> = Promise.resolve();
function closeCloudAuthorizationWindows(): Promise<void> {
  const closing = cloudAuthorizationWindows?.dispose();
  cloudAuthorizationTeardown = Promise.all([cloudAuthorizationTeardown, closing]).then(() => {});
  return cloudAuthorizationTeardown;
}
onQuit('cloud-authorization-windows', () => cloudAuthorizationTeardown, 'async');
let observedAuthRealm: ReturnType<typeof authManager.getActiveAuthRealm> | null = null;
function hookControlAvailable(): boolean {
  return !isHostClientMode() && getAppCapabilities().canUseCindyAccountServices;
}

function requireHookControl(): void {
  if (!hookControlAvailable()) {
    throwIpcError('PERMISSION_DENIED', 'Cindy IM bots require a Cindy account.');
  }
}

export function readConfiguredOfficialImChannelsForSetup(): string[] {
  if (!hookControlAvailable() || !store) return [];
  const cfg = store.get();
  const channels: string[] = [];
  if (cfg.enabled) channels.push('slack');
  if (cfg.telegramEnabled) channels.push('telegram');
  if (cfg.feishuEnabled) channels.push('feishu');
  if (cfg.discordEnabled) channels.push('discord');
  if (cfg.wecomEnabled) channels.push('wecom');
  if (cfg.dingtalkEnabled) channels.push('dingtalk');
  if (cfg.taptapEnabled) channels.push('taptap');
  if (cfg.xEnabled) channels.push('x');
  return channels;
}

export function getHostHookPreferencesContext() {
  if (!hookControlAvailable() || !store || !manager) return null;
  const fingerprint = currentAccountFingerprint();
  if (inspectOfficialHookSettings(ownerScopedUserDataPath('slack-hook.json'), fingerprint, ownerScopedUserDataPath('hook-connections.json')).status !== 'ready') return null;
  const targets = [HOOK_CHAT_WORKSPACE_ALIAS, ...Object.keys(store.get().workspaces)].map((workspace) => ({
    channel: SHARED_PREFS_CHANNEL as typeof SHARED_PREFS_CHANNEL, teamId: null, workspace,
    label: workspace === HOOK_CHAT_WORKSPACE_ALIAS ? 'Cindy' : workspace,
  }));
  return { store, fingerprint,
    targets,
    refresh() { if (manager && !manager.refreshHello()) manager.sync(); },
    preferencesChanged() {
      broadcastSharedPrefs();
      syncSharedProjectPrefs();
    },
  };
}

function disabledHookView(): SlackHookView {
  return {
    enabled: false,
    lifecycleAnnouncement: DEFAULT_SLACK_LIFECYCLE_ANNOUNCEMENT,
    url: getClientEndpoint('slackHookWsUrl'),
    workspaces: {},
    status: 'disabled',
    lastError: null,
    binding: null,
    bindings: [],
    pendingBind: null,
    serverMultiTeam: false,
    telegram: {
      enabled: false,
      url: getClientEndpoint('telegramHookWsUrl'),
      status: 'disabled',
      lastError: null,
      available: false,
      capabilityPending: false,
      binding: null,
      defaultWorkspace: null,
    },
    x: {
      enabled: false,
      url: getClientEndpoint('xHookWsUrl'),
      status: 'disabled',
      lastError: null,
      available: false,
      capabilityPending: false,
      binding: null,
      defaultWorkspace: null,
    },
    feishu: {
      enabled: false,
      url: getClientEndpoint('feishuHookWsUrl'),
      status: 'disabled',
      lastError: null,
      available: false,
      capabilityPending: false,
      binding: null,
      defaultWorkspace: null,
    },
    discord: {
      enabled: false,
      url: getClientEndpoint('discordHookWsUrl'),
      status: 'disabled',
      lastError: null,
      available: false,
      capabilityPending: false,
      binding: null,
      defaultWorkspace: null,
    },
    wecom: {
      enabled: false,
      url: getClientEndpoint('wecomHookWsUrl'),
      status: 'disabled',
      lastError: null,
      available: false,
      capabilityPending: false,
      binding: null,
      defaultWorkspace: null,
    },
    dingtalk: {
      enabled: false,
      url: getClientEndpoint('dingtalkHookWsUrl'),
      status: 'disabled',
      lastError: null,
      available: false,
      capabilityPending: false,
      binding: null,
      defaultWorkspace: null,
    },
    taptap: {
      enabled: false,
      url: getClientEndpoint('taptapHookWsUrl'),
      status: 'disabled',
      lastError: null,
      available: false,
      capabilityPending: false,
      binding: null,
      defaultWorkspace: null,
    },
  };
}

function broadcastStatus(view: SlackHookView): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && isAppContentWindow(w)) {
      w.webContents.send(HOOK_CONTROL_EVENT.STATUS_CHANGED, view);
    }
  }
}

function parseWorkspacePrefsWrite(payload: unknown): {
  workspace: string;
  patch: HookPrefsPatch;
} {
  const p = requireObject(payload);
  const workspace = requireString(p.workspace, 'workspace');
  if (!HOOK_WORKSPACE_ALIAS_RE.test(workspace)) {
    throwIpcError('INVALID_PARAMS', 'workspace must match the alias format');
  }
  const rawPatch = requireObject(p.patch);
  const patch: HookPrefsPatch = {};
  for (const field of ['model', 'effort', 'agentKind', 'permissionMode'] as const) {
    const value = rawPatch[field];
    if (value === undefined) continue;
    if (value !== null && typeof value !== 'string') {
      throwIpcError('INVALID_PARAMS', `${field} must be a string or null`);
    }
    if (typeof value === 'string' && value.length > 128) {
      throwIpcError('INVALID_PARAMS', `${field} too long`);
    }
    patch[field] = value as string | null;
  }
  if (rawPatch.worktreeMode !== undefined) {
    const value = rawPatch.worktreeMode;
    if (value !== null && value !== 'on-demand' && value !== 'direct') {
      throwIpcError('INVALID_PARAMS', 'worktreeMode must be "on-demand", "direct", or null');
    }
    patch.worktreeMode = value;
  }
  return { workspace, patch };
}

const remotePrefsSnapshotGenerations = new Map<HookPrefsChannel, number>();

export function notifyHostWorkspaceProviderSourcesChanged(editedSharedWorkspaces: readonly string[] = []): void {
  for (const workspace of editedSharedWorkspaces) noteSharedPrefEdited(workspace);
  broadcastWorkspaceProviderSources(listWorkspaceProviderSources());
}

function broadcastWorkspaceProviderSources(entries: ReturnType<typeof listWorkspaceProviderSources>): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && isAppContentWindow(w)) {
      w.webContents.send(HOOK_CONTROL_EVENT.WORKSPACE_PROVIDER_SOURCE_CHANGED, entries);
    }
  }
}

function rebroadcastWorkspaceProviderSources(before?: string): void {
  try {
    const entries = listWorkspaceProviderSources();
    if (before === undefined || JSON.stringify(entries) !== before) {
      broadcastWorkspaceProviderSources(entries);
    }
  } catch (err) {
    log.warn(
      `workspace provider source broadcast failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function snapshotWorkspaceProviderSources(): string {
  try {
    return JSON.stringify(listWorkspaceProviderSources());
  } catch {
    return '';
  }
}

function broadcastSharedPrefs(): void {
  let view: SharedProjectPrefsView;
  try {
    view = { prefs: listSharedProjectPrefs() };
  } catch (err) {
    log.warn(`shared project prefs read failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && isAppContentWindow(w)) {
      w.webContents.send(HOOK_CONTROL_EVENT.SHARED_PREFS_CHANGED, view);
    }
  }
}

function channelProjectionTeams(channel: HookPrefsChannel): Array<string | null> {
  return prefsProjectionTeams(ensureInstances().manager.snapshot(), channel);
}

function syncSharedProjectPrefs(): void {
  for (const channel of OFFICIAL_PREFS_CHANNELS) {
    let changed: boolean;
    try {
      if (!isSharedPrefsAdopted(channel) || channelLiveBindingKey(channel) === null) continue;
      changed = projectSharedOntoChannel(channel, channelProjectionTeams(channel));
    } catch (err) {
      log.warn(
        `shared project prefs sync (${channel}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      changed = false;
    }
    if (changed) void mirrorWorkspacePrefs(channel);
  }
}

function settleChannelIntoShared(
  channel: HookPrefsChannel,
  snapshot: { before: HookWorkspacePrefs[]; server: HookWorkspacePrefs[] } | null,
): void {
  try {
    if (settleSharedProjectPrefs(channel, snapshot)) {
      broadcastSharedPrefs();
      rebroadcastWorkspaceProviderSources();
    }
  } catch (err) {
    log.warn(
      `shared project prefs update (${channel}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  syncSharedProjectPrefs();
}

function persistUnsolicitedServerPrefs(channel: HookPrefsChannel, prefs: HookWorkspacePrefs[]): void {
  try {
    const sourcesBefore = snapshotWorkspaceProviderSources();
    const applied = applyPushedWorkspacePrefs(ensureInstances().manager.snapshot(), channel, prefs);
    applyRetiredProjectNames();
    rebroadcastWorkspaceProviderSources(sourcesBefore);
    remotePrefsSnapshotGenerations.set(
      channel,
      (remotePrefsSnapshotGenerations.get(channel) ?? 0) + 1,
    );
    markWorkspacePrefsMigrated(channel);
    settleChannelIntoShared(channel, applied);
  } catch (err) {
    log.warn(
      `local workspace prefs replace (${channel}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function channelLiveBindingKey(channel: HookPrefsChannel): string | null {
  return hookControlAvailable() ? prefsBindingKey(ensureInstances().manager.snapshot(), channel) : null;
}

function channelMirrorTargetCurrent(channel: HookPrefsChannel, teamId: string | null): boolean {
  return channelLiveBindingKey(channel) !== null
    && prefsTeamIsCurrent(ensureInstances().manager.snapshot(), channel, teamId);
}

const mirrorWorkspacePrefs = createWorkspacePrefsMirror({
  getLiveBindingKey: channelLiveBindingKey,
  isMirrorTargetCurrent: channelMirrorTargetCurrent,
  getRemoteSnapshotGeneration: (channel) => remotePrefsSnapshotGenerations.get(channel) ?? 0,
  getRemotePrefs: (channel) => {
    const manager = ensureInstances().manager;
    return channel === 'slack'
      ? manager.getWorkspacePrefs()
      : manager.getProviderWorkspacePrefs(channel);
  },
  setRemotePrefs: async (channel, workspace, patch, teamId) => {
    const manager = ensureInstances().manager;
    if (channel === 'slack') await manager.setWorkspacePrefs(workspace, patch, teamId);
    else await manager.setProviderWorkspacePrefs(channel, workspace, patch);
  },
  onLocalPrefsChanged: (channel, snapshot) => {
    rebroadcastWorkspaceProviderSources();
    applyRetiredProjectNames();
    settleChannelIntoShared(channel, snapshot);
  },
  onError: (channel, err) => {
    log.warn(
      `workspace prefs mirror (${channel}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  },
});

function applyRetiredProjectNames(): void {
  if (!store) return;
  try {
    const config = store.get();
    const pairs = retiredAliasPairs(config.workspaces, config.retiredWorkspaces ?? {});
    if (pairs.length === 0) return;
    const sources = moveWorkspaceProviderSourcesToRenamed(pairs);
    if (sources !== null) broadcastWorkspaceProviderSources(sources);
    for (const channel of moveWorkspacePrefsToRenamed(pairs)) {
      void mirrorWorkspacePrefs(channel);
    }
    broadcastSharedPrefs();
  } catch (err) {
    log.warn(
      `moving IM project preferences to the renamed project failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function forgetReleasedProjectSettings(names: readonly string[]): void {
  if (names.length === 0) return;
  try {
    const sources = clearWorkspaceProviderSourcesFor(names);
    if (sources !== null) broadcastWorkspaceProviderSources(sources);
    const channels = clearWorkspacePrefsFor(names);
    broadcastSharedPrefs();
    for (const channel of channels) void mirrorWorkspacePrefs(channel);
  } catch (err) {
    log.warn(
      `clearing settings of removed IM projects failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function readPluginImProjectCatalog() {
  const { store: current } = ensureInstances();
  await projectWorkspaceSync.run();
  if (store !== current) throw new Error('IM project owner changed');
  return { workspaces: { ...current.get().workspaces },
    isCurrent: () => store === current,
    currentWorkspaces: () => current.get().workspaces };
}
export async function loadImControlProjectCatalog() {
  const { store: current } = ensureInstances();
  const catalog = await loadImProjectCatalog();
  if (!catalog || store !== current) return null;
  return withoutRemovedProjects(catalog, current.get().removedProjects ?? {});
}
function assertImProjectStore(current: SlackHookStore): void {
  if (store !== current) throwIpcError('PERMISSION_DENIED', 'IM project owner changed');
}
function offlineHookView(current: SlackHookStore): SlackHookView {
  const { workspaces, removedProjects } = current.get();
  return { ...disabledHookView(), workspaces, removedProjects };
}
export function currentImRemovedProjects(): Readonly<Record<string, string>> {
  return store?.get().removedProjects ?? {};
}
export function currentPluginImProjectWorkspaces(): Readonly<Record<string, string>> {
  return store?.get().workspaces ?? {};
}

const projectWorkspaceSync = createProjectWorkspaceSync({
  getStore: () => store,
  loadCatalog: loadImProjectCatalog,
  registerDirectory: async (directory) => {
    const registered = await registerImProjectDirectory(directory, { requireExisting: false });
    if (!registered.ok && registered.errorCode !== 'INVALID_ARGS' && registered.errorCode !== 'NOT_A_DIRECTORY') {
      throw new Error(`${registered.errorCode}: ${registered.message}`);
    }
  },
  onSynced: ({ changed, mappingChanged, releasedNames }) => {
    if (!store || !manager) return;
    forgetReleasedProjectSettings(releasedNames);
    applyRetiredProjectNames();
    if (!hookControlAvailable()) {
      if (changed) broadcastStatus(offlineHookView(store));
      return;
    }
    if (mappingChanged) manager.refreshHello();
    if (changed) broadcastStatus(manager.snapshot());
  },
  log,
});
let disposeProjectCatalogListener: (() => void) | null = null;

function broadcastTelegramBehavior(view: TelegramHookBehaviorState): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && isAppContentWindow(w)) {
      w.webContents.send(HOOK_CONTROL_EVENT.TELEGRAM_BEHAVIOR_CHANGED, view);
    }
  }
}

function currentAccountFingerprint(): string | null {
  const userId = authManager.getCurrentUserId();
  if (!userId) return null;
  return officialAccountFingerprint(CURRENT_CINDY_REGION, userId);
}

const officialBinding = createOfficialBindingControl({
  manager: () => {
    requireHookControl();
    return ensureInstances().manager;
  },
  captureAccount: captureChannelAccount,
  listKnownGroups: listTelegramKnownGroupsForStableBinding,
  userScreenOpener: true,
});



function ensureInstances(): { store: SlackHookStore; manager: HookControlManager } {
  if (!store) {
    store = createSlackHookStore({
      filePath: ownerScopedUserDataPath('slack-hook.json'),
      legacyFilePath: ownerScopedUserDataPath('hook-connections.json'),
      defaultUrl: () => getClientEndpoint('slackHookWsUrl'),
      getAccountFingerprint: currentAccountFingerprint,
      cleanupLegacySecrets: (legacyIds) => {
        const dir = path.join(app.getPath('userData'), 'safe-storage');
        for (const legacyId of legacyIds) {
          try {
            fs.unlinkSync(path.join(dir, `hook-conn-${legacyId}.enc`));
          } catch {
          }
        }
      },
      log,
    });
  }
  if (!manager) {
    const mediaStore = createHookMediaStore();
    const hookBindings = createHookBindingStore({
      filePath: ownerScopedUserDataPath('hook-bindings.json'),
      log,
    });
    const dispatcher = createHookDispatcher({
      getConnection: (connectionId) => {
        const config = store!.get();
        const provider = connectionId.split(':').pop() ?? '';
        const metaByProvider: Record<
          string,
          { name: string; url: string; enabled: boolean } | undefined
        > = {
          telegram: {
            name: `${BRAND_NAME} Telegram`,
            url: getClientEndpoint('telegramHookWsUrl'),
            enabled: config.telegramEnabled,
          },
          x: {
            name: `${BRAND_NAME} X`,
            url: getClientEndpoint('xHookWsUrl'),
            enabled: config.xEnabled,
          },
          feishu: {
            name: `${BRAND_NAME} Feishu`,
            url: getClientEndpoint('feishuHookWsUrl'),
            enabled: config.feishuEnabled,
          },
          discord: {
            name: `${BRAND_NAME} Discord`,
            url: getClientEndpoint('discordHookWsUrl'),
            enabled: config.discordEnabled,
          },
          wecom: {
            name: `${BRAND_NAME} WeCom`,
            url: getClientEndpoint('wecomHookWsUrl'),
            enabled: config.wecomEnabled,
          },
          dingtalk: {
            name: `${BRAND_NAME} DingTalk`,
            url: getClientEndpoint('dingtalkHookWsUrl'),
            enabled: config.dingtalkEnabled,
          },
          taptap: {
            name: `${BRAND_NAME} TapTap`,
            url: getClientEndpoint('taptapHookWsUrl'),
            enabled: config.taptapEnabled,
          },
          slack: {
            name: `${BRAND_NAME} Slack`,
            url: store!.effectiveUrl(),
            enabled: config.enabled,
          },
        };
        const meta = metaByProvider[provider];
        if (!meta) return null;
        return {
          id: connectionId,
          name: meta.name,
          url: meta.url,
          enabled: meta.enabled,
          companionBotId: provider === 'x'
            ? config.xCompanionBotId ?? null
            : config.companionBotIds?.[provider as OfficialCompanionProvider] ?? null,
          workspaces: lookupWorkspaces(config.workspaces, config.retiredWorkspaces ?? {}),
          retiredWorkspaceNames: Object.keys(config.retiredWorkspaces ?? {}).filter(
            (name) => !Object.hasOwn(config.workspaces, name),
          ),
          removedProjectRoots: Object.values(config.removedProjects ?? {}),
          createdAt: 0,
        };
      },
      bindings: hookBindings,
      terminalLedger: createHookRequestLedger({
        filePath: ownerScopedUserDataPath('hook-request-ledger.json'),
        releaseMedia: mediaStore.release,
        log,
      }),
      mediaStore,
      runner: createDesktopHookSessionRunner({
        log,
        attachmentRoot: () => path.join(app.getPath('userData'), 'hook-attachments'),
      }),
      resolveCompanionTarget: (botId, externalKey, subject, provider) =>
        resolveOfficialCompanionTarget(provider, botId, externalKey, subject),
      buildContextPrefix: (payload) =>
        buildGroupContextPrefix(payload, true, {
          ownerName: manager
            ? resolveOfficialOwnerDisplayName(manager.snapshot(), payload.externalKey)
            : null,
        }),
      collectGroupHistoryImages: (...args) => collectOfficialGroupHistoryImages({
        resolveGroupHistoryImageFile, warn: message => log.warn(message),
      }, ...args),
      onDemandWorktree: true,
      isDirectWorkspace: (alias) => getSharedProjectPref(alias).worktreeMode === 'direct',
      prepareWorktree: async (workingDir, options) => {
        try {
          const prepOptions =
            options?.signal || options?.onProgress
              ? {
                  ...(options.signal ? { signal: options.signal } : {}),
                  ...(options.onProgress ? { onProgress: options.onProgress } : {}),
                }
              : undefined;
          const owner = getCurrentDbClientSnapshot();
          const prep = await prepareHandoffWorktree(
            {
              getForSession: WorktreeManager.getForSession,
              listAll: WorktreeManager.listAll,
              detectCwd: WorktreeManager.detectCwd,
              suggestName: WorktreeManager.suggestName,
              listBranches: WorktreeManager.listBranches,
              resolveCommit: WorktreeManager.revParseCommit,
              createWorktree: (request, options) => WorktreeManager.createWorktree(request, { ...options, awaitFullCheckout: true, deferDbSync: true }),
              createId: () => options?.sessionId ?? randomUUID(),
              ...handoffSourceResolvers,
            },
            undefined,
            workingDir,
            prepOptions,
          );
          if (!prep.ok) return { ok: false, message: prep.message };
          const assertOwnerCurrent = () => {
            if (owner && getCurrentDbClientSnapshot() !== owner) {
              throw new Error('Project account changed');
            }
          };
          return {
            ok: true,
            sessionId: prep.sessionId,
            path: prep.meta.path,
            cleanup: async () => {
              await WorktreeManager.discardPrecreatedWorktree(prep.sessionId, prep.meta.path, {
                assertWriteAllowed: assertOwnerCurrent,
                canRemove: async () => {
                  assertOwnerCurrent();
                  const current = await getSessionRowSnapshotStrict(prep.sessionId);
                  assertOwnerCurrent();
                  const isInsidePrepared = (dir: string | null | undefined): boolean => {
                    if (!dir) return false;
                    if (workingDirEquals(dir, prep.meta.path)) return true;
                    const rel = path.relative(path.resolve(prep.meta.path), path.resolve(dir));
                    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
                  };
                  return ![current?.worktreePath, current?.workingDir, getMakerIfReady()?.getSession(prep.sessionId)?.workDir]
                    .some(isInsidePrepared);
                },
              });
            },
          };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      },
      dialogue: {
        rootDir: dialogueWorkspaceRootDir,
        rootDirs: dialogueWorkspaceRoots,
        allocateDir: async (sessionId) => ensureDialogueWorkspaceDir(sessionId, Date.now()),
      },
      abortSession: async (sessionId) => {
        const session = getMaker().getSession(sessionId);
        if (!session) return;
        try {
          getAgentIslandService()?.handleSessionStopped(
            sessionId,
            session.getCurrentTurnId?.() ?? null,
          );
        } catch (error) {
          log.warn('Agent Island session stop update failed before hook provider abort', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        await session.abort();
      },
      stopSessionExplicitly: (sessionId) => stopSessionTurnExplicitly(sessionId, { trigger: 'chat-command' }),
      archiveSessionRow: async (sessionId) => {
        await patchSessionMetaInDb(sessionId, { status: 'archived' }, {
          isBusyForArchive: isTaskBusyForArchive,
        });
      },
      resolveInteraction: resolveHookInteraction,
      subscribeUiContinuation: onUiContinuation,
      subscribeChannelTurn: (listener) => onChannelTurn((session, phase, source) => listener(session.id, session.workDir, phase, source)),
      resolveFeishuBackgroundTarget: resolveOfficialFeishuBackgroundTarget,
      subscribeUiSessionIntervention: onUiSessionIntervention,
      subscribeUiTurnDispatching: onUiTurnDispatching,
      subscribeUiTurnUndispatched: onUiTurnUndispatched,
      accountInitiallyActive: false,
      telegramCommandMenus: () => buildOfficialBotCommandMenus((key, locale) => t(key, locale)),
      resolveOwnerDisplayName: (_connectionId, externalKey) =>
        manager ? resolveOfficialOwnerDisplayName(manager.snapshot(), externalKey) : null,
      getLocale: () => getResolvedMainLocale(),
      log,
    });
    const instance = getInstanceConfig();
    if (instance) {
      cloudAuthorizationBrowser ??= new AuthorizationBrowser(() => launchAuthorizationBrowser(instance.userDataDir));
      cloudAuthorizationWindows = new HookAuthorizationWindows(cloudAuthorizationBrowser,
        () => log.warn('Cloud authorization window cleanup failed'));
    }
    const uploadConsent = new SlackUploadAuthorizer((event) => log.info(`Slack upload authorization: ${event}`));
    manager = createHookControlManager({
      durableInbox: getTaskInboxIngress,
      readInboxDeliveryReceipt,
      onSlackBindUpdate: payload => uploadConsent.onUpdate(payload),
      onSlackToolProviderEnabledChanged: () => {
        invalidatePiEnvironment();
        void getMakerIfReady()?.syncLiveSessionsMcp({ reason: 'slack-binding' }).catch((error) => {
          log.warn('Slack MCP hot-mount sync failed', { error: String(error) });
        });
      },
      store,
      isAvailable: hookControlAvailable,
      createTransport: createDesktopHookTransport,
      resolveTelegramDispatcher: (url, options) => resolveOutboundDispatcher(url, options),
      getTelegramUrl: () => getClientEndpoint('telegramHookWsUrl'),
      getXUrl: () => getClientEndpoint('xHookWsUrl'),
      getFeishuUrl: () => getClientEndpoint('feishuHookWsUrl'),
      getDiscordUrl: () => getClientEndpoint('discordHookWsUrl'),
      getWecomUrl: () => getClientEndpoint('wecomHookWsUrl'),
      getDingtalkUrl: () => getClientEndpoint('dingtalkHookWsUrl'),
      getTaptapUrl: () => getClientEndpoint('taptapHookWsUrl'),
      getAuthToken: async () => {
        if (!hookControlAvailable()) return null;
        const token = authManager.getAccessToken();
        if (token) return token;
        const ok = await authManager.refresh().catch(() => false);
        return ok ? authManager.getAccessToken() : null;
      },
      refreshAuthToken: () =>
        hookControlAvailable() ? authManager.refresh().catch(() => false) : Promise.resolve(false),
      deviceInfo: () => ({
        deviceId: authManager.getDeviceId(),
        deviceName: os.hostname(),
      }),
      agents: getMaker().listAvailableAgents(),
      notifyStatus: (view) => {
        if (view.status !== 'connected') uploadConsent.cancel();
        cloudAuthorizationWindows?.update(view);
        broadcastStatus(view);
      },
      notifyPrefs: (view) => {
        persistUnsolicitedServerPrefs('slack', view.prefs);
      },
      notifyProviderPrefs: (view) => {
        if (
          view.provider === 'slack' || view.provider === 'discord' || view.provider === 'wecom' ||
          view.provider === 'dingtalk' || view.provider === 'taptap'
        ) return;
        persistUnsolicitedServerPrefs(view.provider, view.prefs);
      },
      onHookReadyForPrefsMirror: (provider) => {
        if (provider === 'discord' || provider === 'wecom' || provider === 'dingtalk' || provider === 'taptap') return;
        void mirrorWorkspacePrefs(provider);
      },
      notifyTelegramBehavior: broadcastTelegramBehavior,
      dispatcher,
      getAccountFingerprint: currentAccountFingerprint,
      accountInitiallyActive: false,
      listRecentSessions: () => {
        const { workspaces, removedProjects } = store!.get();
        return listRecentHookSessions(workspaces, removedProjects);
      },
      syncProjectWorkspaces: () => projectWorkspaceSync.run(),
      listAgentModels: listHookAgentModels,
      openExternalUrl: (url) => {
        const opened = cloudAuthorizationWindows
          ? cloudAuthorizationWindows.open('slack', url)
          : shell.openExternal(url);
        void opened.catch(() => log.warn('Slack authorization browser could not open'));
      },
      openTelegramUrl: (url) => officialBinding.deliverUrl('telegram', validateTelegramExternalUrl(url), (safeUrl) =>
        cloudAuthorizationWindows?.pending('telegram') ? cloudAuthorizationWindows.open('telegram', safeUrl) : shell.openExternal(safeUrl)),
      openXUrl: (url) => officialBinding.deliverUrl('x', validateXExternalUrl(url), (safeUrl) =>
        cloudAuthorizationWindows?.pending('x') ? cloudAuthorizationWindows.open('x', safeUrl) : shell.openExternal(safeUrl)),
      openFeishuUrl: (url) => officialBinding.deliverUrl('feishu', validateFeishuExternalUrl(url), (safeUrl) =>
        cloudAuthorizationWindows?.pending('feishu') ? cloudAuthorizationWindows.open('feishu', safeUrl) : shell.openExternal(safeUrl)),
      openDiscordUrl: (url) => officialBinding.deliverUrl('discord', validateDiscordExternalUrl(url), (safeUrl) => shell.openExternal(safeUrl)),
      log,
    });
    const m = manager;
    registerGroupImageReader(async (lane, downloadToken) => {
      if (!hookControlAvailable()) return null;
      const binding = m.snapshot().telegram.binding;
      if (binding?.state !== 'confirmed' || lane.provider !== `telegram:${binding.principalId}`)
        return null;
      const token = authManager.getAccessToken();
      if (!token) return null;
      const bytes = await fetchOfficialGroupImage(
        getClientEndpoint('telegramHookWsUrl'),
        token,
        downloadToken,
      );
      const current = m.snapshot().telegram.binding;
      return hookControlAvailable() &&
        current?.state === 'confirmed' &&
        current.bindingId === binding.bindingId &&
        current.principalId === binding.principalId
        ? bytes
        : null;
    });
    registerSlackToolBridge({
      authorizeUpload: async input => {
        const bridge = getGhostSetupInteractionBridge();
        if (!bridge || !hookControlAvailable()) return 'unavailable';
        return uploadConsent.request(input, m, (card, team) => {
          return openRetryableAuthorizationCard(card, { bridge, openExternal: url => shell.openExternal(url),
            copy: { title: t('pluginDeviceAuthorization.slackTitle'),
              description: slackFileConsentDescription(t, team, input) } });
        });
      },
      availability: () =>
        hookControlAvailable()
          ? m.getSlackToolAvailability()
          : {
              connected: false,
              bound: false,
              serverSupportsTools: false,
              binding: null,
              multiTeam: false,
              bindings: [],
            },
      callTool: (tool, args, teamId) =>
        hookControlAvailable()
          ? m.callSlackTool(tool, args, teamId)
          : Promise.resolve({
              ok: false as const,
              error: {
                code: 'PERMISSION_DENIED',
                message: 'Slack Hook requires a Cindy account.',
              },
            }),
    });
    registerImOutboundBridge({
      availability: () =>
        hookControlAvailable()
          ? m.getOfficialImAvailability()
          : {
              telegram: { provider: 'telegram', enabled: false, connected: false, bound: false, serverSupportsOutbound: false, serverSupportsOutboundV2: false, bindings: [] },
              feishu: { provider: 'feishu', enabled: false, connected: false, bound: false, serverSupportsOutbound: false, serverSupportsOutboundV2: false, bindings: [] },
              discord: { provider: 'discord', enabled: false, connected: false, bound: false, serverSupportsOutbound: false, serverSupportsOutboundV2: false, bindings: [] },
              wecom: { provider: 'wecom', enabled: false, connected: false, bound: false, serverSupportsOutbound: false, serverSupportsOutboundV2: false, bindings: [] },
              dingtalk: { provider: 'dingtalk', enabled: false, connected: false, bound: false, serverSupportsOutbound: false, serverSupportsOutboundV2: false, bindings: [] },
            },
      callTool: (provider, tool, args) =>
        hookControlAvailable()
          ? m.callOfficialImTool(provider, tool, args)
          : Promise.resolve({
              ok: false as const,
              error: {
                code: 'PERMISSION_DENIED',
                message: 'Official IM bots require a Cindy account.',
              },
            }),
      listOfficialTelegramLocalGroups: async (principalId) => {
        if (!hookControlAvailable()) return [];
        try {
          return await listTelegramKnownGroups(principalId);
        } catch {
          return [];
        }
      },
      readOfficialTelegramLocalMessages: async (args) => {
        if (!hookControlAvailable()) return [];
        try {
          return await readOfficialTelegramLocalMessages(args);
        } catch {
          return [];
        }
      },
    });
  }
  return { store, manager };
}

function assertTrustedHookControlSender(event: IpcMainInvokeEvent): void {
  assertTrustedAppRendererEvent(event);
}

type HookControlIpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function registerTrustedHookControlHandler(channel: string, handler: HookControlIpcHandler): void {
  registerCloudDomainCall(channel, (...args) => handler(undefined as unknown as IpcMainInvokeEvent, ...args));
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedHookControlSender(event);
    return handler(event, ...args);
  });
}

const companionBindingDeps: CompanionBindingDeps = {
  requireAvailable: () => requireHookControl(),
  captureAccount: () => captureChannelAccount(),
  instances: () => ensureInstances(),
  requireCompanion: (botId) => requireXCompanion(botId),
  broadcast: (view) => broadcastStatus(view),
};

export async function changeXCompanionBinding(botId: string | null, expectedBotId: string | null) {
  return changeCompanionBinding(companionBindingDeps, { provider: 'x', botId, expectedBotId });
}

export async function changeProviderCompanionBinding(
  provider: OfficialCompanionProvider,
  botId: string | null,
  expectedBotId: string | null,
) {
  assertDesktopImWritable(provider);
  return changeCompanionBinding(companionBindingDeps, { provider, botId, expectedBotId });
}

export function clearOfficialCompanionAssignments(botId: string): void {
  if (!botId || !store) return;
  try {
    const current = store.get().companionBotIds;
    if (!current) return;
    let changed = false;
    for (const provider of ['slack', 'telegram', 'feishu', 'discord', 'x', 'wecom', 'dingtalk', 'taptap'] as const) {
      if (current[provider] === botId) {
        store.setCompanionBotId(provider, null);
        changed = true;
      }
    }
    if (changed && manager) {
      broadcastStatus(manager.snapshot());
    }
  } catch (err) {
    log.warn(`clear official companion assignments on delete failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function readXCompanionSummary(): { available: boolean; visible: boolean; enabled: boolean; connected: boolean; companionBotId: string | null } {
  const x = hookControlAvailable() ? ensureInstances().manager.snapshot().x : disabledHookView().x;
  return {
    available: x.available,
    visible: x.url.length > 0 || x.capabilityPending || x.available || x.enabled,
    enabled: x.enabled,
    connected: x.binding?.state === 'confirmed',
    companionBotId: x.companionBotId ?? null,
  };
}

export function registerClientHookControlIpc(): void {
  registerUnsupportedClientHookControl((channel, reject) => {
    ipcMain.handle(channel, event => {
      assertTrustedAppRendererEvent(event);
      return reject();
    });
  });
}

export function registerHookControlIpc(): void {
  if (isHostClientMode()) return;
  setOfficialTelegramRemoteStatus(() => manager && hookControlAvailable()
    ? projectOfficialTelegramStatus(manager.snapshot().telegram) : undefined);
  setOrgImLaneSource('wecom', () => manager && hookControlAvailable() ? manager.snapshot().wecom : null);
  setOrgImLaneSource('dingtalk', () => manager && hookControlAvailable() ? manager.snapshot().dingtalk : null);
  configureCloudHookManagement(() => { requireHookControl(); return ensureInstances().manager; });
  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.GET, async () => {
    if (!hookControlAvailable()) {
      const { store: current } = ensureInstances();
      await readPluginImProjectCatalog();
      return { hook: offlineHookView(current) };
    }
    const hook = ensureInstances().manager.snapshot();
    projectWorkspaceSync.schedule();
    return { hook };
  });
  disposeProjectCatalogListener?.();
  disposeProjectCatalogListener = onProjectCatalogChanged(() => {
    if (store) projectWorkspaceSync.schedule();
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SET_ENABLED, (_e, payload) => {
    requireHookControl();
    return setSlackHookEnabled(ensureInstances().manager, payload);
  });

  registerTrustedHookControlHandler(
    HOOK_CONTROL_INVOKE.SET_LIFECYCLE_ANNOUNCEMENT,
    (_e, payload) => {
      requireHookControl();
      const { manager: m } = ensureInstances();
      const p = requireObject(payload);
      if (typeof p.enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
      }
      return setLifecycleAnnouncementFromIpc(m, p.enabled, log);
    },
  );

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SET_PROVIDER_ENABLED, (_e, payload) => {
    requireHookControl();
    officialBinding.authorizeLane(payload);
    return setOfficialProviderEnabled(ensureInstances().manager, payload);
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_BIND_START, (_e, payload) => officialBinding.bindStart(payload));
  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_BIND_CANCEL, (_e, payload) => officialBinding.bindCancel(payload));
  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_BIND_CONFIRM, (_e, payload) => officialBinding.bindConfirm(payload));
  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_BIND_SELECT, (_e, payload) => officialBinding.bindSelect(payload));

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_BIND_REVOKE, (_e, payload) => {
    requireHookControl();
    return revokeOfficialProviderBinding(ensureInstances().manager, payload);
  });

  registerCloudDomainCall(CLOUD_HOOK_PROVIDER_ACTION_URL, (payload) => {
    requireHookControl();
    const provider = requireNeutralProvider(payload);
    return providerActionUrlFromIpc(ensureInstances().manager, provider, requireObject(payload).action);
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION, (_e, payload) => officialBinding.openAction(payload));

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.ADD_PROJECT, async (_e, payload) => {
    const { manager: m, store: current } = ensureInstances();
    return addOfficialProject({
      register: (directory) => registerImProjectDirectory(directory),
      syncWorkspaces: (directory) => projectWorkspaceSync.setProjectRemoved(directory, false, () => assertImProjectStore(current)),
      isOwnerCurrent: () => store === current,
      view: () => hookControlAvailable() ? m.snapshot() : offlineHookView(current),
    }, payload);
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.REMOVE_PROJECT, async (_e, payload) => {
    const { manager: m, store: current } = ensureInstances();
    return removeOfficialProject({
      removeFromIm: (directory) => projectWorkspaceSync.setProjectRemoved(directory, true, () => assertImProjectStore(current)),
      isOwnerCurrent: () => store === current,
      view: () => hookControlAvailable() ? m.snapshot() : offlineHookView(current),
    }, payload);
  });

  registerTrustedHookControlHandler(
    HOOK_CONTROL_INVOKE.SET_PROVIDER_DEFAULT_WORKSPACE,
    (_e, payload) => {
      requireHookControl();
      const { store: s, manager: m } = ensureInstances();
      return setOfficialProviderDefaultWorkspace(s, m, payload);
    },
  );

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SET_PROVIDER_COMPANION, async (_e, payload) => {
    const change = parseProviderCompanionChange(payload);
    return { hook: await changeProviderCompanionBinding(change.provider, change.botId, change.expectedBotId) };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SET_X_COMPANION, async (_e, payload) => {
    const p = requireObject(payload);
    return {
      hook: await changeXCompanionBinding(
        requireNullableString(p.botId, 'botId'),
        requireNullableString(p.expectedBotId, 'expectedBotId'),
      ),
    };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.BIND_REVOKE, () => {
    requireHookControl();
    if (!ensureInstances().manager.bindRevoke()) {
      throwIpcError('HOOK_NOT_CONNECTED', 'slack hook is not connected');
    }
    return { ok: true as const };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.ADD_BINDING, () => {
    requireHookControl();
    return addOfficialBinding(ensureInstances().manager);
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.REBIND_TEAM, (_e, payload) => {
    const teamId = requireTeamId(payload);
    requireHookControl();
    return rebindOfficialTeam(ensureInstances().manager, teamId);
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SET_SLACK_COMMUNICATIONS, (_e, payload) => {
    requireHookControl();
    return setSlackCommunicationsFromIpc(ensureInstances().manager, payload);
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.REVOKE_TEAM, async (_e, payload) => {
    requireHookControl();
    const teamId = requireTeamId(payload);
    return revokeOfficialTeam(ensureInstances().manager, teamId);
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.CANCEL_PENDING_BIND, () => officialBinding.cancelPendingBind());

  const writeSharedProjectPref = (payload: unknown): void => {
    const parsed = parseWorkspacePrefsWrite(payload);
    try {
      if (hookControlAvailable()) adoptReadyChannels();
      setSharedProjectPref(parsed.workspace, parsed.patch);
    } catch (err) {
      log.warn(
        `shared project prefs write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throwIpcError('INTERNAL', 'failed to persist workspace prefs');
    }
    broadcastSharedPrefs();
    if (hookControlAvailable()) syncSharedProjectPrefs();
  };

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SHARED_PREFS_GET, async () => {
    try {
      if (hookControlAvailable()) {
        ensureInstances();
        if (adoptReadyChannels().length > 0) syncSharedProjectPrefs();
      }
      return { prefs: { prefs: listSharedProjectPrefs() } satisfies SharedProjectPrefsView };
    } catch (err) {
      log.warn(`shared project prefs read failed: ${err instanceof Error ? err.message : String(err)}`);
      throwIpcError('INTERNAL', 'failed to read workspace prefs');
    }
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SHARED_PREFS_SET, async (_e, payload) => {
    if (hookControlAvailable()) ensureInstances();
    writeSharedProjectPref(payload);
    return { prefs: { prefs: listSharedProjectPrefs() } satisfies SharedProjectPrefsView };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.FEISHU_GROUPS_LIST, async (_e, payload) => {
    requireHookControl();
    const { store, manager } = ensureInstances();
    return listOfficialFeishuGroups(store, manager, payload, captureChannelAccount());
  });
  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.FEISHU_GROUP_SETTINGS_SET, async (_e, payload) => {
    requireHookControl();
    const { store, manager } = ensureInstances();
    const assertAccount = captureChannelAccount();
    return setOfficialFeishuGroupSettings(store, manager, payload, () => {
      assertAccount();
      requireHookControl();
      if (ensureInstances().manager !== manager) throwIpcError('PRECONDITION_FAILED', 'Official IM settings changed');
    });
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.TELEGRAM_BEHAVIOR_GET, async (_e, payload) => {
    requireHookControl();
    const bindingId = requireString(requireObject(payload).bindingId, 'bindingId');
    try {
      return { behavior: await ensureInstances().manager.getTelegramBehavior(bindingId) };
    } catch (err) {
      throwHookPrefsError(err);
    }
  });

  registerTrustedHookControlHandler(
    HOOK_CONTROL_INVOKE.TELEGRAM_BEHAVIOR_SET,
    async (_e, payload) => {
      requireHookControl();
      const request = requireObject(payload);
      const bindingId = requireString(request.bindingId, 'bindingId');
      const raw = requireObject(request.patch);
      const patch: TelegramHookBehaviorPatch = {};
      if (raw.emojiReactions !== undefined) {
        if (!['off', 'minimal', 'expressive'].includes(String(raw.emojiReactions))) {
          throwIpcError('INVALID_PARAMS', 'emojiReactions is invalid');
        }
        patch.emojiReactions = raw.emojiReactions as TelegramHookBehaviorPatch['emojiReactions'];
      }
      if (raw.replyQuoteDm !== undefined) {
        if (!['off', 'first'].includes(String(raw.replyQuoteDm))) {
          throwIpcError('INVALID_PARAMS', 'replyQuoteDm is invalid');
        }
        patch.replyQuoteDm = raw.replyQuoteDm as TelegramHookBehaviorPatch['replyQuoteDm'];
      }
      if (raw.replyQuoteGroup !== undefined) {
        if (!['off', 'first', 'all'].includes(String(raw.replyQuoteGroup))) {
          throwIpcError('INVALID_PARAMS', 'replyQuoteGroup is invalid');
        }
        patch.replyQuoteGroup = raw.replyQuoteGroup as TelegramHookBehaviorPatch['replyQuoteGroup'];
      }
      if (Object.keys(patch).length === 0) {
        throwIpcError('INVALID_PARAMS', 'behavior patch must not be empty');
      }
      try {
        return { behavior: await ensureInstances().manager.setTelegramBehavior(bindingId, patch) };
      } catch (err) {
        throwHookPrefsError(err);
      }
    },
  );

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.TELEGRAM_GROUPS_LIST, (_e, payload) => officialBinding.telegramGroupsList(payload));

  registerTrustedHookControlHandler(
    HOOK_CONTROL_INVOKE.TELEGRAM_GROUP_ACTIVATION_SET,
    async (_e, payload) => {
      requireHookControl();
      const p = requireObject(payload);
      const bindingId = requireString(p.bindingId, 'bindingId');
      const chatId = requireString(p.chatId, 'chatId');
      if (chatId.length > 32 || !/^-?[0-9]+$/.test(chatId)) {
        throwIpcError('INVALID_PARAMS', 'chatId is invalid');
      }
      if (p.mode !== 'mention' && p.mode !== 'always') {
        throwIpcError('INVALID_PARAMS', 'mode must be mention or always');
      }
      try {
        return {
          behavior: await ensureInstances().manager.setTelegramGroupActivation(
            bindingId,
            chatId,
            p.mode,
          ),
        };
      } catch (err) {
        throwHookPrefsError(err);
      }
    },
  );

  registerTrustedHookControlHandler(
    HOOK_CONTROL_INVOKE.WORKSPACE_PROVIDER_SOURCE_GET,
    async () => ({ entries: listWorkspaceProviderSources() }),
  );

  registerTrustedHookControlHandler(
    HOOK_CONTROL_INVOKE.WORKSPACE_PROVIDER_SOURCE_SET,
    async (_e, payload) => {
      const p = requireObject(payload);
      const channel = requireString(p.channel, 'channel');
      if (
        channel !== 'slack' &&
        channel !== 'telegram' &&
        channel !== 'x' &&
        channel !== 'feishu' &&
        channel !== 'shared'
      ) {
        throwIpcError('INVALID_PARAMS', 'channel must be slack, telegram, x, feishu or shared');
      }
      const workspace = requireString(p.workspace, 'workspace');
      if (!HOOK_WORKSPACE_ALIAS_RE.test(workspace)) {
        throwIpcError('INVALID_PARAMS', 'workspace must match the alias format');
      }
      const teamId =
        p.teamId === undefined || p.teamId === null ? null : requireString(p.teamId, 'teamId');
      if (teamId !== null && teamId.length > 64) {
        throwIpcError('INVALID_PARAMS', 'teamId too long');
      }
      const providerId =
        p.providerId === undefined || p.providerId === null
          ? null
          : requireString(p.providerId, 'providerId');
      if (providerId !== null && providerId.length > 128) {
        throwIpcError('INVALID_PARAMS', 'providerId too long');
      }
      const agentDeviceId = p.agentDeviceId == null ? null : requireString(p.agentDeviceId, 'agentDeviceId');
      if (agentDeviceId && (!/^[A-Za-z0-9_.:-]{1,128}$/.test(agentDeviceId) || !providerId)) {
        throwIpcError('INVALID_PARAMS', 'remote provider route invalid');
      }
      const modelGroup = p.modelGroup == null ? null : requireString(p.modelGroup, 'modelGroup');
      if (modelGroup && (modelGroup.length > 128 || !providerId)) {
        throwIpcError('INVALID_PARAMS', 'workspace modelGroup invalid');
      }
      const existing = listWorkspaceProviderSources();
      const isReplace = existing.some(
        (e) => e.channel === channel && e.teamId === teamId && e.workspace === workspace,
      );
      if (
        providerId !== null &&
        !isReplace &&
        existing.length >= HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES
      ) {
        throwIpcError('INVALID_PARAMS', 'too many workspace provider source entries');
      }
      let entries: ReturnType<typeof setWorkspaceProviderSource>;
      try {
        entries = setWorkspaceProviderSource(channel, teamId, workspace, providerId, agentDeviceId, modelGroup);
        if (channel === 'shared') noteSharedPrefEdited(workspace);
      } catch (err) {
        log.warn(
          `workspace provider source write failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        throwIpcError('INTERNAL', 'failed to persist workspace provider source');
      }
      broadcastWorkspaceProviderSources(entries);
      return { entries };
    },
  );

  observedAuthRealm = authManager.getActiveAuthRealm();
  disposeAuthListener = authManager.onAuthStateChange(() => {
    const nextRealm = authManager.getActiveAuthRealm();
    const realmChanged = observedAuthRealm !== null && observedAuthRealm !== nextRealm;
    observedAuthRealm = nextRealm;
    if (!hookControlAvailable()) {
      void stopHookControlAccount().catch((err: unknown) => {
        log.warn(
          `hook-control account deactivation failed (${err instanceof Error ? err.name : 'unknown'})`,
        );
      });
    } else if (realmChanged) {
      manager?.sync();
    }
  });

  log.info('hook-control ipc registered');
}

export function readXCompanionAssignment(): { botId: string; enabled: boolean } | null {
  const config = store?.get();
  return config?.xCompanionBotId ? { botId: config.xCompanionBotId, enabled: config.xEnabled } : null;
}

export function startHookControlAccount(): void {
  if (!hookControlAvailable()) return;
  ensureInstances().manager.activateAccount();
  void projectWorkspaceSync.run();
  try {
    const cleared = clearLegacyGlobalDefaultsOnce({
      isCustomized: () =>
        readImDefaultSettingsState().isCustomized || readImDefaultSettingsState('slack').isCustomized,
      isUnreadable: isImDefaultSettingsUnreadable,
      reset: () => {
        resetImDefaultSettingsGlobal();
        resetImDefaultSettingsChannel('slack');
      },
    });
    if (cleared) log.info('legacy global IM defaults cleared on upgrade');
  } catch (err) {
    log.warn(`clearing legacy global IM defaults failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    if (adoptReadyChannels().length > 0) broadcastSharedPrefs();
  } catch (err) {
    log.warn(`shared project prefs adoption failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  syncSharedProjectPrefs();
}

export async function stopHookControlAccount(): Promise<void> {
  await closeCloudAuthorizationWindows();
  if (manager) await manager.deactivateAccount();
}

export function resetHookControlOwnerBoundary(options?: { clearPersisted?: boolean }): void {
  void closeCloudAuthorizationWindows();
  cloudAuthorizationWindows = null;
  mirrorWorkspacePrefs.invalidateOwnerBoundary();
  unregisterSlackToolBridge();
  unregisterImOutboundBridge();
  registerGroupImageReader(null);
  resetGroupContextCursorsSafely(options);
  manager?.dispose();
  manager = null;
  store = null;
}
export function disposeHookControl(): void {
  disposeAuthListener?.();
  disposeAuthListener = null;
  disposeProjectCatalogListener?.();
  disposeProjectCatalogListener = null;
  observedAuthRealm = null;
  resetHookControlOwnerBoundary({ clearPersisted: false });
}
