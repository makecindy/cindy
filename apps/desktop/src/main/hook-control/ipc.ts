import { configureCloudHookManagement } from '../host-settings/managementBots.js';
import { registerCloudDomainCall } from '../host-settings/managementCalls.js';
import { CLOUD_HOOK_PROVIDER_ACTION_URL } from '../../shared/cloudImSettings.js';
import { getInstanceConfig } from '../instance-runtime/config.js';
import { AuthorizationBrowser, launchAuthorizationBrowser } from '../instance-runtime/authorization-browser.js';
import { HookAuthorizationWindows } from '../instance-runtime/hook-authorization-windows.js';
import { onQuit } from '../lifecycle.js';
import { registerGroupImageReader, fetchOfficialGroupImage } from './groupImageBridge.js';
/**
 * hook-control/ipc.ts
 * ---------------------------------------------------------------------------
 * Slack Hook 的 Electron 组装层: 默认 store(userData 单配置文件)与 manager
 * 单例、IPC handler 注册、状态广播、登录态联动。业务体都在 store/manager
 * (可注入依赖, 单测不需要 Electron), 本文件只做 adapter(规则 14)。
 *
 * 鉴权模型: 与 device-link 同款 —— transport 建连时实时取登录 accessToken,
 * 现值缺失尝试 refresh 一次; 登录/登出经 onAuthStateChange 触发 manager.sync
 * 即连即断。没有密钥概念, 旧 safeStorage secret 文件由 store 迁移时清理。
 */

import { requireXCompanion, resolveOfficialCompanionTarget } from './xCompanion.js';
import { captureChannelAccount } from '../im/shared/openChannelSession.js';

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

import { app, ipcMain, BrowserWindow, shell, type IpcMainInvokeEvent } from 'electron';

import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { createLogger } from '../logger.js';
import { isHostClientMode } from '../host-client-mode.js';
import { assertDesktopImWritable, registerUnsupportedClientHookControl } from '../im/clientImControl.js';
import { getResolvedMainLocale, t } from '../i18n.desktop.js';
import { slackFileConsentDescription } from '../../shared/slackFileConsentCopy.js';
import { SlackUploadAuthorizer } from './slackUploadConsent.js';
import { getGhostSetupInteractionBridge } from '../cindy-brain/ghostSetupInteractionBridge.js';
import { openDeviceAuthorizationCard } from '../plugin-oauth/deviceCard.js';
import { buildOfficialBotCommandMenus } from '../im/shared/botCommands.js';
import { stopSessionTurnExplicitly } from '../maker-ipc/register.js';
import { onChannelTurn } from '../maker-ipc/channelTurnSignal.js';
import { getMaker } from '../maker-host/index.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { resolveFreshSourceBranch, WorktreeManager } from '../worktree/index.js';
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
  applyIncomingServerWorkspacePrefs,
  clearWorkspacePrefsFor,
  listWorkspacePrefs,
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
  readImDefaultSettingsState,
  resetImDefaultSettingsChannel,
  resetImDefaultSettingsGlobal,
} from '../im/defaultSettingsStore.js';
import {
  OFFICIAL_PREFS_CHANNELS,
  adoptReadyChannels,
  clearLegacyGlobalDefaultsOnce,
  listSharedProjectPrefs,
  projectSharedOntoChannel,
  settleSharedProjectPrefs,
  setSharedProjectPref,
} from './sharedProjectPrefs.js';
import { createProjectWorkspaceSync } from './projectWorkspaceSync.js';
import { loadImProjectCatalog, registerImProjectDirectory } from './projectCatalog.js';
import { onProjectCatalogChanged } from '../projectCatalogEvents.js';
import { patchSessionMetaInDb, restoreArchivedSessionForSend } from '../localDb/ipc/sessions.js';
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
import { ownerScopedUserDataPath } from '../appSessionState.js';
import {
  HOOK_CONTROL_EVENT,
  HOOK_CONTROL_INVOKE,
  HOOK_WORKSPACE_ALIAS_RE,
  HOOK_CHAT_WORKSPACE_ALIAS,
  HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES,
  type HookPrefsPatch,
  type HookWorkspacePrefs,
  type NeutralHookProvider,
  type SharedProjectPrefsView,
  type SlackHookView,
  type TelegramHookBehaviorPatch,
  type TelegramHookBehaviorState,
} from '../../shared/hookControlIpc.js';
import {
  DEFAULT_SLACK_LIFECYCLE_ANNOUNCEMENT,
  createSlackHookStore,
  HookConnectionValidationError,
  OFFICIAL_COMPANION_PROVIDERS,
  type OfficialCompanionProvider,
  type SlackHookStore,
} from './store.js';
import {
  createHookControlManager,
  hookNotConnectedIpcMessage,
  HookNotConnectedError,
  HookPrefsTimeoutError,
  type HookControlManager,
} from './manager.js';
import { createDesktopHookTransport } from './transport.desktop.js';
import { registerSlackToolBridge, unregisterSlackToolBridge } from './slackToolBridge.js';
import { createTelegramDeliveryBridge, purgeTelegramDeliveryJournals, registerTelegramDeliveryBridge, type TelegramDeliveryBridge } from './telegramDelivery.js';
import { createHookBindingStore } from './bindings.js';
import { createHookRequestLedger } from './requestLedger.js';
import { createHookMediaStore } from '../cindy-media/hookOutbox.js';
import {
  buildGroupContextPrefix,
  listTelegramKnownGroupsForStableBinding,
  mergeTelegramGroupActivationViews,
  resetGroupContextCursorsSafely,
} from './groupWindow.js';
import { resolveGroupHistoryImageFile } from '../im/shared/groupHistoryImages.desktop.js';
import { collectOfficialGroupHistoryImages } from './groupHistoryImages.js';
import { createHookDispatcher } from './dispatcher.js';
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

const log = createLogger('hook-control');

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
/** Owner-scoped journal directory of the active Telegram delivery bridge (sent text lives in `.sent`). */
let telegramDeliveryDirectory: string | null = null;

function hookControlAvailable(): boolean {
  return !isHostClientMode() && getAppCapabilities().canUseCindyAccountServices;
}

function requireHookControl(): void {
  if (!hookControlAvailable()) {
    throwIpcError('PERMISSION_DENIED', 'Cindy IM bots require a Cindy account.');
  }
}

/** provider-neutral 线(Telegram / X / 飞书 / Discord)的显示名, 只用于 IPC 错误文案。 */
const NEUTRAL_PROVIDER_DISPLAY_NAMES: Record<NeutralHookProvider, string> = {
  telegram: 'Telegram',
  x: 'X',
  feishu: 'Feishu',
  discord: 'Discord',
};

/**
 * provider-neutral 动作的 provider 形参校验。白名单而非 `!== 'slack'`: 协议先行
 * 加入、客户端未接线的 provider 不得落到任何 lane。
 */
function requireNeutralProvider(payload: unknown): NeutralHookProvider {
  const p = requireObject(payload);
  if (
    typeof p.provider !== 'string' ||
    !Object.prototype.hasOwnProperty.call(NEUTRAL_PROVIDER_DISPLAY_NAMES, p.provider)
  ) {
    throwIpcError('INVALID_PARAMS', 'provider must be telegram, x, feishu or discord');
  }
  return p.provider as NeutralHookProvider;
}

function providerDisplayName(provider: NeutralHookProvider): string {
  return NEUTRAL_PROVIDER_DISPLAY_NAMES[provider];
}

/** Read-only channel list for new-computer setup hints and checklist completion. */
export function readConfiguredOfficialImChannelsForSetup(): string[] {
  if (!hookControlAvailable() || !store) return [];
  const cfg = store.get();
  const channels: string[] = [];
  if (cfg.enabled) channels.push('slack');
  if (cfg.telegramEnabled) channels.push('telegram');
  if (cfg.feishuEnabled) channels.push('feishu');
  if (cfg.discordEnabled) channels.push('discord');
  if (cfg.xEnabled) channels.push('x');
  return channels;
}

/** Host assembly only: reuse the existing native instance, without creating a connection. */
export function getHostHookPreferencesContext() {
  if (!hookControlAvailable() || !store || !manager) return null;
  const fingerprint = currentAccountFingerprint();
  if (inspectOfficialHookSettings(ownerScopedUserDataPath('slack-hook.json'), fingerprint, ownerScopedUserDataPath('hook-connections.json')).status !== 'ready') return null;
  // All official bots share one set of project settings (sharedProjectPrefs.ts).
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

/** Local/signed-out sessions must not observe a previous cloud owner's config. */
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
  return { workspace, patch };
}

const remotePrefsSnapshotGenerations = new Map<HookPrefsChannel, number>();

/** Host settings wrote the source table; shared rows edited there are no longer "adopted as is". */
export function notifyHostWorkspaceProviderSourcesChanged(editedSharedWorkspaces: readonly string[] = []): void {
  for (const workspace of editedSharedWorkspaces) noteSharedPrefEdited(workspace);
  broadcastWorkspaceProviderSources(listWorkspaceProviderSources());
}

function broadcastWorkspaceProviderSources(entries: ReturnType<typeof listWorkspaceProviderSources>): void {
  // 多窗口同步(codex review): 会话副窗也能开设置页, 写后全窗口广播全量条目。
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && isAppContentWindow(w)) {
      w.webContents.send(HOOK_CONTROL_EVENT.WORKSPACE_PROVIDER_SOURCE_CHANGED, entries);
    }
  }
}

/**
 * server 快照落地可能清掉配对来源(applyIncomingServerWorkspacePrefs, issue #5912),
 * 落地后把现有条目推给设置页; 给了落地前快照时只在有变化时推。
 */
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

/** 共用配置投影到某个渠道时要写哪些 team 的行: Slack 多 workspace 时每个在用的 team 一行。 */
function channelProjectionTeams(channel: HookPrefsChannel): Array<string | null> {
  if (channel !== 'slack') return [null];
  const snap = ensureInstances().manager.snapshot();
  if (!snap.serverMultiTeam) return [null];
  const teamIds = snap.bindings.filter((binding) => !binding.displaced).map((binding) => binding.teamId);
  return teamIds.length > 0 ? teamIds : [null];
}

/**
 * 让各渠道给服务端看的那份与共用配置一致(见 sharedProjectPrefs.ts)。只管已并入且此刻
 * 连着的渠道: 没连着的等它下次连上时, 重连镜像结束后会再走到这里。
 */
function syncSharedProjectPrefs(): void {
  for (const channel of OFFICIAL_PREFS_CHANNELS) {
    // 各渠道互不牵连: 一个渠道写不下去, 排在它后面的照常对齐; 已经写下去的那部分也照常推送。
    let changed: boolean;
    try {
      if (!isSharedPrefsAdopted(channel) || channelLiveBindingKey(channel) === null) continue;
      changed = projectSharedOntoChannel(channel, channelProjectionTeams(channel));
    } catch (err) {
      // 一行都没写成(没有新东西可推): 只记日志, 不启动镜像 —— 否则镜像结束又回到这里, 原地打转。
      log.warn(
        `shared project prefs sync (${channel}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      changed = false;
    }
    if (changed) void mirrorWorkspacePrefs(channel);
  }
}

/**
 * 某个渠道落完一份服务端快照之后: 第一次(刚把服务端那份导入本机)把它并入共用配置,
 * 之后把快照带来的改动(用户在 IM 里用 /model 卡改的)并回共用配置, 再让各渠道对齐。
 */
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
    const rowsBefore = listWorkspacePrefs(channel);
    applyIncomingServerWorkspacePrefs(channel, prefs);
    applyRetiredProjectNames();
    rebroadcastWorkspaceProviderSources(sourcesBefore);
    remotePrefsSnapshotGenerations.set(
      channel,
      (remotePrefsSnapshotGenerations.get(channel) ?? 0) + 1,
    );
    markWorkspacePrefsMigrated(channel);
    settleChannelIntoShared(channel, { before: rowsBefore, server: prefs });
  } catch (err) {
    log.warn(
      `local workspace prefs replace (${channel}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function channelLiveBindingKey(channel: HookPrefsChannel): string | null {
  if (!hookControlAvailable()) return null;
  const snap = ensureInstances().manager.snapshot();
  if (channel === 'slack') {
    if (snap.serverMultiTeam) {
      const teamIds = snap.bindings
        .filter((binding) => !binding.displaced)
        .map((binding) => binding.teamId)
        .sort();
      return teamIds.length > 0 ? `slack:multi:${teamIds.join(',')}` : null;
    }
    const binding = snap.binding;
    return binding?.state === 'confirmed'
      ? `slack:single:${binding.slackUserId ?? ''}:${binding.teamName ?? ''}`
      : null;
  }
  if (channel === 'feishu' && snap.feishu.multiBindAvailable) {
    const ids = (snap.feishu.bindings ?? []).map((row) => row.bindingId).sort();
    return ids.length > 0 ? `feishu:multi:${ids.join(',')}` : null;
  }
  const binding = snap[channel].binding;
  return binding?.state === 'confirmed'
    ? `${channel}:${binding.bindingId}:${binding.scopeId ?? ''}`
    : null;
}

function channelMirrorTargetCurrent(channel: HookPrefsChannel, teamId: string | null): boolean {
  if (channelLiveBindingKey(channel) === null) return false;
  if (channel !== 'slack' || teamId === null) return true;
  const snap = ensureInstances().manager.snapshot();
  if (!snap.serverMultiTeam) return true;
  return snap.bindings.some((binding) => binding.teamId === teamId && !binding.displaced);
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
    // 重连镜像同样经 applyIncomingServerWorkspacePrefs 落快照, 可能清掉配对来源(issue #5912)。
    rebroadcastWorkspaceProviderSources();
    // 快照可能把改名前旧名称下的行带回来; 没有可挪的行时什么也不做。
    applyRetiredProjectNames();
    settleChannelIntoShared(channel, snapshot);
  },
  onError: (channel, err) => {
    log.warn(
      `workspace prefs mirror (${channel}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  },
});

/**
 * 项目改过名时, 把按旧名称存的偏好与来源挪到现用名称下。可重复执行: 服务端快照
 * 落地后(它可能把旧名称下的行带回来)与每次项目整理后各跑一次。
 */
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

/**
 * 项目从侧栏移除(或它的名称转给了别的目录)后, 清掉按这个名称存的模型、权限与来源。
 * 不清的话, 日后同名的新项目会悄悄继承上一个项目的配置, 包括「完全访问」。
 */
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

/** Same local project catalogue for approved plugin IM entrances; no credentials or remote paths. */
export async function readPluginImProjectCatalog() {
  const { store: current } = ensureInstances();
  await projectWorkspaceSync.run();
  if (store !== current) throw new Error('IM project owner changed');
  return { workspaces: { ...current.get().workspaces },
    isCurrent: () => store === current,
    currentWorkspaces: () => current.get().workspaces };
}
export function currentPluginImProjectWorkspaces(): Readonly<Record<string, string>> {
  return store?.get().workspaces ?? {};
}

/** 官方 IM 机器人可选的项目跟随侧栏项目(见 projectWorkspaces.ts)。 */
const projectWorkspaceSync = createProjectWorkspaceSync({
  getStore: () => store,
  loadCatalog: loadImProjectCatalog,
  registerDirectory: async (directory) => {
    // 升级前配置的目录此刻不在(外接盘没插)也照样登记 —— 侧栏本来就能显示暂时不可用的项目。
    const registered = await registerImProjectDirectory(directory, { requireExisting: false });
    // 不能当项目的目录(对话托管目录、任务 worktree)跳过; 其余失败(存储没就绪、
    // 写库失败)抛出去, 这次不算迁移完成, 下次整理再试 —— 否则这个目录会从机器人那里永久消失。
    if (!registered.ok && registered.errorCode !== 'INVALID_ARGS' && registered.errorCode !== 'NOT_A_DIRECTORY') {
      throw new Error(`${registered.errorCode}: ${registered.message}`);
    }
  },
  onSynced: ({ changed, mappingChanged, releasedNames }) => {
    if (!store || !manager) return;
    forgetReleasedProjectSettings(releasedNames);
    applyRetiredProjectNames();
    // 名称清单变了要让服务端知道: 在线时重发 hello(它以最新一帧为准); 不在线时
    // 下次建连的 hello 自带新清单, 不需要为此重建连接。
    if (!hookControlAvailable()) {
      if (changed) broadcastStatus({ ...disabledHookView(), workspaces: store.get().workspaces });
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

/** Never persist raw account identity; region also isolates shared dev userData. */
function currentAccountFingerprint(): string | null {
  const userId = authManager.getCurrentUserId();
  if (!userId) return null;
  const fingerprintSource = `${CURRENT_CINDY_REGION}\0${userId}`;
  // userId is a public account identifier used only for local namespacing, not a password.
  // codeql[js/insufficient-password-hash]
  return createHash('sha256').update(fingerprintSource).digest('base64url').slice(0, 22);
}

/** prefs 往返错误 -> IPC 错误码(规则 13)。not-connected 文案随 provider 区分,
 *  Telegram 偏好查询失败不再误报 Slack Hook 断线(issue #279)。 */
function throwHookPrefsError(err: unknown): never {
  if (err instanceof HookNotConnectedError) {
    throwIpcError('HOOK_NOT_CONNECTED', hookNotConnectedIpcMessage(err.provider));
  }
  if (err instanceof HookPrefsTimeoutError) {
    throwIpcError(
      'HOOK_PREFS_TIMEOUT',
      'hook server did not answer prefs request (server too old or stalled)',
    );
  }
  throw err;
}



function ensureInstances(): { store: SlackHookStore; manager: HookControlManager } {
  if (!store) {
    store = createSlackHookStore({
      filePath: ownerScopedUserDataPath('slack-hook.json'),
      legacyFilePath: ownerScopedUserDataPath('hook-connections.json'),
      // 无覆写时跟随运行期端点清单(清单全权,烘焙兜底已随 2026-07 端点重构退役)
      defaultUrl: () => getClientEndpoint('slackHookWsUrl'),
      getAccountFingerprint: currentAccountFingerprint,
      // 旧多连接时代的 secret 加密文件按 id 清理(best-effort)
      cleanupLegacySecrets: (legacyIds) => {
        const dir = path.join(app.getPath('userData'), 'safe-storage');
        for (const legacyId of legacyIds) {
          try {
            fs.unlinkSync(path.join(dir, `hook-conn-${legacyId}.enc`));
          } catch {
            /* ENOENT ok */
          }
        }
      },
      log,
    });
  }
  if (!manager) {
    let telegramDelivery: TelegramDeliveryBridge | null = null;
    const deliveryBindings = createHookBindingStore({
      filePath: ownerScopedUserDataPath('hook-bindings.json'), log,
    });
    const mediaStore = createHookMediaStore();
    const dispatcher = createHookDispatcher({
      // 两个 provider 复用 dispatcher，但连接身份和服务地址彼此隔离。
      getConnection: (connectionId) => {
        const config = store!.get();
        // connectionId 形如 `slack:<账号指纹>:<provider>`(manager 的 dispatchId
        // 拼装, 指纹是 base64url 不含冒号)或裸 id(Slack legacy 线, 末段即
        // 'slack')—— 按末段解析 provider。未登记的 provider 返回 null,
        // dispatcher 按连接不存在拒绝(fail closed): 回落到 Slack 会让它读到
        // 错误的开关与端点。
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
          // 现用名称 + 改名前的旧名称(只供查找): 服务端可能还按旧名称派发。
          workspaces: lookupWorkspaces(config.workspaces, config.retiredWorkspaces ?? {}),
          retiredWorkspaceNames: Object.keys(config.retiredWorkspaces ?? {}).filter(
            (name) => !Object.hasOwn(config.workspaces, name),
          ),
          createdAt: 0,
        };
      },
      bindings: createHookBindingStore({
        filePath: ownerScopedUserDataPath('hook-bindings.json'),
        log,
      }),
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
      // 新建 hook 会话默认预建独立 worktree(并发隔离); deps 组装与
      // maker-ipc/register.ts 的 use_worktree 分支同款。失败由 dispatcher
      // 回退共享目录。
      prepareWorktree: async (workingDir, options) => {
        try {
          const prep = await prepareHandoffWorktree(
            {
              getForSession: WorktreeManager.getForSession,
              listAll: WorktreeManager.listAll,
              detectCwd: WorktreeManager.detectCwd,
              suggestName: WorktreeManager.suggestName,
              listBranches: WorktreeManager.listBranches,
              resolveCommit: WorktreeManager.revParseCommit,
              createWorktree: WorktreeManager.createWorktree,
              createId: () => randomUUID(),
              resolveFreshSource: resolveFreshSourceBranch,
            },
            undefined, // hook 派发没有 dispatcher session, 直接从 workingDir 解析 base repo
            workingDir,
            options?.signal ? { signal: options.signal } : undefined,
          );
          if (!prep.ok) return { ok: false, message: prep.message };
          return {
            ok: true,
            sessionId: prep.sessionId,
            path: prep.meta.path,
            cleanup: () => WorktreeManager.removeWorktreeForSession(prep.sessionId),
          };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      },
      // 内置「对话」伪目录(chat): 与桌面端无项目对话同一套 app 托管目录
      dialogue: {
        rootDir: dialogueWorkspaceRootDir,
        rootDirs: dialogueWorkspaceRoots,
        allocateDir: async (sessionId) => ensureDialogueWorkspaceDir(sessionId, Date.now()),
      },
      // task.cancel 的中断出口: 与用户手动 Stop 同一条 session.abort() 路径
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
      // 渠道 /stop(task.cancel): 与桌面 Stop 同一套清理(撤续跑 / 取消恢复 / 暂停 Goal /
      // 停输入队列并中止当前一轮), 见 docs/dev-rules/im-turn-flow.md 不变量 9。
      stopSessionExplicitly: (sessionId) => stopSessionTurnExplicitly(sessionId),
      // session.archive 的归档出口: 与 device-link 远程归档同一条
      // patchSessionMetaInDb 路径(落库 + sessions:patched 广播, sidebar 即时移出)
      restoreArchivedSession: restoreArchivedSessionForSend,
      archiveSessionRow: async (sessionId) => {
        await patchSessionMetaInDb(sessionId, { status: 'archived' }, {
          isBusyForArchive: isTaskBusyForArchive,
        });
      },
      // 交互卡按钮回流的配对出口(interaction.decision -> 挂起决策 resolve)
      resolveInteraction: resolveHookInteraction,
      // 「用户在桌面端点了重试 / 继续任务」信号 -> 把那一轮接回渠道原消息
      // (turn.reopen, 协议阶段 18)。信号由 maker 的发送事务发布。
      subscribeUiContinuation: onUiContinuation,
      subscribeChannelTurn: (listener) => onChannelTurn((session, phase, source) => listener(session.id, session.workDir, phase, source)),
      subscribeUiSessionIntervention: onUiSessionIntervention,
      subscribeUiTurnDispatching: onUiTurnDispatching,
      subscribeUiTurnUndispatched: onUiTurnUndispatched,
      accountInitiallyActive: false,
      // 官方 Telegram 命令菜单以 desktop 注册表为准(telegram-commands-v1), 按 Telegram
      // 用户语言各渲染一份。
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
    const uploadConsent = new SlackUploadAuthorizer();
    manager = createHookControlManager({
      onSlackBindUpdate: payload => uploadConsent.onUpdate(payload),
      store,
      isAvailable: hookControlAvailable,
      onTelegramDeliveryResult: (result) => telegramDelivery?.onResult(result),
      listTelegramDeliveryKeys: (connectionId) => deliveryBindings.listKeys?.(connectionId) ?? [],
      createTransport: createDesktopHookTransport,
      getTelegramUrl: () => getClientEndpoint('telegramHookWsUrl'),
      getXUrl: () => getClientEndpoint('xHookWsUrl'),
      getFeishuUrl: () => getClientEndpoint('feishuHookWsUrl'),
      getDiscordUrl: () => getClientEndpoint('discordHookWsUrl'),
      // 与 device-link 同款 token 源: 现值优先, 缺失 refresh 一次
      getAuthToken: async () => {
        if (!hookControlAvailable()) return null;
        const token = authManager.getAccessToken();
        if (token) return token;
        const ok = await authManager.refresh().catch(() => false);
        return ok ? authManager.getAccessToken() : null;
      },
      // upgrade 401 表示现有 accessToken 已被服务端拒绝；强制走一次 refresh，
      // transport 自带单次预算，成功后立即用新 token 重连。
      refreshAuthToken: () =>
        hookControlAvailable() ? authManager.refresh().catch(() => false) : Promise.resolve(false),
      deviceInfo: () => ({
        deviceId: authManager.getDeviceId(),
        deviceName: os.hostname(),
      }),
      // Only advertise runtimes that are actually registered on this build.
      // Pi is optional on unsupported/unprepared platforms.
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
        // 官方 Discord 没有 /model 卡, 不是偏好镜像渠道: 派发只读共用那一份(session-runner)。
        if (view.provider === 'slack' || view.provider === 'discord') return;
        persistUnsolicitedServerPrefs(view.provider, view.prefs);
      },
      onHookReadyForPrefsMirror: (provider) => {
        if (provider === 'discord') return;
        void mirrorWorkspacePrefs(provider);
      },
      notifyTelegramBehavior: broadcastTelegramBehavior,
      dispatcher,
      getAccountFingerprint: currentAccountFingerprint,
      accountInitiallyActive: false,
      listRecentSessions: () => listRecentHookSessions(store!.get().workspaces),
      syncProjectWorkspaces: () => projectWorkspaceSync.run(),
      // /model /effort 实时问答的数据源: 与会话内模型选择器**同一套规则**——
      // live providers(含自定义供应商 + 实时连接态)-> 仅已连接供应商 ->
      // 可见性过滤(renderer 镜像到 main 的 override + 目录 defaultEnabled,
      // 与 IM /model 同源), 拍平 first-wins 去重(visibleModelUnion)。
      // permissionModes 仍取 capabilities(运行时能力, 与供应商无关), server
      // 侧据此渲染权限档下拉(选中值经 dispatch options.permissionMode 回流)
      listAgentModels: listHookAgentModels,
      // 绑定授权链接: 用系统浏览器打开(远程控制时落被控机, 设置页另给复制链接)
      openExternalUrl: (url) => {
        const opened = cloudAuthorizationWindows
          ? cloudAuthorizationWindows.open('slack', url)
          : shell.openExternal(url);
        void opened.catch(() => log.warn('Slack authorization browser could not open'));
      },
      openTelegramUrl: (url) => {
        const safeUrl = validateTelegramExternalUrl(url);
        if (cloudAuthorizationWindows?.pending('telegram')) return cloudAuthorizationWindows.open('telegram', safeUrl);
        return shell.openExternal(safeUrl);
      },
      openXUrl: (url) => {
        const safeUrl = validateXExternalUrl(url);
        if (cloudAuthorizationWindows?.pending('x')) return cloudAuthorizationWindows.open('x', safeUrl);
        return shell.openExternal(safeUrl);
      },
      openFeishuUrl: (url) => {
        const safeUrl = validateFeishuExternalUrl(url);
        if (cloudAuthorizationWindows?.pending('feishu')) return cloudAuthorizationWindows.open('feishu', safeUrl);
        return shell.openExternal(safeUrl);
      },
      openDiscordUrl: (url) => {
        const safeUrl = validateDiscordExternalUrl(url);
        return shell.openExternal(safeUrl);
      },
      log,
    });
    // Slack 网关工具桥: lizi_slack provider 经叶子注册表取用(不直接 import
    // 本模块, 避免 mcp-providers <-> ipc 的静态引用闭环)
    const m = manager;
    telegramDeliveryDirectory = ownerScopedUserDataPath('telegram-delivery-receipts');
    telegramDelivery = createTelegramDeliveryBridge({
      directory: telegramDeliveryDirectory,
      status: () => m.telegramDeliveryStatus(),
      send: (payload) => m.sendTelegramDelivery(payload),
    });
    registerTelegramDeliveryBridge(telegramDelivery);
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
          return openDeviceAuthorizationCard(card, { bridge, openExternal: url => shell.openExternal(url),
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
      // teamId: (multi-team)以哪个 workspace 身份执行(lizi_slack 工具入参透传)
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
  }
  return { store, manager };
}

/** 把 store 的校验错误翻译为 IPC 错误, 其余原样抛出。 */
function translateValidation<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof HookConnectionValidationError) {
      throwIpcError('INVALID_PARAMS', err.message);
    }
    throw err;
  }
}

/** IPC is a privilege boundary: only Cindy-owned top-level renderer frames may call it. */
function assertTrustedHookControlSender(event: IpcMainInvokeEvent): void {
  assertTrustedAppRendererEvent(event);
}

type HookControlIpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

/** Register one fixed hook-control channel with the shared sender guard. */
function registerTrustedHookControlHandler(channel: string, handler: HookControlIpcHandler): void {
  // The cloud settings page reaches the settings subset through its owner-checked channel;
  // the handlers never read the event, and unlisted channels are not captured.
  registerCloudDomainCall(channel, (...args) => handler(undefined as unknown as IpcMainInvokeEvent, ...args));
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedHookControlSender(event);
    return handler(event, ...args);
  });
}

/** Compare-and-set of the official X account's teammate (IPC and the teammate settings host share it). */
export async function changeXCompanionBinding(botId: string | null, expectedBotId: string | null) {
  requireHookControl();
  const assertAccount = captureChannelAccount();
  const { store: s, manager: m } = ensureInstances();
  if (botId !== null) await requireXCompanion(botId);
  assertAccount();
  if ((s.get().xCompanionBotId ?? null) !== expectedBotId) {
    throwIpcError('PRECONDITION_FAILED', 'X companion assignment changed');
  }
  translateValidation(() => s.setXCompanionBotId(botId));
  const hook = m.snapshot();
  broadcastStatus(hook);
  return hook;
}

/** 比较后写入某个官方渠道的伙伴归属(设置 → IM 机器人 → 某平台 →「谁来回复」)。 */
export async function changeProviderCompanionBinding(
  provider: OfficialCompanionProvider,
  botId: string | null,
  expectedBotId: string | null,
) {
  assertDesktopImWritable(provider);
  if (provider === 'x') return changeXCompanionBinding(botId, expectedBotId);
  requireHookControl();
  const assertAccount = captureChannelAccount();
  const { store: s, manager: m } = ensureInstances();
  if (botId !== null) await requireXCompanion(botId);
  assertAccount();
  if ((s.get().companionBotIds?.[provider] ?? null) !== expectedBotId) {
    throwIpcError('PRECONDITION_FAILED', 'Companion assignment changed');
  }
  translateValidation(() => s.setCompanionBotId(provider, botId));
  const hook = m.snapshot();
  broadcastStatus(hook);
  return hook;
}

/** 伙伴被删除时，把官方机器人里指向这位伙伴的「谁来回复」清回普通任务并刷新界面。 */
export function clearOfficialCompanionAssignments(botId: string): void {
  if (!botId || !store) return;
  try {
    const current = store.get().companionBotIds;
    if (!current) return;
    let changed = false;
    for (const provider of ['slack', 'telegram', 'feishu', 'discord', 'x'] as const) {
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

/** What a teammate's settings page may show of the official X account: no URLs, accounts or tokens. */
export function readXCompanionSummary(): { available: boolean; visible: boolean; enabled: boolean; connected: boolean; companionBotId: string | null } {
  const x = hookControlAvailable() ? ensureInstances().manager.snapshot().x : disabledHookView().x;
  return {
    available: x.available,
    // The same rule that decides whether this computer's own settings list the X card.
    visible: x.url.length > 0 || x.capabilityPending || x.available || x.enabled,
    enabled: x.enabled,
    connected: x.binding?.state === 'confirmed',
    companionBotId: x.companionBotId ?? null,
  };
}

/** The desktop hook setup flow has no equivalent Host IPC view or authorization session. */
export function registerClientHookControlIpc(): void {
  registerUnsupportedClientHookControl((channel, reject) => {
    ipcMain.handle(channel, event => {
      assertTrustedAppRendererEvent(event);
      return reject();
    });
  });
}

/** 注册 IPC 并按配置 + 登录态拉起连接。bootstrap 里调用一次。 */
export function registerHookControlIpc(): void {
  if (isHostClientMode()) return;
  setOfficialTelegramRemoteStatus(() => manager && hookControlAvailable()
    ? projectOfficialTelegramStatus(manager.snapshot().telegram) : undefined);
  configureCloudHookManagement(() => { requireHookControl(); return ensureInstances().manager; });
  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.GET, async () => {
    if (!hookControlAvailable()) {
      const { workspaces } = await readPluginImProjectCatalog();
      return { hook: { ...disabledHookView(), workspaces } };
    }
    const hook = ensureInstances().manager.snapshot();
    // 打开设置页时顺手与侧栏项目对齐; 有变化经状态广播推给页面。
    projectWorkspaceSync.schedule();
    return { hook };
  });
  disposeProjectCatalogListener?.();
  disposeProjectCatalogListener = onProjectCatalogChanged(() => {
    if (store) projectWorkspaceSync.schedule();
  });

  // 开关即绑定(设置页 toggle 直接调, 无确认弹窗): 开 = 连接 + 置自动绑定意图
  // (连上后 main 自动发起 OIDC 弹浏览器); 关 = 解除绑定并断开(再开需重新
  // 浏览器授权)。取消"未安装 App"确认框也走关分支(作废 server 等安装登记)。
  // 编排全在 main(规则 9)。
  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SET_ENABLED, (_e, payload) => {
    requireHookControl();
    const { manager: m } = ensureInstances();
    const p = requireObject(payload);
    if (typeof p.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
    if (p.enabled) {
      m.armAutoBind();
    } else {
      m.revokeAndDisconnect();
    }
    m.setProviderEnabled('slack', p.enabled);
    return { hook: m.snapshot() };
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
    const { manager: m } = ensureInstances();
    const provider = requireNeutralProvider(payload);
    const p = requireObject(payload);
    if (typeof p.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
    m.setProviderEnabled(provider, p.enabled);
    return { hook: m.snapshot() };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_BIND_START, (_e, payload) => {
    requireHookControl();
    const { manager: m } = ensureInstances();
    const provider = requireNeutralProvider(payload);
    const p = requireObject(payload);
    const scopeId = p.scopeId === undefined ? undefined : requireString(p.scopeId, 'scopeId');
    if (scopeId !== undefined && provider !== 'feishu') throwIpcError('INVALID_PARAMS', 'scopeId is only supported for Feishu');
    if (!m.providerBindStart(provider, scopeId)) {
      throwIpcError(
        'HOOK_NOT_CONNECTED',
        `${providerDisplayName(provider)} provider is not connected`,
      );
    }
    return { hook: m.snapshot() };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_BIND_CANCEL, (_e, payload) => {
    requireHookControl();
    const { manager: m } = ensureInstances();
    const provider = requireNeutralProvider(payload);
    if (!m.providerBindCancel(provider)) {
      throwIpcError(
        'HOOK_NOT_CONNECTED',
        `${providerDisplayName(provider)} binding attempt is not active`,
      );
    }
    return { hook: m.snapshot() };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_BIND_SELECT, async (_e, payload) => {
    requireHookControl();
    const { manager: m } = ensureInstances();
    const provider = requireNeutralProvider(payload);
    const request = requireObject(payload);
    const bindingId = request.bindingId === undefined ? undefined : requireString(request.bindingId, 'bindingId');
    const assertAccount = captureChannelAccount();
    try {
      await m.providerBindSelect(provider, bindingId);
    } catch (error) {
      if (error instanceof HookNotConnectedError) throwIpcError('HOOK_NOT_CONNECTED', hookNotConnectedIpcMessage(provider));
      throwIpcError('PRECONDITION_FAILED', 'Unable to set working computer');
    }
    assertAccount();
    return { hook: m.snapshot() };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.PROVIDER_BIND_REVOKE, (_e, payload) => {
    requireHookControl();
    const { manager: m } = ensureInstances();
    const provider = requireNeutralProvider(payload);
    const request = requireObject(payload);
    const bindingId = request.bindingId === undefined ? undefined : requireString(request.bindingId, 'bindingId');
    if (!m.providerBindRevoke(provider, bindingId)) {
      throwIpcError(
        'HOOK_NOT_CONNECTED',
        `${providerDisplayName(provider)} binding is not connected`,
      );
    }
    return { hook: m.snapshot() };
  });

  // The cloud settings page opens provider links on the controller's computer, not here.
  registerCloudDomainCall(CLOUD_HOOK_PROVIDER_ACTION_URL, (payload) => {
    requireHookControl();
    const provider = requireNeutralProvider(payload);
    return providerActionUrlFromIpc(ensureInstances().manager, provider, requireObject(payload).action);
  });

  registerTrustedHookControlHandler(
    HOOK_CONTROL_INVOKE.PROVIDER_OPEN_ACTION,
    async (_e, payload) => {
      requireHookControl();
      const { manager: m } = ensureInstances();
      const provider = requireNeutralProvider(payload);
      const p = requireObject(payload);
      if (p.scopeId !== undefined && provider !== 'feishu') throwIpcError('INVALID_PARAMS', 'scopeId is only available for Feishu');
      const action = requireString(p.action, 'action');
      if (action !== 'connect' && action !== 'provider' && action !== 'add-to-group') {
        throwIpcError('INVALID_PARAMS', `invalid ${providerDisplayName(provider)} open action`);
      }
      try {
        if (!(await m.openProviderAction(provider, action, p.scopeId === undefined ? undefined : requireString(p.scopeId, 'scopeId')))) {
          throwIpcError(
            'INVALID_PARAMS',
            `${providerDisplayName(provider)} action is not available`,
          );
        }
      } catch (err) {
        if (
          err instanceof Error &&
          (err.name === 'TelegramDeepLinkValidationError' ||
            err.name === 'XLinkValidationError' ||
            err.name === 'FeishuLinkValidationError' ||
            err.name === 'DiscordLinkValidationError')
        ) {
          throwIpcError('INVALID_PARAMS', err.message);
        }
        throw err;
      }
      return { ok: true as const };
    },
  );

  // 添加项目: 登记进侧栏的项目列表, 再按项目列表整理一次机器人可选的项目。
  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.ADD_PROJECT, async (_e, payload) => {
    const { manager: m, store: current } = ensureInstances();
    const directory = requireString(requireObject(payload).directory, 'directory');
    const registered = await registerImProjectDirectory(directory);
    if (!registered.ok) throwIpcError('INVALID_PARAMS', registered.message);
    await projectWorkspaceSync.run();
    if (store !== current) throwIpcError('PERMISSION_DENIED', 'IM project owner changed');
    return { hook: hookControlAvailable() ? m.snapshot() : { ...disabledHookView(), workspaces: current.get().workspaces } };
  });

  registerTrustedHookControlHandler(
    HOOK_CONTROL_INVOKE.SET_PROVIDER_DEFAULT_WORKSPACE,
    (_e, payload) => {
      requireHookControl();
      const { store: s, manager: m } = ensureInstances();
      const p = requireObject(payload);
      const provider = requireNeutralProvider(payload);
      // 只认显式的 null 或字符串: 这里的 null 是「清空默认目录」这个破坏性动作,
      // 把缺字段当 null 会让 renderer 的一次调用疏忽静默清掉用户已保存的设置。
      const alias = requireNullableString(p.alias, 'alias');
      translateValidation(() => s.setProviderDefaultWorkspace(provider, alias));
      // 默认项目也走 hello, 在线时重发一帧即可让 server
      // 感知(它以最新一帧为准), 不重建连接 —— 重建会让设置页状态与偏好区闪烁。
      if (!m.refreshHello()) m.sync();
      return { hook: m.snapshot() };
    },
  );

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SET_PROVIDER_COMPANION, async (_e, payload) => {
    const p = requireObject(payload);
    if (typeof p.provider !== 'string' || !(OFFICIAL_COMPANION_PROVIDERS as readonly string[]).includes(p.provider)) {
      throwIpcError('INVALID_PARAMS', 'provider is invalid');
    }
    return {
      hook: await changeProviderCompanionBinding(
        p.provider as OfficialCompanionProvider,
        requireNullableString(p.botId, 'botId'),
        requireNullableString(p.expectedBotId, 'expectedBotId'),
      ),
    };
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

  // 发起 Slack 账号绑定(SIWS OIDC): 经已连接的 WS 发 bind.start(无参); server
  // 回 bind.update(pending, authorizeUrl), main 打开系统浏览器并广播状态。
  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.BIND_START, () => {
    requireHookControl();
    const { manager: m } = ensureInstances();
    if (!m.bindStart()) {
      throwIpcError('HOOK_NOT_CONNECTED', 'slack hook is not connected');
    }
    return { ok: true as const };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.BIND_REVOKE, () => {
    requireHookControl();
    if (!ensureInstances().manager.bindRevoke()) {
      throwIpcError('HOOK_NOT_CONNECTED', 'slack hook is not connected');
    }
    return { ok: true as const };
  });

  // ── (multi-team)多 workspace 绑定动作 ──────────────────────────────────
  // 全部要求 server 已宣告 multi-team(renderer 按 serverMultiTeam 隐藏入口,
  // 这里是防御性兜底); 动作失败按「能力缺失 / 不在线」双码区分(规则 13)。

  /** 能力检查 + 动作执行的公共体: false 一律翻译为结构化 IPC 错误。 */
  const runMultiTeamAction = (
    action: (mgr: HookControlManager) => boolean,
  ): { hook: SlackHookView } => {
    requireHookControl();
    const mgr = ensureInstances().manager;
    if (!mgr.snapshot().serverMultiTeam) {
      throwIpcError(
        'HOOK_MULTI_TEAM_UNSUPPORTED',
        'hook server does not support multi-team binding',
      );
    }
    if (!action(mgr)) {
      throwIpcError('HOOK_NOT_CONNECTED', 'slack hook is not connected');
    }
    return { hook: mgr.snapshot() };
  };

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.ADD_BINDING, () =>
    runMultiTeamAction((mgr) => mgr.addBinding()),
  );

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.REBIND_TEAM, (_e, payload) => {
    const p = requireObject(payload);
    const teamId = requireString(p.teamId, 'teamId');
    return runMultiTeamAction((mgr) => mgr.rebindTeam(teamId));
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.SET_SLACK_COMMUNICATIONS, (_e, payload) => {
    requireHookControl();
    return setSlackCommunicationsFromIpc(ensureInstances().manager, payload);
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.REVOKE_TEAM, async (_e, payload) => {
    requireHookControl();
    const p = requireObject(payload);
    const teamId = requireString(p.teamId, 'teamId');
    // manager 区分旧 server 本地缓存清理、新 server 通讯 grant 撤销和 Bot 解绑。
    const mgr = ensureInstances().manager;
    if (!await mgr.revokeTeam(teamId)) {
      throwIpcError('HOOK_NOT_CONNECTED', 'slack hook is not connected');
    }
    return { hook: mgr.snapshot() };
  });

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.CANCEL_PENDING_BIND, () => {
    requireHookControl();
    // 取消在途授权本地收口无条件成功(离线也能清), 不需要能力/在线检查
    const mgr = ensureInstances().manager;
    mgr.cancelPendingBind();
    return { hook: mgr.snapshot() };
  });

  // 项目的 Agent / 模型 / 思考强度 / 权限档所有官方机器人共用一份: 设置页读写这一份,
  // 写完投影到各渠道并镜像给各自的服务端。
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

  registerTrustedHookControlHandler(HOOK_CONTROL_INVOKE.TELEGRAM_GROUPS_LIST, async (_e, payload) => {
    requireHookControl();
    const bindingId = requireString(requireObject(payload).bindingId, 'bindingId');
    try {
      const { manager: m } = ensureInstances();
      const behavior = await m.getTelegramBehavior(bindingId);
      const binding = m.snapshot().telegram.binding;
      if (
        binding?.state !== 'confirmed' ||
        binding.bindingId !== bindingId ||
        binding.bindingId !== behavior.bindingId ||
        !binding.principalId
      ) {
        throw new HookNotConnectedError('telegram');
      }
      const knownGroups = await listTelegramKnownGroupsForStableBinding(
        { bindingId: binding.bindingId, principalId: binding.principalId },
        () => m.snapshot().telegram.binding,
      );
      if (knownGroups === null) throw new HookNotConnectedError('telegram');
      return {
        groups: mergeTelegramGroupActivationViews(knownGroups, behavior.groupActivation),
      };
    } catch (err) {
      throwHookPrefsError(err);
    }
  });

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

  // 工作目录模型来源偏好: 纯本地文件, 不经 WS(来源是纯客户端维度, server 零感知)。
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
      // 输入设界(codex review): 即使 renderer 被攻破, 也不允许任意长度/格式的键
      // 无限追加条目撑爆本地文件 —— workspace 按别名正则(与 prefs 同规), 其余限长。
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
      // 条目总量上限(codex review): 键合法性校验挡不住海量唯一 teamId 的无限
      // 追加 —— 新增(非替换/删除)且已达上限时拒绝。按精确键判新增(不能用
      // getWorkspaceProviderSource, 它的 teamId null 兜底会把新 team 误判为已存在)。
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
      // fs 异常在 IPC 边界翻译(codex review): 只读盘/满盘/rename 失败的原始
      // 异常含 owner-scoped 绝对路径, 不得未脱敏穿透给 renderer;统一走
      // throwIpcError 协议给稳定错误码, 细节留 main 日志。
      let entries: ReturnType<typeof setWorkspaceProviderSource>;
      try {
        entries = setWorkspaceProviderSource(channel, teamId, workspace, providerId, agentDeviceId, modelGroup);
        // 用户在设置页亲手换了共用那份的来源: 这个项目的配置不再算「升级时原样并入」。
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

  // Account teardown is orchestrated before its DB closes. This listener is a
  // fail-closed backstop for signed-out/local sessions; activation waits for
  // the next owner DB readiness callback (with app:ready-for-bot as a
  // compatibility retry).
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
      // manager.sync() 同时 dispose 两条旧 transport，并用当前清单重读
      // Slack / Telegram URL；authManager 已在发通知前提交新 token。
      manager?.sync();
    }
  });

  log.info('hook-control ipc registered');
}

/** Read the current owner's already-loaded assignment without starting a transport. */
export function readXCompanionAssignment(): { botId: string; enabled: boolean } | null {
  const config = store?.get();
  return config?.xCompanionBotId ? { botId: config.xCompanionBotId, enabled: config.xEnabled } : null;
}

/** Called after the current account DB is ready; app:ready-for-bot may retry it. */
export function startHookControlAccount(): void {
  if (!hookControlAvailable()) return;
  // 群窗口生命周期入口在 manager.activateAccount 内执行并纳入账号级
  // pendingAccountOps；当前永久保留模式下该入口是兼容 no-op。
  ensureInstances().manager.activateAccount();
  // 账号的项目存储此时已就绪: 先把机器人可选的项目与侧栏对齐。
  void projectWorkspaceSync.run();
  // 旧版「新对话配置」留在盘上的全局默认: 升级时清一次(见 clearLegacyGlobalDefaultsOnce)。
  try {
    const cleared = clearLegacyGlobalDefaultsOnce({
      // 官方 Slack 以前另读一份自己的默认(同样早已没有设置入口), 一并清掉。
      isCustomized: () =>
        readImDefaultSettingsState().isCustomized || readImDefaultSettingsState('slack').isCustomized,
      reset: () => {
        resetImDefaultSettingsGlobal();
        resetImDefaultSettingsChannel('slack');
      },
    });
    if (cleared) log.info('legacy global IM defaults cleared on upgrade');
  } catch (err) {
    log.warn(`clearing legacy global IM defaults failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // 各渠道原有的按渠道偏好并入共用的那一份(每个渠道只做一次)。
  try {
    if (adoptReadyChannels().length > 0) broadcastSharedPrefs();
  } catch (err) {
    log.warn(`shared project prefs adoption failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  syncSharedProjectPrefs();
}

/** Close hook ingress before the old account DB is disposed. */
export async function stopHookControlAccount(): Promise<void> {
  await closeCloudAuthorizationWindows();
  if (manager) await manager.deactivateAccount();
}

/** Stop and discard all state tied to the current data owner; IPC stays registered. */
export function resetHookControlOwnerBoundary(options?: { clearPersisted?: boolean }): Promise<void> {
  void closeCloudAuthorizationWindows();
  cloudAuthorizationWindows = null;
  mirrorWorkspacePrefs.invalidateOwnerBoundary();
  unregisterSlackToolBridge();
  registerTelegramDeliveryBridge(null);
  // Account deletion removes the owner's delivery journals (`.sent` keeps the actual Telegram
  // text and entities). The bridge is unregistered first and journal writes are synchronous, so
  // nothing recreates the directory afterwards; a late in-flight result write fails on the
  // missing directory instead. Ordinary logout / quit keep the journals for idempotent replay.
  // The returned promise settles after the purge so the account-deletion boundary awaits it
  // instead of finishing (or quitting) while the removal is still pending.
  const deliveryDirectory = telegramDeliveryDirectory;
  telegramDeliveryDirectory = null;
  const journalPurge = purgeTelegramDeliveryJournals(deliveryDirectory, options?.clearPersisted).then(
    () => undefined,
    (error: unknown) => {
      log.warn(`telegram delivery journal purge failed: ${String(error)}`);
    },
  );
  registerGroupImageReader(null);
  resetGroupContextCursorsSafely(options);
  manager?.dispose();
  manager = null;
  store = null;
  return journalPurge;
}
export function disposeHookControl(): void {
  disposeAuthListener?.();
  disposeAuthListener = null;
  disposeProjectCatalogListener?.();
  disposeProjectCatalogListener = null;
  observedAuthRealm = null;
  // App quit is not an account unbind: preserve the durable cursor and only
  // discard the in-memory cache so the next process resumes incrementally.
  void resetHookControlOwnerBoundary({ clearPersisted: false });
}
